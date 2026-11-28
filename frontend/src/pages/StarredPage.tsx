import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { FolderOpen, Star } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { FileIcon } from '@/components/drive/FileIcon'
import { FolderVisual } from '@/components/drive/FolderVisual'
import { MetricCard } from '@/components/drive/MetricCard'
import { PageHeader } from '@/components/drive/PageHeader'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import type { FileItem } from '@/data/drive-data'

type StarredFile = { id: string; name: string; mimeType: string; sizeBytes: string; folderId?: string | null; folder?: { id: string; name: string } | null; starredAt: string }
type StarredFolder = { id: string; name: string; color: string; iconUrl?: string | null; starredAt: string }

function mimeToKind(mimeType: string): FileItem['kind'] {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.includes('pdf')) return 'pdf'
  return 'doc'
}

export function StarredPage() {
  const navigate = useNavigate()
  const [files, setFiles] = useState<StarredFile[]>([])
  const [folders, setFolders] = useState<StarredFolder[]>([])
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState('')

  async function load() {
    const [fileData, folderData] = await Promise.all([
      apiFetch<{ files: StarredFile[] }>('/files?starred=1'),
      apiFetch<{ folders: StarredFolder[] }>('/folders?starred=1'),
    ])
    setFiles(fileData.files)
    setFolders(folderData.folders)
  }

  useEffect(() => {
    load()
      .catch((error) => setMessage(error instanceof Error ? error.message : 'Failed to load starred items'))
      .finally(() => setLoading(false))
  }, [])

  async function unstar(kind: 'files' | 'folders', id: string) {
    try {
      await apiFetch(`/${kind}/${id}/star`, { method: 'PATCH', body: JSON.stringify({ starred: false }) })
      await load()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not remove star')
    }
  }

  function openFile(file: StarredFile) {
    const params = new URLSearchParams()
    if (file.folderId) params.set('folderId', file.folderId)
    params.set('q', file.name)
    navigate(`/all-files?${params.toString()}`)
  }

  const empty = !loading && files.length === 0 && folders.length === 0

  return (
    <>
      <PageHeader title="Starred" description="Files and folders you starred for quick access." />
      {message ? <p className="mt-4 text-sm font-semibold text-red-500">{message}</p> : null}
      <div className="mt-8 grid gap-4 md:grid-cols-2">
        <MetricCard label="Starred Files" value={String(files.length)} icon={Star} />
        <MetricCard label="Starred Folders" value={String(folders.length)} icon={FolderOpen} />
      </div>

      {loading ? <p className="mt-8 text-sm text-slate-500">Loading...</p> : null}
      {empty ? (
        <Card className="mt-8 p-8 text-center">
          <Star className="mx-auto h-8 w-8 text-yellow-400" />
          <h2 className="mt-3 font-extrabold">Nothing starred yet</h2>
          <p className="mt-1 text-sm text-slate-500">In All Files, right-click a file or open a folder's menu and choose "Star It".</p>
        </Card>
      ) : null}

      {folders.length > 0 ? (
        <>
          <h2 className="mt-8 text-sm font-extrabold uppercase tracking-wide text-slate-500">Folders</h2>
          <div className="mt-3 grid grid-cols-2 gap-4 xl:grid-cols-4">
            {folders.map((folder) => (
              <Card key={folder.id} onClick={() => navigate(`/all-files?folderId=${folder.id}`)} className="group relative flex cursor-pointer flex-col items-center justify-center p-6 transition hover:-translate-y-1 hover:shadow-xl">
                <button
                  type="button"
                  className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-xl hover:bg-slate-100"
                  onClick={(event) => { event.stopPropagation(); unstar('folders', folder.id) }}
                  aria-label={`Remove star from ${folder.name}`}
                  title="Remove star"
                >
                  <Star className="h-4 w-4 fill-yellow-400 text-yellow-400" />
                </button>
                <FolderVisual folder={folder} className="h-16 w-16 transition group-hover:scale-110" />
                <h3 className="mt-4 line-clamp-2 text-center font-extrabold leading-tight">{folder.name}</h3>
                <p className="mt-1 text-xs text-slate-500">Starred {formatDate(folder.starredAt)}</p>
              </Card>
            ))}
          </div>
        </>
      ) : null}

      {files.length > 0 ? (
        <>
          <h2 className="mt-8 text-sm font-extrabold uppercase tracking-wide text-slate-500">Files</h2>
          <div className="mt-3 grid gap-3">
            {files.map((file) => (
              <Card key={file.id} className="flex items-center gap-3 p-4">
                <FileIcon kind={mimeToKind(file.mimeType)} className="h-8 w-8 shrink-0 p-1.5" />
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-sm font-bold" title={file.name}>{file.name}</h3>
                  <p className="truncate text-xs text-slate-500">
                    {formatBytes(file.sizeBytes)} · {file.folder?.name ?? 'All Files'} · Starred {formatDate(file.starredAt)}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => openFile(file)}>Open</Button>
                <button
                  type="button"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl hover:bg-slate-100"
                  onClick={() => unstar('files', file.id)}
                  aria-label={`Remove star from ${file.name}`}
                  title="Remove star"
                >
                  <Star className="h-4 w-4 fill-yellow-400 text-yellow-400" />
                </button>
              </Card>
            ))}
          </div>
        </>
      ) : null}
    </>
  )
}
