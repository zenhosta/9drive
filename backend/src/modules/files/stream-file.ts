import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File, FileBlob } from '@prisma/client'
import type { Response } from 'express'
import { google } from 'googleapis'
import { Readable } from 'node:stream'
import { prisma } from '../../config/prisma.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, deleteS3Object, getS3ConfigForAccount, streamS3File } from '../s3/s3.service.js'
import { normalizeHeaders, streamGoogleFile } from './stream-google-file.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }

// The file as stored by one blob, in the shape the provider functions take.
export function blobAsFile<T extends File>(file: T, blob: FileBlob & { connectedAccount: ConnectedAccount }) {
  return { ...file, provider: blob.provider, providerFileId: blob.providerFileId, connectedAccountId: blob.connectedAccountId, connectedAccount: blob.connectedAccount }
}

export async function deleteStoredCopy(copy: FileWithAccount) {
  if (copy.provider === 's3') return deleteS3Object(copy)
  const drive = google.drive({ version: 'v3', auth: await getAuthedGoogleClient(copy.connectedAccount) })
  // Already gone counts as deleted.
  await drive.files.delete({ fileId: copy.providerFileId }).catch((error: { status?: number; code?: unknown }) => {
    if (error?.status !== 404 && error?.code !== 404) throw error
  })
}

// The stored bytes of one copy. Google Docs-type files have none and can't be read this way.
export async function readStoredCopy(copy: FileWithAccount): Promise<Readable> {
  if (copy.provider === 's3') {
    const config = await getS3ConfigForAccount(copy.connectedAccountId)
    const response = await createS3Client(config).send(new GetObjectCommand({ Bucket: config.bucket, Key: copy.providerFileId }))
    if (!response.Body) throw new Error('S3 returned no body.')
    return response.Body as Readable
  }
  const auth = await getAuthedGoogleClient(copy.connectedAccount)
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${copy.providerFileId}?alt=media`, { headers: normalizeHeaders(await auth.getRequestHeaders()) })
  if (!response.ok || !response.body) throw new Error(`Google Drive returned ${response.status}.`)
  return Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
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
