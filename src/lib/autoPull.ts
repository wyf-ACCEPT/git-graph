import { useCallback, useEffect, useRef, useState } from 'react'
import { AUTO_PULL_INTERVAL_MS, type PullResult } from '../../shared/pull'
import { fetchAllRemotes } from './api'
import { announceRepositoryChange } from './repositoryChanges'

const storageKey = (key: string) => `git-graph:auto-pull:${key}`
function readEnabled(key: string): boolean {
  try { return window.localStorage.getItem(storageKey(key)) !== 'off' } catch { return true }
}

/** Fetch all remotes of the current graph; catches up immediately on tab wakeup if overdue. */
export function useAutoPull({ repository, repositoryKey, paused, onRefresh, request = fetchAllRemotes, now = Date.now }: {
  repository: string | null
  repositoryKey: string | null
  paused: boolean
  onRefresh: () => void
  request?: typeof fetchAllRemotes
  now?: () => number
}) {
  const [preferences, setPreferences] = useState<Record<string, boolean>>({})
  const [runningKeys, setRunningKeys] = useState<Set<string>>(() => new Set())
  const [outcome, setOutcome] = useState<{ key: string; result: PullResult } | null>(null)
  const inFlight = useRef(new Set<string>())
  const lastRunAt = useRef(new Map<string, number>())
  const current = useRef({ repositoryKey, paused, onRefresh })
  current.current = { repositoryKey, paused, onRefresh }
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const enabled = repositoryKey !== null && (preferences[repositoryKey] ?? readEnabled(repositoryKey))

  const setEnabled = useCallback((value: boolean) => {
    if (repositoryKey === null) return
    setPreferences((existing) => ({ ...existing, [repositoryKey]: value }))
    try { window.localStorage.setItem(storageKey(repositoryKey), value ? 'on' : 'off') } catch { /* Keep the in-memory preference. */ }
  }, [repositoryKey])

  useEffect(() => {
    if (repositoryKey === null) return
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey(repositoryKey)) {
        setPreferences((existing) => ({ ...existing, [repositoryKey]: readEnabled(repositoryKey) }))
      }
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [repositoryKey])

  async function run(manual = false) {
    if (repository === null || repositoryKey === null || current.current.paused || inFlight.current.has(repositoryKey) || (!manual && !enabled)) return
    const key = repositoryKey
    const repo = repository
    lastRunAt.current.set(key, now())
    inFlight.current.add(key)
    setRunningKeys((keys) => new Set(keys).add(key))
    let result: PullResult
    try {
      result = await request(repo, manual)
    } catch (error) {
      result = { state: 'error', code: 'request-failed', message: `Remote sync failed: ${error instanceof Error ? error.message : 'the service is unavailable'}`,
        fetched: false, branch: null, checkedAt: new Date().toISOString() }
    }
    try { if (result.fetched) announceRepositoryChange(repo) } catch { /* The active tab can still refresh without BroadcastChannel. */ }
    inFlight.current.delete(key)
    if (!mounted.current) return
    setRunningKeys((keys) => { const next = new Set(keys); next.delete(key); return next })
    if (current.current.repositoryKey === key) {
      setOutcome({ key, result })
      current.current.onRefresh()
    }
  }

  const runRef = useRef(run)
  runRef.current = run
  useEffect(() => {
    if (!enabled || repositoryKey === null) return
    const key = repositoryKey
    if (!lastRunAt.current.has(key)) lastRunAt.current.set(key, now())
    const checkOverdue = () => {
      if (current.current.repositoryKey !== key) return
      const previous = lastRunAt.current.get(key) ?? 0
      if (now() - previous >= AUTO_PULL_INTERVAL_MS) {
        void runRef.current()
      }
    }
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        checkOverdue()
      }
    }
    const timer = setInterval(() => {
      if (current.current.repositoryKey === key) void runRef.current()
    }, AUTO_PULL_INTERVAL_MS)
    window.addEventListener('focus', checkOverdue)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', checkOverdue)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [repositoryKey, enabled, now])

  return { enabled, setEnabled, isRunning: repositoryKey !== null && runningKeys.has(repositoryKey),
    result: outcome?.key === repositoryKey ? outcome.result : null, pullNow: () => run(true) }
}
