import Busboy from 'busboy'
import type { NextFunction, Response } from 'express'
import { Router } from 'express'
import { Readable } from 'stream'
import { z } from 'zod'
import { google } from 'googleapis'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { buildS3ObjectKey, getS3ConfigForAccount, syncS3Quota, uploadS3Object } from '../s3/s3.service.js'
import { createAuditLog } from '../../utils/audit.js'
import { partForChunk, planParts, type PlannedPart } from './split-plan.js'

export const uploadRouter = Router()

type UploadMeta = { fieldName: string; fileName: string; mimeType: string; sizeBytes: bigint; folderId?: string }
type RoutingMode = 'most_available' | 'round_robin' | 'priority'

const batchMetaSchema = z.array(z.object({
  fieldName: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((value) => BigInt(value)),
  folderId: z.string().nullish().transform((value) => value ?? undefined),
}))

function logUpload(message: string, metadata?: Record<string, unknown>) {
  console.info('[upload]', message, metadata ?? '')
}

function syncQuotaInBackground(accountId: string, sessionId: string) {
  logUpload('quota sync started', { accountId, sessionId })
  syncGoogleQuota(accountId)
    .then(() => logUpload('quota sync completed', { accountId, sessionId }))
    .catch((error) => logUpload('quota sync failed', { accountId, sessionId, message: error instanceof Error ? error.message : 'Unknown error' }))
}

function normalizePriorityAccountIds(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function byPriority<T extends { account: { id: string; createdAt: Date } }>(items: T[], priorityAccountIds: string[]) {
  const order = new Map(priorityAccountIds.map((id, index) => [id, index]))
  return [...items].sort((a, b) => {
    const aOrder = order.get(a.account.id)
    const bOrder = order.get(b.account.id)
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder
    if (aOrder !== undefined) return -1
    if (bOrder !== undefined) return 1
    return a.account.createdAt.getTime() - b.account.createdAt.getTime()
  })
}

export async function selectAccount(userId: string, sizeBytes: bigint, reservedBytesByAccount = new Map<string, bigint>(), targetAccountId?: string | null, excludeAccountIds: string[] = []) {
  const accounts = await prisma.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected', ...(targetAccountId ? { id: targetAccountId } : {}) },
    include: { storageAccount: true },
  })

  const stale = accounts.filter((account) => !account.storageAccount?.lastSyncedAt || account.storageAccount.lastSyncedAt.getTime() < Date.now() - 5 * 60_000)
  await Promise.allSettled(stale.map(async (account) => {
    try {
      if (account.provider === 's3') {
        await syncS3Quota(account.id)
      } else {
        await syncGoogleQuota(account.id)
      }
    } catch (err: any) {
      console.error(`[upload] failed to sync quota for account ${account.email} (${account.id}):`, err.message || err)
      await prisma.connectedAccount.update({
        where: { id: account.id },
        data: { lastError: err.message || 'Quota sync failed' }
      }).catch(() => undefined)
    }
  }))

  const fresh = await prisma.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected' },
    include: { storageAccount: true },
  })

  const eligible = fresh
    .filter((account) => !excludeAccountIds.includes(account.id))
    .map((account) => ({ account, availableBytes: account.storageAccount?.availableBytes === null || account.storageAccount?.availableBytes === undefined ? null : account.storageAccount.availableBytes - (reservedBytesByAccount.get(account.id) ?? 0n) }))
    .filter(({ availableBytes }) => availableBytes === null || availableBytes >= sizeBytes)

  if (eligible.length === 0) return null

  if (targetAccountId) {
    const target = eligible.find(e => e.account.id === targetAccountId)
    return target?.account ?? null
  }

  const policy = await prisma.uploadRoutingPolicy.upsert({ where: { userId }, create: { userId, mode: 'most_available', priorityAccountIds: [] }, update: {} })
  const mode = (['most_available', 'round_robin', 'priority'].includes(policy.mode) ? policy.mode : 'most_available') as RoutingMode
  const priorityAccountIds = normalizePriorityAccountIds(policy.priorityAccountIds)

  if (mode === 'priority') return byPriority(eligible, priorityAccountIds)[0]?.account ?? null

  if (mode === 'round_robin') {
    const ordered = byPriority(eligible, priorityAccountIds)
    const selected = ordered[policy.roundRobinCursor % ordered.length]?.account ?? ordered[0]?.account ?? null
    await prisma.uploadRoutingPolicy.update({ where: { userId }, data: { roundRobinCursor: policy.roundRobinCursor + 1 } })
    return selected
  }

  return eligible
    .sort((a, b) => {
      if (a.availableBytes === null && b.availableBytes === null) return a.account.provider === 's3' ? -1 : 1
      if (a.availableBytes === null) return a.account.provider === 's3' ? -1 : 1
      if (b.availableBytes === null) return b.account.provider === 's3' ? 1 : -1
      return Number(b.availableBytes - a.availableBytes)
    })[0]?.account
}

