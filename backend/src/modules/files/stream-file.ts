import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File, FileBlob } from '@prisma/client'
import type { Response } from 'express'
import { google } from 'googleapis'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { contentDisposition } from '../../utils/content-disposition.js'
import { HttpError } from '../../utils/http-error.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, deleteS3Object, getS3ConfigForAccount, streamS3File } from '../s3/s3.service.js'
import { normalizeHeaders, streamGoogleFile } from './stream-google-file.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }
type Part = { byteOffset: bigint; sizeBytes: bigint; copies: FileWithAccount[] }

// The file as stored by one blob, in the shape the provider functions take.
export function blobAsFile<T extends File>(file: T, blob: FileBlob & { connectedAccount: ConnectedAccount }) {
  return { ...file, provider: blob.provider, providerFileId: blob.providerFileId, connectedAccountId: blob.connectedAccountId, connectedAccount: blob.connectedAccount }
}

// A split file is stored as several parts; File.providerFileId then names only the first.
export async function isSplitFile(fileId: string) {
  return (await prisma.fileBlob.count({ where: { fileId, partIndex: { gt: 0 } } })) > 0
}

export async function deleteStoredCopy(copy: FileWithAccount) {
  if (copy.provider === 's3') return deleteS3Object(copy)
  const drive = google.drive({ version: 'v3', auth: await getAuthedGoogleClient(copy.connectedAccount) })
  // Already gone counts as deleted.
  await drive.files.delete({ fileId: copy.providerFileId }).catch((error: { status?: number; code?: unknown }) => {
    if (error?.status !== 404 && error?.code !== 404) throw error
  })
}

// The stored bytes of one copy, or a `bytes=a-b` range of them. Google Docs-type files have none.
export async function readStoredCopy(copy: FileWithAccount, range?: string): Promise<Readable> {
  if (copy.provider === 's3') {
    const config = await getS3ConfigForAccount(copy.connectedAccountId)
    const response = await createS3Client(config).send(new GetObjectCommand({ Bucket: config.bucket, Key: copy.providerFileId, Range: range }))
    if (!response.Body) throw new Error('S3 returned no body.')
    return response.Body as Readable
  }
  const auth = await getAuthedGoogleClient(copy.connectedAccount)
  const headers = { ...normalizeHeaders(await auth.getRequestHeaders()), ...(range ? { Range: range } : {}) }
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${copy.providerFileId}?alt=media`, { headers })
  if (!response.ok || !response.body) throw new Error(`Google Drive returned ${response.status}.`)
  return Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
}

// A split file's parts, each with its readable copies; null when some part has no copy on a connected account.
async function loadParts(file: FileWithAccount): Promise<Part[] | null> {
  const blobs = await prisma.fileBlob.findMany({ where: { fileId: file.id, status: 'active', connectedAccount: { status: 'connected' } }, include: { connectedAccount: true }, orderBy: { partIndex: 'asc' } })
  const parts: Part[] = []
  for (const blob of blobs) {
    const last = parts.at(-1)
    if (last && last.byteOffset === blob.byteOffset) last.copies.push(blobAsFile(file, blob))
    else parts.push({ byteOffset: blob.byteOffset, sizeBytes: blob.sizeBytes, copies: [blobAsFile(file, blob)] })
  }
  let next = 0n
  for (const part of parts) {
    if (part.byteOffset !== next) return null
    next += part.sizeBytes
  }
  return next === file.sizeBytes ? parts : null
}

async function openPart(part: Part, range: string) {
  let lastError: unknown
  for (const copy of part.copies) {
    try {
      return await readStoredCopy(copy, range)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

async function* readParts(parts: Part[], start: bigint, end: bigint) {
  for (const part of parts) {
    const partEnd = part.byteOffset + part.sizeBytes - 1n
    if (partEnd < start || part.byteOffset > end) continue
    const from = (start > part.byteOffset ? start : part.byteOffset) - part.byteOffset
    const to = (end < partEnd ? end : partEnd) - part.byteOffset
    yield* await openPart(part, `bytes=${from}-${to}`)
  }
}

const partUnavailable = () => new HttpError(503, 'FILE_PART_UNAVAILABLE', 'Part of this file is stored on an account that is disconnected or missing.')

// The whole content of a split file, joined from its parts.
export async function readSplitFile(file: FileWithAccount) {
  const parts = await loadParts(file)
  if (!parts) throw partUnavailable()
  return Readable.from(readParts(parts, 0n, file.sizeBytes - 1n))
}

async function streamSplitFile(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions) {
  const parts = await loadParts(file)
  if (!parts) throw partUnavailable()
  const size = file.sizeBytes
  let start = 0n
  let end = size - 1n
  // A single range, or a suffix like bytes=-500. Anything else gets the whole file, which HTTP allows.
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
  const partial = Boolean(match && (match[1] || match[2]))
  if (match && partial) {
    if (match[1]) {
      start = BigInt(match[1])
      if (match[2] && BigInt(match[2]) < end) end = BigInt(match[2])
    } else {
      start = size > BigInt(match[2]) ? size - BigInt(match[2]) : 0n
    }
    if (start > end) {
      res.setHeader('Content-Range', `bytes */${size}`)
      throw new HttpError(416, 'RANGE_NOT_SATISFIABLE', 'Requested range is outside the file.')
    }
  }

  res.status(partial ? 206 : 200)
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Length', (end - start + 1n).toString())
  if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  if (options.disposition) res.setHeader('Content-Disposition', contentDisposition(options.disposition, file.name))
  // After headers there is no error to send: pipeline ends the response early, and players abort ranges all the time.
  await pipeline(Readable.from(readParts(parts, start, end)), res).catch(() => undefined)
}

function streamCopy(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions) {
  if (file.provider === 's3') return streamS3File(file, range, res, options)
  return streamGoogleFile(file, range, res, options)
}

// Streams the primary copy, falling back to other stored copies if it can't be read.
export async function streamProviderFile(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  if (await isSplitFile(file.id)) return streamSplitFile(file, range, res, options)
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
