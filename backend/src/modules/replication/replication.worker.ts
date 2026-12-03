import type { ConnectedAccount, File, FileBlob } from '@prisma/client'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline, Transform, type Readable } from 'node:stream'
import { google } from 'googleapis'
import { prisma } from '../../config/prisma.js'
import { blobAsFile, deleteStoredCopy, readStoredCopy } from '../files/stream-file.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient } from '../google/google.service.js'
import { buildS3ObjectKey, getS3ConfigForAccount, uploadS3Object } from '../s3/s3.service.js'
import { selectAccount } from '../uploads/upload.routes.js'

// Keeps each file's number of copies at its owner's `copies` setting. Assumes one backend process.

const TICK_MS = 60_000
const RETRY_AFTER_MS = 30 * 60_000
const retryAt = new Map<string, number>()
let running = false

type BlobWithAccount = FileBlob & { connectedAccount: ConnectedAccount }
type Part = { partIndex: number; byteOffset: bigint; sizeBytes: bigint; name: string }

function log(message: string, metadata?: Record<string, unknown>) {
  console.info('[replication]', message, metadata ?? '')
}

export function startReplicationWorker() {
  removeInterruptedCopies()
    .catch((error) => log('cleanup failed', { message: error instanceof Error ? error.message : 'Unknown error' }))
    .finally(() => {
      setInterval(() => void tick(), TICK_MS)
      void tick()
    })
}

// A copy still 'pending' at startup was cut off by a restart: remove what was written.
async function removeInterruptedCopies() {
  const pending = await prisma.fileBlob.findMany({ where: { status: 'pending' }, include: { connectedAccount: true, file: true } })
  for (const blob of pending) {
    await deleteStoredCopy(blobAsFile(blob.file, blob)).catch(() => undefined)
    await prisma.fileBlob.delete({ where: { id: blob.id } })
  }
  if (pending.length > 0) log('removed interrupted copies', { count: pending.length })
}

