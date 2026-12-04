import type { RepositoryList } from '../../shared/git.schema'

/** Keep a tab bound to its launch directory across API calls and new tabs. */
export function workspaceHref(path: string, search = typeof location === 'undefined' ? '' : location.search): string {
  const params = new URLSearchParams(search)
  const root = params.get('root')
  const workspace = params.get('workspace')
  if (root === null && workspace === null) return path
  const url = new URL(path, 'http://localhost')
  if (root !== null) url.searchParams.set('root', root)
  if (workspace !== null) url.searchParams.set('workspace', workspace)
  return `${url.pathname}${url.search}${url.hash}`
}

/** Prefer a valid URL selection, then the most recently changed repository. */
export function initialRepository(repositories: ReadonlyArray<{ relativePath: string }>, requested: string | null): string | null {
  if (requested !== null && repositories.some((repo) => repo.relativePath === requested)) return requested
  return repositories[0]?.relativePath ?? null
}

/**
 * Extract an optimistic selection synchronously from `location.search` at `t = 0ms`
 * so commit history, branches, and working-tree requests fire in parallel with
 * `/api/git/repos` instead of waiting serially for repository discovery.
 */
export function optimisticInitialSelection(
  search = typeof location === 'undefined' ? '' : location.search,
): { workspace: string; repository: string | null } {
  const params = new URLSearchParams(search)
  return {
    workspace: params.get('workspace') ?? '',
    repository: params.get('repo'),
  }
}

/**
 * Resolve initial workspace filter and selected repository in multi-workspace mode,
 * gracefully migrating legacy `?root=/abs/path&repo=name` bookmarks as well.
 */
export function initialMultiWorkspaceSelection(
  list: RepositoryList,
  search: string,
): { workspace: string; repository: string | null } {
  const params = new URLSearchParams(search)
  const requestedWs = params.get('workspace') ?? ''
  const requestedRepo = params.get('repo')
  const legacyRoot = params.get('root')
  const workspaces = list.workspaces ?? []
  const validWsNames = new Set(workspaces.map((w) => w.name))
  const normalizedWs = validWsNames.has(requestedWs) ? requestedWs : ''

  // 1. Exact repository identifier match (e.g. `Sessions/6y-AltHistoryVideos`).
  if (requestedRepo !== null) {
    const exact = list.repositories.find((r) => r.relativePath === requestedRepo)
    if (exact) {
      const ws = normalizedWs && exact.workspace === normalizedWs ? normalizedWs : normalizedWs || ''
      return { workspace: ws, repository: exact.relativePath }
    }
  }

  // 2. Legacy `?root=/Users/...` URL migration to multi-workspace identifier.
  if (legacyRoot) {
    const sortedWs = [...workspaces].sort((a, b) => b.path.length - a.path.length)
    const matchedWs = sortedWs.find((w) => legacyRoot === w.path || legacyRoot.startsWith(`${w.path}/`))
    if (matchedWs) {
      const candidates = list.repositories.filter((r) => r.workspace === matchedWs.name)
      if (requestedRepo) {
        const byName = candidates.find(
          (r) => r.name === requestedRepo || r.relativePath === `${matchedWs.name}/${requestedRepo}`,
        )
        if (byName) return { workspace: matchedWs.name, repository: byName.relativePath }
      }
      // If legacyRoot pointed directly to a child repo directory (e.g. `.../Sessions/6y-AltHistoryVideos`).
      if (legacyRoot.startsWith(`${matchedWs.path}/`)) {
        const subRel = legacyRoot.slice(matchedWs.path.length + 1)
        const bySubPath = candidates.find(
          (r) => r.name === subRel || subRel.startsWith(`${r.name}/`),
        )
        if (bySubPath) return { workspace: matchedWs.name, repository: bySubPath.relativePath }
      }
      return { workspace: matchedWs.name, repository: candidates[0]?.relativePath ?? list.repositories[0]?.relativePath ?? null }
    }
  }

  // 3. Bare repo name fallback (`?repo=6y-AltHistoryVideos`).
  if (requestedRepo) {
    const scopedPool = normalizedWs
      ? list.repositories.filter((r) => r.workspace === normalizedWs)
      : list.repositories
    const byShortName = scopedPool.find((r) => r.name === requestedRepo || r.name.endsWith(`/${requestedRepo}`))
    if (byShortName) {
      return { workspace: normalizedWs, repository: byShortName.relativePath }
    }
  }

  // 4. Scoped workspace or global most-recent repository.
  const pool = normalizedWs
    ? list.repositories.filter((r) => r.workspace === normalizedWs)
    : list.repositories
  return {
    workspace: normalizedWs,
    repository: pool[0]?.relativePath ?? list.repositories[0]?.relativePath ?? null,
  }
}
