type Capacity = { id: string; availableBytes: bigint }

// Plan against a private snapshot. Keep the result indexed by input position so
// callers can stream in the original order, even for files with identical names.
export function planWholeFiles(accounts: Capacity[], sizes: bigint[]): string[] | null {
  const files = sizes.map((size, index) => ({ size, index }))

  function place(tightest = false) {
    const free = accounts.map(account => ({ ...account }))
    const targets: string[] = []
    for (const { size, index } of files) {
      let choice: Capacity | undefined
      for (const account of free) {
        if (account.availableBytes < size) continue
        if (!choice || (tightest
          ? account.availableBytes < choice.availableBytes
          : account.availableBytes > choice.availableBytes)) choice = account
      }
      if (!choice) return null
      choice.availableBytes -= size
      targets[index] = choice.id
    }
    return targets
  }

  // Preserve most-available routing whenever it already fits. Try decreasing
  // sizes before giving up, without an unbounded search on the request thread.
  const original = place()
  if (original) return original
  files.sort((a, b) => Number(b.size - a.size))
  return place() ?? place(true)
}

// A read-only estimate for one destination. Prefer one file, then the smallest
// pair that frees the shortfall. Never suggest moving more than the receiver fits.
export function suggestRelocation<T extends { sizeBytes: bigint }>(candidates: T[], shortfall: bigint, room: bigint): T[] {
  if (shortfall <= 0n || shortfall > room) return []
  const files = candidates.filter(f => f.sizeBytes > 0n && f.sizeBytes <= room)
    .sort((a, b) => Number(a.sizeBytes - b.sizeBytes))
  const single = files.find(f => f.sizeBytes >= shortfall)
  if (single) return [single]

  let best: T[] = []
  let low = 0
  let high = files.length - 1
  while (low < high) {
    const sum = files[low].sizeBytes + files[high].sizeBytes
    if (sum < shortfall) {
      low++
    } else {
      if (sum <= room) {
        best = [files[low], files[high]]
        room = sum
        if (sum === shortfall) break
      }
      high--
    }
  }
  return best
}
