export type UploadSelection = {
  files: { file: File; path: string }[]
  emptyFolders: string[]
}

export function selectFiles(files: FileList): UploadSelection {
  return {
    files: Array.from(files, file => ({ file, path: file.webkitRelativePath || file.name })),
    emptyFolders: [],
  }
}

export async function readDroppedFiles(data: DataTransfer): Promise<UploadSelection> {
  const fallback = selectFiles(data.files)
  const entries = Array.from(data.items)
    .filter(item => item.kind === 'file')
    .map(item => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }))
  if (!entries.some(({ entry }) => entry?.isDirectory)) return fallback

  const selection: UploadSelection = { files: [], emptyFolders: [] }

  async function visit(entry: FileSystemEntry, parent = '') {
    const path = parent + entry.name
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
      selection.files.push({ file, path })
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      let isEmpty = true
      while (true) {
        const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
        if (children.length === 0) break
        isEmpty = false
        for (const child of children) await visit(child, path + '/')
      }
      if (isEmpty) selection.emptyFolders.push(path)
    }
  }

  for (const { entry, file } of entries) {
    if (entry) await visit(entry)
    else if (file) selection.files.push({ file, path: file.name })
  }
  return selection
}

export async function prepareFolderUpload(
  selection: UploadSelection,
  destinationId: string | null,
  createFolder: (name: string, parentId: string | null) => Promise<string>,
) {
  const folderIds = new Map<string, string | null>([['', destinationId]])

  async function getFolderId(path: string): Promise<string | null> {
    const existingId = folderIds.get(path)
    if (existingId !== undefined) return existingId
    const separator = path.lastIndexOf('/')
    const parentId = await getFolderId(separator < 0 ? '' : path.slice(0, separator))
    const id = await createFolder(path.slice(separator + 1), parentId)
    folderIds.set(path, id)
    return id
  }

  for (const path of selection.emptyFolders) await getFolderId(path)

  const uploads = []
  for (const { file, path } of selection.files) {
    const separator = path.lastIndexOf('/')
    const folderId = await getFolderId(separator < 0 ? '' : path.slice(0, separator))
    uploads.push({ file, path, folderId })
  }
  return uploads
}