export async function handleUpload(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    logUpload('request started', { userId: req.user!.id, contentLength: req.headers['content-length'] })
    const contentType = req.headers['content-type']
    if (!contentType?.includes('multipart/form-data')) return res.status(400).json({ code: 'UPLOAD_INVALID_CONTENT_TYPE', message: 'multipart/form-data required.' })

    const busboy = Busboy({ headers: req.headers, limits: { files: 25, fileSize: env.MAX_UPLOAD_BYTES } })
    const fields: { sizeBytes?: bigint; fileName?: string; mimeType?: string; folderId?: string } = {}
    let batchMeta: UploadMeta[] | null = null
    let responded = false
    let fileSeen = false
    const reservedBytesByAccount = new Map<string, bigint>()
    const completed: Array<Record<string, unknown>> = []
    const failed: Array<{ fileName: string; code: string; message: string }> = []
    const pendingUploads: Array<Promise<void>> = []

    const fail = async (status: number, code: string, message: string) => {
      if (responded) return
      responded = true
      req.unpipe(busboy)
      req.resume()
      return res.status(status).json({ code, message })
    }

    const parseBatchMeta = (value: string): UploadMeta[] => batchMetaSchema.parse(JSON.parse(value))

    const metaForFile = (fieldName: string, info: { filename: string; mimeType: string }) => {
      if (batchMeta) return batchMeta.find((item) => item.fieldName === fieldName)
      const sizeBytes = fields.sizeBytes
      if (!sizeBytes) return null
      return { fieldName, sizeBytes, fileName: fields.fileName || info.filename, mimeType: fields.mimeType || info.mimeType || 'application/octet-stream', folderId: fields.folderId }
    }

    const uploadOne = async (fieldName: string, fileStream: NodeJS.ReadableStream, info: { filename: string; mimeType: string }) => {
      const meta = metaForFile(fieldName, info)
      const fileName = meta?.fileName || info.filename
      try {
        fileStream.on('limit', () => logUpload('file stream size limit reached', { fileName }))
        if (!meta?.sizeBytes || meta.sizeBytes <= 0n) {
          fileStream.resume()
          failed.push({ fileName, code: 'UPLOAD_SIZE_REQUIRED', message: 'sizeBytes field must be sent before file field.' })
          return
        }
        if (meta.sizeBytes > BigInt(env.MAX_UPLOAD_BYTES)) {
          fileStream.resume()
          failed.push({ fileName, code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' })
          return
        }

        const folderId = meta.folderId || null
        let targetAccountId: string | undefined = undefined
        if (folderId) {
          const folderRecord = await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: req.user!.id, deletedAt: null } })
          if (folderRecord.connectedAccountId) {
            targetAccountId = folderRecord.connectedAccountId
          }
        }

        const account = await selectAccount(req.user!.id, meta.sizeBytes, reservedBytesByAccount, targetAccountId)
        if (!account) {
          fileStream.resume()
          failed.push({ fileName, code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space for this upload.' })
          return
        }
        reservedBytesByAccount.set(account.id, (reservedBytesByAccount.get(account.id) ?? 0n) + meta.sizeBytes)

        const session = await prisma.uploadSession.create({ data: { userId: req.user!.id, targetConnectedAccountId: account.id, folderId, fileName, mimeType: meta.mimeType, sizeBytes: meta.sizeBytes, status: 'uploading' } })
        logUpload('file upload started', { sessionId: session.id, accountId: account.id, fileName, sizeBytes: meta.sizeBytes.toString() })
        const chunks: Buffer[] = []
        fileStream.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        await new Promise<void>((resolve, reject) => {
          fileStream.on('end', resolve)
          fileStream.on('error', reject)
        })
        const fileBuffer = Buffer.concat(chunks)
        const streamedBytes = BigInt(fileBuffer.length)

        let providerFileId = ''
        let s3FileId: string | null = null
        let uploadedName = fileName
        let uploadedMimeType = meta.mimeType
        if (account.provider === 's3') {
          const config = await getS3ConfigForAccount(account.id, req.user!.id)
          const provisionalFile = await prisma.file.create({
            data: { userId: req.user!.id, connectedAccountId: account.id, folderId, provider: 's3', providerFileId: 'pending', name: fileName, mimeType: meta.mimeType, sizeBytes: meta.sizeBytes, status: 'uploading' },
          })
          s3FileId = provisionalFile.id
          providerFileId = buildS3ObjectKey(config, req.user!.id, provisionalFile.id, fileName)
          await uploadS3Object(config, providerFileId, Readable.from(fileBuffer), meta.mimeType)
          await prisma.file.update({ where: { id: provisionalFile.id }, data: { providerFileId, status: 'active', blobs: { create: { sizeBytes: meta.sizeBytes, connectedAccountId: account.id, provider: 's3', providerFileId } } } })
          completed.push({ ...provisionalFile, providerFileId, status: 'active', sizeBytes: provisionalFile.sizeBytes.toString() })
          logUpload('s3 upload completed', { sessionId: session.id, accountId: account.id, fileName })
        } else {
          const auth = await getAuthedGoogleClient(account)
          const drive = google.drive({ version: 'v3', auth })
          const appFolderId = await ensureGoogleAppFolder(account)
          let targetParentId = appFolderId
          if (folderId) {
            const folderRecord = await prisma.folder.findFirst({ where: { id: folderId, userId: req.user!.id } })
            if (folderRecord?.providerFolderId) {
              targetParentId = folderRecord.providerFolderId
            }
          }
          const uploaded = await drive.files.create({
            requestBody: { name: fileName, parents: [targetParentId] },
            media: { mimeType: meta.mimeType, body: Readable.from(fileBuffer) },
            fields: 'id,name,mimeType,size',
          })
          providerFileId = uploaded.data.id ?? ''
          uploadedName = uploaded.data.name ?? fileName
          uploadedMimeType = uploaded.data.mimeType ?? meta.mimeType
          logUpload('google upload completed', { sessionId: session.id, accountId: account.id, fileName })
        }

        if (streamedBytes !== meta.sizeBytes) {
          if (s3FileId) await prisma.file.update({ where: { id: s3FileId }, data: { status: 'deleted', deletedAt: new Date() } }).catch(() => undefined)
          await prisma.uploadSession.update({ where: { id: session.id }, data: { status: 'failed', errorMessage: 'Streamed byte count did not match declared size.' } })
          failed.push({ fileName, code: 'UPLOAD_SIZE_MISMATCH', message: 'Streamed byte count did not match declared size.' })
          return
        }

        const file = account.provider === 's3' ? null : await prisma.file.create({ data: { userId: req.user!.id, connectedAccountId: account.id, folderId, provider: 'google_drive', providerFileId, name: uploadedName, mimeType: uploadedMimeType, sizeBytes: meta.sizeBytes, blobs: { create: { sizeBytes: meta.sizeBytes, connectedAccountId: account.id, provider: 'google_drive', providerFileId } } } })
        if (file) {
          logUpload('database file created', { sessionId: session.id, fileId: file.id, accountId: account.id })
          completed.push({ ...file, sizeBytes: file.sizeBytes.toString() })
        }
        await prisma.uploadSession.update({ where: { id: session.id }, data: { status: 'completed', completedAt: new Date() } })
        if (account.provider === 's3') syncS3Quota(account.id).catch(() => undefined)
        else syncQuotaInBackground(account.id, session.id)
      } catch (error) {
        fileStream.resume()
        logUpload('file upload failed', { fileName, message: error instanceof Error ? error.message : 'Upload failed' })
        failed.push({ fileName, code: 'UPLOAD_FAILED', message: error instanceof Error ? error.message : 'Upload failed' })
      }
    }

    busboy.on('field', (name, value) => {
      // Listeners run outside this function's try/catch, so an uncaught throw here stops the process.
      try {
        if (name === 'sizeBytes') fields.sizeBytes = BigInt(value)
        if (name === 'fileName') fields.fileName = value
        if (name === 'mimeType') fields.mimeType = value
        if (name === 'folderId') fields.folderId = value
        if (name === 'filesMeta') batchMeta = parseBatchMeta(value)
      } catch {
        void fail(400, 'UPLOAD_INVALID_METADATA', 'Upload metadata is invalid.')
      }
    })

    busboy.on('file', (name, fileStream, info) => {
      fileSeen = true
      if (responded) {
        fileStream.resume()
        return
      }
      pendingUploads.push(uploadOne(name, fileStream, info))
    })

    busboy.on('error', (error) => {
      logUpload('multipart parser failed', { message: error instanceof Error ? error.message : 'Unknown error' })
      if (!responded) {
        responded = true
        next(error)
      }
    })

    busboy.on('finish', () => {
      if (!responded && !fileSeen) return fail(400, 'UPLOAD_FILE_REQUIRED', 'file field required.')
      Promise.all(pendingUploads).then(() => {
        if (responded) return
        responded = true
        logUpload('response sent', { completed: completed.length, failed: failed.length })
        if (completed.length === 0) return res.status(400).json({ code: failed[0]?.code ?? 'UPLOAD_FAILED', message: failed[0]?.message ?? 'Upload failed', failed })
        if (!batchMeta && completed.length === 1 && failed.length === 0) return res.status(201).json({ file: completed[0] })
        return res.status(201).json({ files: completed, failed })
      }).catch(next)
    })

    req.pipe(busboy)
  } catch (error) {
    return next(error)
  }
}

