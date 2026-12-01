import { AUTO_PULL_INTERVAL_MS } from '../../shared/pull'
import type { RepositoryList } from '../../shared/git.schema'

const ACTIVE_VIEW_TTL_MS = 12 * 60 * 60 * 1000 // Keep syncing viewed repos for 12h
const INITIAL_TOP_REPOS = 8
const SWEEP_INTERVAL_MS = Math.min(AUTO_PULL_INTERVAL_MS, 180_000) // Check every 3m; pullService enforces per-repo 5m cooldown

export function createBackgroundSync({
  listRepositories,
  fetchAll,
  now = Date.now,
}: {
  listRepositories: () => Promise<RepositoryList>
  fetchAll: (identifier: string, options?: { manual?: boolean }) => Promise<unknown>
  now?: () => number
}) {
  const touchedAt = new Map<string, number>()
  let running = false
  let timer: ReturnType<typeof setInterval> | null = null
  let initialTimer: ReturnType<typeof setTimeout> | null = null

  function touch(identifier: string) {
    if (!identifier && identifier !== '') return
    touchedAt.set(identifier, now())
  }

  async function sweep() {
    if (running) return
    running = true
    try {
      const cutoff = now() - ACTIVE_VIEW_TTL_MS
      for (const [repoId, ts] of touchedAt) {
        if (ts < cutoff) touchedAt.delete(repoId)
      }
      const listing = await listRepositories()
      const validIds = new Set(listing.repositories.map((r) => r.relativePath))
      const candidates = new Set<string>()
      for (const repoId of touchedAt.keys()) {
        if (validIds.has(repoId)) candidates.add(repoId)
      }
      for (const repo of listing.repositories.slice(0, INITIAL_TOP_REPOS)) {
        candidates.add(repo.relativePath)
      }
      const queue = [...candidates]
      for (let i = 0; i < queue.length; i += 2) {
        await Promise.all(
          queue.slice(i, i + 2).map(async (repoId) => {
            try {
              await fetchAll(repoId, { manual: false })
            } catch {
              // Individual offline/private remote errors never abort the daemon sweep.
            }
          }),
        )
      }
    } catch {
      // Listing errors never crash the background timer.
    } finally {
      running = false
    }
  }

  function start() {
    if (timer !== null) return
    initialTimer = setTimeout(() => { void sweep() }, 5_000)
    initialTimer.unref?.()
    timer = setInterval(() => { void sweep() }, SWEEP_INTERVAL_MS)
    timer.unref?.()
  }

  function stop() {
    if (initialTimer !== null) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  return { touch, sweep, start, stop }
}