async function tick() {
  if (running) return
  running = true
  try {
    const policies = await prisma.uploadRoutingPolicy.findMany({ where: { copies: { gt: 1 } }, select: { userId: true, copies: true } })
    for (const policy of policies) {
      const { userId } = policy
      const copies = Math.min(policy.copies, await prisma.connectedAccount.count({ where: { userId, status: 'connected' } }))
      if (copies <= 1) continue
      // Files with a part that has too few healthy copies. Google Docs-type files have no stored bytes to copy.
      const files = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT f.id FROM files f
        WHERE f.user_id = ${userId} AND f.status = 'active' AND f.mime_type NOT LIKE 'application/vnd.google-apps.%'
          AND EXISTS (SELECT 1 FROM file_blobs b JOIN connected_accounts a ON a.id = b.connected_account_id
                      WHERE b.file_id = f.id GROUP BY b.part_index
                      HAVING SUM(b.status = 'active' AND a.status = 'connected') < ${copies})
        ORDER BY f.created_at`
      for (const { id } of files) {
        if ((retryAt.get(id) ?? 0) > Date.now()) continue
        try {
          await replicateFile(id)
          retryAt.delete(id)
        } catch (error) {
          retryAt.set(id, Date.now() + RETRY_AFTER_MS)
          log('copy failed, will retry later', { fileId: id, message: error instanceof Error ? error.message : 'Unknown error' })
        }
      }
    }
  } catch (error) {
    log('tick failed', { message: error instanceof Error ? error.message : 'Unknown error' })
  } finally {
    running = false
  }
}

async function replicateFile(fileId: string) {
  // Read fresh: the file or its owner's setting may have changed since the tick listed it.
  const file = await prisma.file.findUnique({ where: { id: fileId }, include: { blobs: { include: { connectedAccount: true } }, user: { select: { uploadRoutingPolicy: { select: { copies: true } } } } } })
  if (!file || file.status !== 'active') return
  // More copies than connected accounts can't be made, so don't keep failing on them.
  const copies = Math.min(file.user.uploadRoutingPolicy?.copies ?? 1, await prisma.connectedAccount.count({ where: { userId: file.userId, status: 'connected' } }))
  // Each part of a split file is copied on its own; a whole file is one part.
  const partIndexes = [...new Set(file.blobs.map((blob) => blob.partIndex))].sort((a, b) => a - b)
  for (const partIndex of partIndexes) {
    const blobs = file.blobs.filter((blob) => blob.partIndex === partIndex)
    const healthy = blobs
      .filter((blob) => blob.status === 'active' && blob.connectedAccount.status === 'connected')
      .sort((a, b) => Number(b.providerFileId === file.providerFileId) - Number(a.providerFileId === file.providerFileId))
    const source = healthy[0]
    if (!source) throw new Error(`No readable copy of part ${partIndex + 1} on a connected account.`)
    const part: Part = {
      partIndex,
      byteOffset: source.byteOffset,
      sizeBytes: source.sizeBytes,
      name: partIndexes.length === 1 ? file.name : `${file.name}.9dpart-${partIndex + 1}-of-${partIndexes.length}`,
    }

    // A 'missing' copy's account may take a new copy; the row is reused.
    const usedAccountIds = blobs.filter((blob) => blob.status !== 'missing').map((blob) => blob.connectedAccountId)
    for (let made = healthy.length; made < copies; made += 1) {
      const target = await selectAccount(file.userId, part.sizeBytes, undefined, undefined, usedAccountIds)
      if (!target) throw new Error('No other connected account has room for another copy.')
      usedAccountIds.push(target.id)
      await copyTo(file, part, source, target, blobs.find((blob) => blob.connectedAccountId === target.id))
    }
  }
}

async function copyTo(file: File, part: Part, source: BlobWithAccount, target: ConnectedAccount, oldBlob: BlobWithAccount | undefined) {
  const mimeType = part.name === file.name ? file.mimeType : 'application/octet-stream'
  if (oldBlob) await deleteStoredCopy(blobAsFile(file, oldBlob)).catch(() => undefined)

  let providerFileId: string
  let upload: (body: Readable) => Promise<string | null>
  if (target.provider === 's3') {
    const config = await getS3ConfigForAccount(target.id, file.userId)
    // Own key per copy, so two S3 accounts on the same bucket never share an object.
    providerFileId = buildS3ObjectKey(config, file.userId, randomUUID(), part.name)
    upload = async (body) => {
      await uploadS3Object(config, providerFileId, body, mimeType)
      return null
    }
  } else {
    // Created empty first so the Drive ID is recorded before any bytes move: sync then never mistakes it for a new file.
    const drive = google.drive({ version: 'v3', auth: await getAuthedGoogleClient(target) })
    const created = await drive.files.create({ requestBody: { name: part.name, parents: [await ensureGoogleAppFolder(target)] }, fields: 'id' })
    if (!created.data.id) throw new Error('Google Drive did not return a file ID.')
    providerFileId = created.data.id
    upload = async (body) => (await drive.files.update({ fileId: providerFileId, media: { mimeType, body }, fields: 'md5Checksum' })).data.md5Checksum ?? null
  }

  const key = { fileId_partIndex_connectedAccountId: { fileId: file.id, partIndex: part.partIndex, connectedAccountId: target.id } }
  const stored = { ...file, provider: target.provider, providerFileId, connectedAccountId: target.id, connectedAccount: target }
  try {
    await prisma.fileBlob.upsert({
      where: key,
      create: { fileId: file.id, partIndex: part.partIndex, byteOffset: part.byteOffset, sizeBytes: part.sizeBytes, connectedAccountId: target.id, provider: target.provider, providerFileId, status: 'pending' },
      update: { provider: target.provider, providerFileId, byteOffset: part.byteOffset, sizeBytes: part.sizeBytes, md5: null, status: 'pending' },
    })

    const hash = createHash('md5')
    let bytes = 0n
    const counted = pipeline(await readStoredCopy(blobAsFile(file, source)), new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        bytes += BigInt(chunk.length)
        callback(null, chunk)
      },
    }), () => undefined)
    const remoteMd5 = await upload(counted)
    const md5 = hash.digest('hex')
    if (bytes !== part.sizeBytes || (remoteMd5 !== null && remoteMd5 !== md5)) throw new Error('Copy does not match the original.')

    // Throws if the file was deleted meanwhile, which removes the copy below.
    await prisma.fileBlob.update({ where: key, data: { status: 'active', md5 } })
  } catch (error) {
    await deleteStoredCopy(stored).catch(() => undefined)
    await prisma.fileBlob.delete({ where: key }).catch(() => undefined)
    throw error
  }

  // Count the copy now; selectAccount's next quota sync replaces this estimate with the provider's figures.
  await prisma.storageAccount.updateMany({ where: { connectedAccountId: target.id }, data: { usedBytes: { increment: part.sizeBytes }, availableBytes: { decrement: part.sizeBytes } } })
  log('copy made', { fileId: file.id, partIndex: part.partIndex, accountId: target.id })
}