uploadRouter.post('/', requireAuth, handleUpload)


// Resumable upload endpoints

type ConnectedAccountRecord = Awaited<ReturnType<typeof prisma.connectedAccount.findFirstOrThrow>>
type SplitPart = { accountId: string; byteOffset: string; sizeBytes: string; sessionUri: string; providerFileId: string | null }
// Kept on the upload session while a split upload is in progress. Byte counts are strings for JSON.
type SplitUpload = { fileId: string; parts: SplitPart[] }

async function googleBearer(account: ConnectedAccountRecord) {
  const token = await (await getAuthedGoogleClient(account)).getAccessToken()
  return `Bearer ${token.token}`
}

async function openDriveSession(account: ConnectedAccountRecord, name: string, mimeType: string, sizeBytes: bigint, parentId: string) {
  const headers = new Headers()
  headers.set('Authorization', await googleBearer(account))
  headers.set('Content-Type', 'application/json')
  headers.set('X-Upload-Content-Type', mimeType)
  headers.set('X-Upload-Content-Length', sizeBytes.toString())

  const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name, parents: [parentId] })
  })
  if (!initRes.ok) {
    const errText = await initRes.text()
    throw new Error(`Google API Init Error: ${errText}`)
  }
  const sessionUri = initRes.headers.get('location')
  if (!sessionUri) throw new Error('Google API did not return Location header.')
  return sessionUri
}

