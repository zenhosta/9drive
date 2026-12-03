// Self-check for split upload planning: npx tsx src/scripts/check-split-plan.ts
import assert from 'node:assert/strict'
import { PART_ALIGN, PART_HEADROOM, partForChunk, planParts } from '../modules/uploads/split-plan.js'

const MiB = 1024n * 1024n
const GiB = 1024n * MiB

// 20 GiB over three empty 15 GiB Drives: two parts, biggest room first, aligned, contiguous.
const plan = planParts([
  { accountId: 'a', availableBytes: 15n * GiB },
  { accountId: 'b', availableBytes: 15n * GiB + 7n * MiB },
  { accountId: 'c', availableBytes: 15n * GiB },
], 20n * GiB)
assert.ok(plan)
assert.equal(plan.length, 2)
assert.equal(plan[0].accountId, 'b')
assert.equal(plan[0].byteOffset, 0n)
assert.equal(plan[0].sizeBytes % PART_ALIGN, 0n)
assert.ok(plan[0].sizeBytes <= 15n * GiB + 7n * MiB - PART_HEADROOM)
assert.equal(plan[1].byteOffset, plan[0].sizeBytes)
assert.equal(plan[0].sizeBytes + plan[1].sizeBytes, 20n * GiB)

// Not enough room between them, unknown or tiny free space, and an exact fit.
assert.equal(planParts([{ accountId: 'a', availableBytes: 1n * GiB }], 2n * GiB), null)
assert.equal(planParts([{ accountId: 'a', availableBytes: null }, { accountId: 'b', availableBytes: 10n * MiB }], 1n), null)
assert.deepEqual(planParts([{ accountId: 'a', availableBytes: PART_HEADROOM + 2n * PART_ALIGN }], 2n * PART_ALIGN), [{ accountId: 'a', byteOffset: 0n, sizeBytes: 2n * PART_ALIGN }])

// Chunks of PART_ALIGN, as the frontend sends them, always land inside one part.
const parts = plan.map(({ byteOffset, sizeBytes }) => ({ byteOffset, sizeBytes }))
const total = 20n * GiB
for (let start = 0n; start < total; start += PART_ALIGN) {
  const end = (start + PART_ALIGN < total ? start + PART_ALIGN : total) - 1n
  assert.notEqual(partForChunk(parts, start, end), 'crosses')
}
assert.equal(partForChunk(parts, parts[1].byteOffset, parts[1].byteOffset + 10n), 1)
assert.equal(partForChunk(parts, parts[1].byteOffset - 10n, parts[1].byteOffset + 10n), 'crosses')
assert.equal(partForChunk(parts, total, total + 10n), -1)

console.log('split plan checks passed')
