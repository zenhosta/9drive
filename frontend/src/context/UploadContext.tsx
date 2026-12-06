import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { API_URL, apiFetch } from '@/lib/api'
import { getAccessToken } from '@/lib/auth'

export type UploadProgressStatus = 'uploading' | 'done' | 'error' | 'partial'
export type UploadProgressFile = { id: number; name: string; size: number; percent: number; status: UploadProgressStatus }
export type UploadProgressState = { open: boolean; fileName: string; percent: number; status: UploadProgressStatus; files: UploadProgressFile[] }

type UploadFile = { file: File; path: string; folderId: string | null }
type ResumableSession = { sessionId: string; file: File; folderId: string | null; targetAccountId?: string | null }

type UploadContextType = {
  uploadProgress: UploadProgressState
  setUploadProgress: React.Dispatch<React.SetStateAction<UploadProgressState>>
  uploadFiles: (files: UploadFile[], targetAccountId?: string | null) => Promise<void>
  retryFailedUpload: (uploadId: number) => Promise<void>
}

const UploadContext = createContext<UploadContextType | undefined>(undefined)

export function UploadProvider({ children }: { children: ReactNode }) {
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState>({
    open: false,
    fileName: '',
    percent: 0,
    status: 'uploading',
    files: []
  })
  const resumableSessions = useRef(new Map<number, ResumableSession>())
  const nextUploadId = useRef(0)

  async function uploadSingleFileResumable(uploadId: number, file: File, folderId: string | null, onProgress: (percent: number) => void, sessionIdToRetry?: string, targetAccountId?: string | null) {
    const CHUNK_SIZE = 5 * 1024 * 1024 // 5MB chunks (must be multiple of 256KB for Google Drive)
    let sessionId = sessionIdToRetry || ''
    let startOffset = 0

    // Pre-save session parameters so that retry is functional even if the init API call fails
    const session = { sessionId, file, folderId, targetAccountId }
    resumableSessions.current.set(uploadId, session)

    // 1. Initialize or get status
    if (!sessionId) {
      const initData = await apiFetch<{ sessionId: string; provider: string }>('/uploads/resumable/init', {
        method: 'POST',
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: String(file.size),
          folderId: folderId || undefined,
          targetAccountId: targetAccountId || undefined
        })
      })
      sessionId = initData.sessionId
      // Update session with the active sessionId
      session.sessionId = sessionId
    } else {
      const statusData = await apiFetch<{ status: string; offset: string }>(`/uploads/resumable/status/${sessionId}`)
      startOffset = Number(statusData.offset)
      if (statusData.status === 'completed') {
        onProgress(100)
        resumableSessions.current.delete(uploadId)
        return
      }
    }

    // 2. Upload chunk by chunk
    while (startOffset < file.size) {
      const endOffset = Math.min(startOffset + CHUNK_SIZE, file.size)
      const chunk = file.slice(startOffset, endOffset)

      // We use raw fetch with authorization header for binary stream upload
      const response = await fetch(`${API_URL}/uploads/resumable/chunk/${sessionId}`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${getAccessToken()}`,
          'Content-Range': `bytes ${startOffset}-${endOffset - 1}/${file.size}`,
          'Content-Length': String(chunk.size)
        },
        body: chunk
      })

      if (!response.ok) {
        throw new Error('Chunk upload failed')
      }

      const resData = await response.json() as { status: string; offset?: string }
      if (resData.status === 'completed') {
        onProgress(100)
        resumableSessions.current.delete(uploadId)
        break
      }

      startOffset = Number(resData.offset)
      const percent = Math.min(99, Math.round((startOffset / file.size) * 100))
      onProgress(percent)
    }
  }

  async function uploadFiles(filesToUpload: UploadFile[], targetAccountId?: string | null) {
    if (filesToUpload.length === 0) return

    resumableSessions.current.clear()
    const uploads = filesToUpload.map(upload => ({ ...upload, id: nextUploadId.current++ }))

    // Setup initial status
    setUploadProgress({
      open: true,
      fileName: uploads.length === 1 ? uploads[0].path : `${uploads.length} files`,
      percent: 0,
      status: 'uploading',
      files: uploads.map(({ id, path, file }) => ({ id, name: path, size: file.size, percent: 0, status: 'uploading' }))
    })

    // Upload files sequentially
    for (const { id, file, folderId } of uploads) {
      try {
        await uploadSingleFileResumable(id, file, folderId, (filePercent) => {
          setUploadProgress((current) => {
            const nextFiles = current.files.map(f => f.id === id ? { ...f, percent: filePercent, status: filePercent >= 100 ? 'done' as const : 'uploading' as const } : f)
            const overallPercent = Math.round(nextFiles.reduce((sum, f) => sum + f.percent, 0) / nextFiles.length)
            return {
              ...current,
              percent: overallPercent,
              files: nextFiles
            }
          })
        }, undefined, targetAccountId)
      } catch (err) {
        console.error('File upload failed:', file.name, err)
        setUploadProgress((current) => {
          return {
            ...current,
            status: 'partial',
            files: current.files.map(f => f.id === id ? { ...f, status: 'error' } : f)
          }
        })
      }
    }

    // Dispatch global events so active pages reload their data
    window.dispatchEvent(new Event('9drive:storage-changed'))
    window.dispatchEvent(new Event('9drive:upload-completed'))
  }

  async function retryFailedUpload(uploadId: number) {
    const session = resumableSessions.current.get(uploadId)
    if (!session) return

    setUploadProgress((current) => {
      const nextFiles = current.files.map(f => f.id === uploadId ? { ...f, status: 'uploading' as const } : f)
      return {
        ...current,
        status: 'uploading',
        files: nextFiles
      }
    })

    try {
      await uploadSingleFileResumable(uploadId, session.file, session.folderId, (filePercent) => {
        setUploadProgress((current) => {
          const nextFiles = current.files.map(f => f.id === uploadId ? { ...f, percent: filePercent, status: filePercent >= 100 ? 'done' as const : 'uploading' as const } : f)
          const overallPercent = Math.round(nextFiles.reduce((sum, f) => sum + f.percent, 0) / nextFiles.length)
          const allDone = nextFiles.every(f => f.status === 'done')
          return {
            ...current,
            percent: overallPercent,
            status: allDone ? 'done' : 'uploading',
            files: nextFiles
          }
        })
      }, session.sessionId, session.targetAccountId)

      window.dispatchEvent(new Event('9drive:storage-changed'))
      window.dispatchEvent(new Event('9drive:upload-completed'))
    } catch (err) {
      console.error('Retry upload failed:', session.file.name, err)
      setUploadProgress((current) => {
        const nextFiles = current.files.map(f => f.id === uploadId ? { ...f, status: 'error' as const } : f)
        return {
          ...current,
          status: 'partial',
          files: nextFiles
        }
      })
    }
  }

  return (
    <UploadContext.Provider value={{ uploadProgress, setUploadProgress, uploadFiles, retryFailedUpload }}>
      {children}
    </UploadContext.Provider>
  )
}

export function useUpload() {
  const context = useContext(UploadContext)
  if (context === undefined) {
    throw new Error('useUpload must be used within an UploadProvider')
  }
  return context
}