// How far a Drive resumable session has got; fileId is set once Drive has created the file.
async function driveSessionState(account: ConnectedAccountRecord, sessionUri: string, sizeBytes: bigint): Promise<{ offset: bigint; fileId?: string }> {
  const headers = new Headers()
  headers.set('Authorization', await googleBearer(account))
  headers.set('Content-Range', `bytes */${sizeBytes}`)
  const queryRes = await fetch(sessionUri, { method: 'PUT', headers })
  if (queryRes.ok) {
    const meta = await queryRes.json().catch(() => ({})) as { id?: string }
    return { offset: sizeBytes, fileId: meta.id }
  }
  // e.g. bytes=0-1048575
  const range = queryRes.status === 308 ? queryRes.headers.get('range') : null
  return { offset: range ? BigInt(range.split('-')[1]) + 1n : 0n }
}

async function putDriveChunk(account: ConnectedAccountRecord, sessionUri: string, contentRange: string, length: bigint, body: AuthRequest) {
  const headers = new Headers()
  headers.set('Authorization', await googleBearer(account))
  headers.set('Content-Range', contentRange)
  headers.set('Content-Length', length.toString())
  // Stream chunk body from client to Google Drive resumable URI
  return fetch(sessionUri, { method: 'PUT', headers, body: body as any, duplex: 'half' } as any)
}

