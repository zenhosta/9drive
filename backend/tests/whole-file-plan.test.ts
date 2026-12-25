import assert from 'node:assert/strict'
import test from 'node:test'
import { planWholeFiles, suggestRelocation } from '../src/modules/uploads/whole-file-plan.js'

const MB = 1024n ** 2n
const accounts = (a: bigint, b: bigint) => [{ id: 'A', availableBytes: a }, { id: 'B', availableBytes: b }]

test('200 + 300 MB fit in 300 + 200 MB in either input order', () => {
  const drives = accounts(300n * MB, 200n * MB)
  assert.deepEqual(planWholeFiles(drives, [200n * MB, 300n * MB]), ['B', 'A'])
  assert.deepEqual(planWholeFiles(drives, [300n * MB, 200n * MB]), ['A', 'B'])
  assert.deepEqual(drives, accounts(300n * MB, 200n * MB))
})

test('preserves most-available routing if the original order already works', () => {
  assert.deepEqual(planWholeFiles(accounts(300n, 200n), [150n, 200n]), ['A', 'B'])
})

test('tries a tighter fit when the largest-first pass would strand the final file', () => {
  assert.deepEqual(planWholeFiles(accounts(8n, 6n), [6n, 5n, 3n]), ['B', 'A', 'A'])
})

test('never splits one 200 MB file across two 100 MB drives', () => {
  assert.equal(planWholeFiles(accounts(100n * MB, 100n * MB), [200n * MB]), null)
})

test('never returns partial targets or rounds away a one-byte shortfall', () => {
  const capacity = 2n ** 54n
  assert.equal(planWholeFiles(accounts(capacity, 20n), [capacity - 1n, 20n, 2n]), null)
})

test('suggests the 60 + 40 MB pair for a 100 MB shortfall without changing the index', () => {
  const files = [60n, 55n, 40n].map(size => ({ sizeBytes: size * MB }))
  assert.deepEqual(suggestRelocation(files, 100n * MB, 100n * MB), [files[2], files[0]])
  assert.deepEqual(files.map(file => file.sizeBytes / MB), [60n, 55n, 40n])
})

test('prefers a single eligible file to a pair', () => {
  const files = [60n, 40n, 102n, 101n].map(sizeBytes => ({ sizeBytes }))
  assert.deepEqual(suggestRelocation(files, 100n, 102n), [files[3]])
})

test('skips suggestions that exceed free space or would use the same file twice', () => {
  assert.deepEqual(suggestRelocation([{ sizeBytes: 50n }], 100n, 100n), [])
  assert.deepEqual(suggestRelocation([{ sizeBytes: 60n }, { sizeBytes: 45n }], 100n, 100n), [])
  assert.deepEqual(suggestRelocation([{ sizeBytes: 100n }], 100n, 99n), [])
})
