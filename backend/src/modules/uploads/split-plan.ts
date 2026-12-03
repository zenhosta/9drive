// Matches the frontend's CHUNK_SIZE (context/UploadContext.tsx): parts are whole numbers of chunks,
// so no chunk ever spans two parts. Also a multiple of the 256 KiB Drive needs for resumable chunks.
export const PART_ALIGN = 5n * 1024n * 1024n
// Left free on each Drive so a part never fills an account to the last byte.
export const PART_HEADROOM = 64n * 1024n * 1024n

export type PlannedPart = { accountId: string; byteOffset: bigint; sizeBytes: bigint }

// Spreads a file over the accounts with the most room first. Null when they can't hold it between them.
export function planParts(accounts: Array<{ accountId: string; availableBytes: bigint | null }>, sizeBytes: bigint): PlannedPart[] | null {
  const room = accounts
    .map(({ accountId, availableBytes }) => ({ accountId, bytes: ((availableBytes ?? 0n) - PART_HEADROOM) / PART_ALIGN * PART_ALIGN }))
    .filter(({ bytes }) => bytes > 0n)
    .sort((a, b) => (b.bytes > a.bytes ? 1 : b.bytes < a.bytes ? -1 : 0))
  const plan: PlannedPart[] = []
  let byteOffset = 0n
  for (const { accountId, bytes } of room) {
    if (byteOffset >= sizeBytes) break
    const take = sizeBytes - byteOffset < bytes ? sizeBytes - byteOffset : bytes
    plan.push({ accountId, byteOffset, sizeBytes: take })
    byteOffset += take
  }
  return byteOffset >= sizeBytes ? plan : null
}

// The part holding bytes start..end (inclusive), -1 if none, 'crosses' if the chunk runs past its part's end.
export function partForChunk(parts: Array<{ byteOffset: bigint; sizeBytes: bigint }>, start: bigint, end: bigint): number | 'crosses' {
  const index = parts.findIndex((part) => start >= part.byteOffset && start < part.byteOffset + part.sizeBytes)
  if (index === -1) return -1
  return end < parts[index].byteOffset + parts[index].sizeBytes ? index : 'crosses'
}