async function startSplitUpload(userId: string, body: { fileName: string; mimeType: string }, folderId: string | null, sizeBytes: bigint, plan: PlannedPart[]) {
  const accounts = await prisma.connectedAccount.findMany({ where: { id: { in: plan.map((part) => part.accountId) }, userId } })
  // The file row exists from the start so finished parts can be recorded against it; it stays hidden until every part is in.
  const file = await prisma.file.create({ data: { userId, connectedAccountId: plan[0].accountId, folderId, provider: 'google_drive', providerFileId: 'pending', name: body.fileName, mimeType: body.mimeType, sizeBytes, status: 'uploading' } })
  try {
    const parts: SplitPart[] = []
    for (const [index, part] of plan.entries()) {
      const account = accounts.find((item) => item.id === part.accountId)!
      const whole = plan.length === 1
      const name = whole ? body.fileName : `${body.fileName}.9dpart-${index + 1}-of-${plan.length}`
      const sessionUri = await openDriveSession(account, name, whole ? body.mimeType : 'application/octet-stream', part.sizeBytes, await ensureGoogleAppFolder(account))
      parts.push({ accountId: part.accountId, byteOffset: part.byteOffset.toString(), sizeBytes: part.sizeBytes.toString(), sessionUri, providerFileId: null })
    }
    const splitUpload: SplitUpload = { fileId: file.id, parts }
    return await prisma.uploadSession.create({ data: { userId, targetConnectedAccountId: plan[0].accountId, folderId, fileName: body.fileName, mimeType: body.mimeType, sizeBytes, status: 'uploading', splitUpload } })
  } catch (error) {
    await prisma.file.delete({ where: { id: file.id } }).catch(() => undefined)
    throw error
  }
}

// Records a finished part. Returns the file once every part is in.
async function recordSplitPart(sessionId: string, userId: string, split: SplitUpload, index: number, providerFileId: string) {
  const part = split.parts[index]
  part.providerFileId = providerFileId
  // 'uploading' blobs are invisible to downloads, copies and sync's missing-file checks until the file is complete.
  await prisma.fileBlob.upsert({
    where: { fileId_partIndex_connectedAccountId: { fileId: split.fileId, partIndex: index, connectedAccountId: part.accountId } },
    create: { fileId: split.fileId, partIndex: index, byteOffset: BigInt(part.byteOffset), sizeBytes: BigInt(part.sizeBytes), connectedAccountId: part.accountId, provider: 'google_drive', providerFileId, status: 'uploading' },
    update: { providerFileId },
  })
  await prisma.uploadSession.update({ where: { id: sessionId }, data: { splitUpload: split } })
  if (split.parts.some((item) => !item.providerFileId)) return null

  const [file] = await prisma.$transaction([
    prisma.file.update({ where: { id: split.fileId }, data: { providerFileId: split.parts[0].providerFileId!, status: 'active' } }),
    prisma.fileBlob.updateMany({ where: { fileId: split.fileId, status: 'uploading' }, data: { status: 'active' } }),
    prisma.uploadSession.update({ where: { id: sessionId }, data: { status: 'completed', completedAt: new Date() } }),
  ])
  await createAuditLog(userId, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: file.sizeBytes.toString(), parts: split.parts.length })
  for (const accountId of new Set(split.parts.map((item) => item.accountId))) syncQuotaInBackground(accountId, sessionId)
  return file
}

