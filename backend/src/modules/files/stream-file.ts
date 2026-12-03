import type { ConnectedAccount, File, FileBlob } from '@prisma/client'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { streamGoogleFile } from './stream-google-file.js'
import { streamS3File } from '../s3/s3.service.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }

// The file as stored by one blob, in the shape the provider functions take.
export function blobAsFile<T extends File>(file: T, blob: FileBlob & { connectedAccount: ConnectedAccount }) {
  return { ...file, provider: blob.provider, providerFileId: blob.providerFileId, connectedAccountId: blob.connectedAccountId, connectedAccount: blob.connectedAccount }
}

function streamCopy(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions) {
  if (file.provider === 's3') return streamS3File(file, range, res, options)
  return streamGoogleFile(file, range, res, options)
}

// Streams the primary copy, falling back to other stored copies if it can't be read.
export async function streamProviderFile(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  const blobs = await prisma.fileBlob.findMany({ where: { fileId: file.id, status: 'active' }, include: { connectedAccount: true } })
  const rank = (copy: FileWithAccount) => copy.connectedAccountId === file.connectedAccountId && copy.providerFileId === file.providerFileId ? 0 : copy.connectedAccount.status === 'connected' ? 1 : 2
  const copies = blobs.length === 0
    ? [file]
    : blobs.map((blob) => blobAsFile(file, blob)).sort((a, b) => rank(a) - rank(b))

  for (const [index, copy] of copies.entries()) {
    try {
      return await streamCopy(copy, range, res, options)
    } catch (error) {
      if (res.headersSent || index === copies.length - 1) throw error
      console.warn('[stream] copy unreadable, trying next', { fileId: file.id, accountId: copy.connectedAccountId, message: error instanceof Error ? error.message : 'Unknown error' })
    }
  }
}