// 1. Initialize resumable session
uploadRouter.post('/resumable/init', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      fileName: z.string().min(1),
      mimeType: z.string().min(1),
      sizeBytes: z.string(),
      folderId: z.string().nullable().optional(),
      targetAccountId: z.string().nullable().optional()
    }).parse(req.body)

    const sizeBytes = BigInt(body.sizeBytes)
    if (sizeBytes <= 0n) return res.status(400).json({ code: 'UPLOAD_SIZE_REQUIRED', message: 'Valid sizeBytes required.' })
    if (sizeBytes > BigInt(env.MAX_UPLOAD_BYTES)) return res.status(400).json({ code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' })

    const folderId = body.folderId || null
    let targetAccountId = body.targetAccountId
    if (folderId) {
      const folderRecord = await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: req.user!.id, deletedAt: null } })
      if (folderRecord.connectedAccountId) {
        targetAccountId = folderRecord.connectedAccountId
      }
    }

    const account = await selectAccount(req.user!.id, sizeBytes, undefined, targetAccountId)
    if (!account) {
      // An account the user picked is respected. A folder's account is not: a split file's parts can't share one Drive folder anyway.
      const policy = body.targetAccountId ? null : await prisma.uploadRoutingPolicy.findUnique({ where: { userId: req.user!.id } })
      if (!policy?.allowSplit) {
        return res.status(400).json({ code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: body.targetAccountId ? 'No connected storage account has enough space.' : 'No connected storage account has enough space. Turn on "Split large files" in Quota Tracker to spread a file across your Google Drives.' })
      }
      // selectAccount has just refreshed stale quotas. Only Google Drive takes resumable uploads.
      const drives = await prisma.connectedAccount.findMany({ where: { userId: req.user!.id, provider: 'google_drive', status: 'connected' }, include: { storageAccount: true } })
      const plan = planParts(drives.map((drive) => ({ accountId: drive.id, availableBytes: drive.storageAccount?.availableBytes ?? null })), sizeBytes)
      if (!plan) return res.status(400).json({ code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'Your connected Google Drives do not have enough free space between them for this file.' })
      const session = await startSplitUpload(req.user!.id, body, folderId, sizeBytes, plan)
      logUpload('split upload started', { sessionId: session.id, parts: plan.length })
      return res.status(201).json({ sessionId: session.id, provider: 'google_drive', offset: 0, parts: plan.length })
    }

    if (account.provider !== 'google_drive') {
      const session = await prisma.uploadSession.create({
        data: {
          userId: req.user!.id,
          targetConnectedAccountId: account.id,
          folderId,
          fileName: body.fileName,
          mimeType: body.mimeType,
          sizeBytes,
          status: 'uploading'
        }
      })
      return res.status(201).json({ sessionId: session.id, provider: account.provider, offset: 0 })
    }

    const appFolderId = await ensureGoogleAppFolder(account)
    let targetParentId = appFolderId
    if (folderId) {
      const folderRecord = await prisma.folder.findFirst({ where: { id: folderId, userId: req.user!.id } })
      if (folderRecord?.providerFolderId) {
        targetParentId = folderRecord.providerFolderId
      }
    }

    // Initiate Google Drive Resumable Session
    const sessionUri = await openDriveSession(account, body.fileName, body.mimeType, sizeBytes, targetParentId)

    const session = await prisma.uploadSession.create({
      data: {
        userId: req.user!.id,
        targetConnectedAccountId: account.id,
        folderId,
        fileName: body.fileName,
        mimeType: body.mimeType,
        sizeBytes,
        status: 'uploading',
        googleSessionUri: sessionUri
      }
    })

    return res.status(201).json({ sessionId: session.id, provider: 'google_drive', offset: 0 })
  } catch (error) {
    return next(error)
  }
})

// 2. Query/Resume resumable status
uploadRouter.get('/resumable/status/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    if (session.status === 'completed') {
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }

    if (session.splitUpload) {
      const split = session.splitUpload as unknown as SplitUpload
      const index = split.parts.findIndex((part) => !part.providerFileId)
      // shortcut: every part recorded but the file never completed (a crash in between) reports failed; finish the file here if that shows up.
      if (index === -1) return res.json({ status: 'failed', offset: '0' })
      const part = split.parts[index]
      const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: part.accountId, userId: req.user!.id } })
      const state = await driveSessionState(account, part.sessionUri, BigInt(part.sizeBytes))
      if (state.fileId) {
        // Drive finished the part but the response that would have recorded it was lost.
        const file = await recordSplitPart(session.id, req.user!.id, split, index, state.fileId)
        if (file) return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
      }
      return res.json({ status: 'uploading', offset: (BigInt(part.byteOffset) + state.offset).toString() })
    }

    if (!session.googleSessionUri || !session.targetConnectedAccountId) {
      return res.json({ status: 'uploading', offset: '0' })
    }

    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id }
    })

    // Query Google Drive for uploaded offset
    const state = await driveSessionState(account, session.googleSessionUri, session.sizeBytes)
    if (state.fileId) return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    return res.json({ status: 'uploading', offset: state.offset.toString() })
  } catch (error) {
    return res.json({ status: 'failed', offset: '0' })
  }
})

// 3. Upload chunk
uploadRouter.put('/resumable/chunk/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    const rangeHeader = req.headers['content-range']
    if (!rangeHeader || typeof rangeHeader !== 'string') {
      return res.status(400).json({ code: 'MISSING_CONTENT_RANGE', message: 'Content-Range header is required.' })
    }

    // Parse Content-Range, e.g. bytes 0-5242879/10485760
    const match = rangeHeader.match(/bytes\s+(\d+)-(\d+)\/(\d+)/)
    if (!match) return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'Invalid Content-Range format.' })

    const startByte = BigInt(match[1])
    const endByte = BigInt(match[2])
    const totalBytes = BigInt(match[3])

    if (session.splitUpload) {
      const split = session.splitUpload as unknown as SplitUpload
      const index = partForChunk(split.parts.map((part) => ({ byteOffset: BigInt(part.byteOffset), sizeBytes: BigInt(part.sizeBytes) })), startByte, endByte)
      if (totalBytes !== session.sizeBytes || endByte < startByte || index === -1) return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'Content-Range does not match this upload.' })
      if (index === 'crosses') return res.status(400).json({ code: 'CHUNK_CROSSES_PART', message: 'Chunk crosses a part boundary; send chunks of 5 MiB.' })

      const part = split.parts[index]
      const partOffset = BigInt(part.byteOffset)
      const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: part.accountId, userId: req.user!.id } })
      const putRes = await putDriveChunk(account, part.sessionUri, `bytes ${startByte - partOffset}-${endByte - partOffset}/${part.sizeBytes}`, endByte - startByte + 1n, req)

      if (putRes.status === 308) return res.json({ status: 'uploading', offset: (endByte + 1n).toString() })
      if (putRes.ok) {
        const partMeta = await putRes.json() as { id: string }
        const file = await recordSplitPart(session.id, req.user!.id, split, index, partMeta.id)
        if (file) return res.status(201).json({ status: 'completed', file: { ...file, sizeBytes: file.sizeBytes.toString() } })
        return res.json({ status: 'uploading', offset: (endByte + 1n).toString() })
      }

      const errorMsg = await putRes.text()
      await prisma.uploadSession.update({ where: { id: session.id }, data: { status: 'failed', errorMessage: errorMsg } })
      return res.status(putRes.status).json({ code: 'UPLOAD_FAILED', message: errorMsg })
    }

    if (!session.googleSessionUri || !session.targetConnectedAccountId) {
      return res.status(400).json({ code: 'UNSUPPORTED_PROVIDER', message: 'Only Google Drive resumable uploads supported.' })
    }

    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id }
    })

    const putRes = await putDriveChunk(account, session.googleSessionUri, rangeHeader, endByte - startByte + 1n, req)

    if (putRes.status === 308) {
      return res.json({ status: 'uploading', offset: (endByte + 1n).toString() })
    }

    if (putRes.ok) {
      // Completed! Parse metadata
      const fileMeta = await putRes.json() as { id: string; name: string; mimeType: string }

      let existingFile = await prisma.file.findFirst({
        where: { providerFileId: fileMeta.id, userId: req.user!.id }
      })

      if (!existingFile) {
        existingFile = await prisma.file.create({
          data: {
            userId: req.user!.id,
            connectedAccountId: account.id,
            folderId: session.folderId,
            provider: 'google_drive',
            providerFileId: fileMeta.id,
            name: fileMeta.name || session.fileName,
            mimeType: fileMeta.mimeType || session.mimeType,
            sizeBytes: totalBytes,
            blobs: { create: { sizeBytes: totalBytes, connectedAccountId: account.id, provider: 'google_drive', providerFileId: fileMeta.id } }
          }
        })
      }

      await prisma.uploadSession.update({
        where: { id: session.id },
        data: { status: 'completed', completedAt: new Date() }
      })

      await createAuditLog(req.user!.id, 'UPLOAD_FILE', 'file', existingFile.id, { name: existingFile.name, size: existingFile.sizeBytes.toString() })

      syncQuotaInBackground(account.id, session.id)

      return res.status(201).json({ status: 'completed', file: { ...existingFile, sizeBytes: existingFile.sizeBytes.toString() } })
    }

    const errorMsg = await putRes.text()
    await prisma.uploadSession.update({
      where: { id: session.id },
      data: { status: 'failed', errorMessage: errorMsg }
    })

    return res.status(putRes.status).json({ code: 'UPLOAD_FAILED', message: errorMsg })
  } catch (error) {
    return next(error)
  }
})
