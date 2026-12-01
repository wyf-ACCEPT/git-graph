import { existsSync, readFileSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { WorkspaceSummary } from '../../shared/git.schema'
import { repositoryActivity } from './repository-activity'
import { isGitRepository, type RepositorySet, type ServedRepository, type ServedRepositoryListing } from './repository-set'

const SKIPPED_DIRECTORIES = new Set([
  '.git', '.env', '.codex', '.claude', '.cache', '.runtime', '.Trash',
  'Archive', 'node_modules', '.venv', 'venv', '__pycache__', 'target',
  'dist', 'out', 'build', '.pnpm-store', '.yarn', '.npm', '.gradle',
  '.build', '.swiftpm', '.next', '.nuxt', '.svelte-kit',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
])

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

/**
 * Parse `GIT_GRAPH_WORKSPACES` entries (`Name=/abs/path` or `/abs/path`,
 * separated by commas, semicolons, or newlines). Non-existent directories are
 * skipped gracefully so moving an optional project folder never crashes the daemon.
 */
export function parseWorkspacesSpec(spec: string): WorkspaceSummary[] {
  const entries: WorkspaceSummary[] = []
  const seenNames = new Set<string>()
  for (const rawPart of spec.split(/[,;\n]+/)) {
    const part = rawPart.trim()
    if (!part || part.startsWith('#')) continue
    const eqIndex = part.indexOf('=')
    let name: string
    let rawPath: string
    if (eqIndex > 0) {
      name = part.slice(0, eqIndex).trim()
      rawPath = expandHomePath(part.slice(eqIndex + 1))
    } else {
      rawPath = expandHomePath(part)
      name = basename(rawPath) || rawPath
    }
    if (!name || !rawPath || !isAbsolute(rawPath)) continue
    const normalizedPath = resolve(rawPath)
    if (!existsSync(normalizedPath)) continue
    let uniqueName = name
    let suffix = 2
    while (seenNames.has(uniqueName)) {
      uniqueName = `${name}-${suffix++}`
    }
    seenNames.add(uniqueName)
    entries.push({ name: uniqueName, path: normalizedPath })
  }
  return entries
}

function collectTerminalIds(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (record.content && typeof record.content === 'object') {
    const term = (record.content as Record<string, unknown>).terminal
    if (typeof term === 'string' && term) out.push(term)
  }
  if (Array.isArray(record.children)) {
    for (const child of record.children) collectTerminalIds(child, out)
  }
}

/**
 * Discover live Herdr spaces from `~/.local/state/herdr-core/default/{docs,terminals}.json`.
 * Mirrors Herdr's `my-spaces` `place()` logic: a space's live folder is its first
 * terminal's live `cwd`, falling back to `space.folder`. Non-fatal on missing/corrupt files.
 */
export function discoverHerdrSpaces(herdrStateDir: string): WorkspaceSummary[] {
  if (!herdrStateDir) return []
  const resolvedDir = resolve(expandHomePath(herdrStateDir))
  const docsPath = join(resolvedDir, 'docs.json')
  const terminalsPath = join(resolvedDir, 'terminals.json')
  if (!existsSync(docsPath)) return []
  try {
    const docsRaw = JSON.parse(readFileSync(docsPath, 'utf8')) as {
      'herdr-app'?: { value?: { spaces?: Array<{ name?: string; folder?: string; tabs?: Array<{ root?: unknown }> }> } }
    }
    const terminalsMap: Record<string, { cwd?: string; state?: string }> = existsSync(terminalsPath)
      ? ((JSON.parse(readFileSync(terminalsPath, 'utf8')) as { terminals?: Record<string, { cwd?: string; state?: string }> }).terminals ?? {})
      : {}
    const spaces = docsRaw?.['herdr-app']?.value?.spaces
    if (!Array.isArray(spaces)) return []

    const discovered: WorkspaceSummary[] = []
    for (const space of spaces) {
      const termIds: string[] = []
      for (const tab of space.tabs ?? []) {
        collectTerminalIds(tab?.root, termIds)
      }
      const liveCwd = termIds
        .map((id) => terminalsMap[id])
        .find((t) => t && typeof t.cwd === 'string' && t.cwd.length > 0)?.cwd
      const rawFolder = liveCwd || space.folder
      if (!rawFolder || typeof rawFolder !== 'string') continue
      const expanded = resolve(expandHomePath(rawFolder))
      if (!existsSync(expanded)) continue
      const label = (space.name ?? '').trim() || basename(expanded) || expanded
      discovered.push({ name: label, path: expanded })
    }
    return discovered
  } catch {
    return []
  }
}

function isSameOrInside(childPath: string, parentPath: string): boolean {
  return childPath === parentPath || childPath.startsWith(`${parentPath}/`)
}

function mergeWorkspaces(configured: WorkspaceSummary[], discovered: WorkspaceSummary[]): WorkspaceSummary[] {
  const merged = [...configured]
  const usedNames = new Set(configured.map((w) => w.name))
  for (const candidate of discovered) {
    // Skip if already covered by an identical or ancestor configured workspace root.
    if (merged.some((existing) => isSameOrInside(candidate.path, existing.path))) continue
    let uniqueName = candidate.name
    let suffix = 2
    while (usedNames.has(uniqueName)) {
      uniqueName = `${candidate.name}-${suffix++}`
    }
    usedNames.add(uniqueName)
    merged.push({ name: uniqueName, path: candidate.path })
  }
  return merged
}

async function scanWorkspaceRoot(
  workspace: WorkspaceSummary,
  maxDepth: number,
  claimedRealPaths: Set<string>,
): Promise<ServedRepository[]> {
  const found: ServedRepository[] = []
  const rootPath = workspace.path
  const linksFile = join(rootPath, '.codex', 'git-graph-links.json')
  let allowedLinks = new Set<string>()
  if (existsSync(linksFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(linksFile, 'utf8'))
      if (Array.isArray(parsed)) {
        allowedLinks = new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0 && !/[\\/]/.test(item)))
      }
    } catch {
      // Ignore malformed link hints in one workspace rather than breaking all workspaces.
    }
  }

  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }]
  while (queue.length > 0) {
    const batch = queue.splice(0, 16)
    await Promise.all(batch.map(async ({ dir, depth }) => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      if (entries.some((e) => e.name === 'pyvenv.cfg' && e.isFile())) return

      if (entries.some((e) => e.name === '.git' && (e.isDirectory() || e.isFile()))) {
        const real = await realpath(dir).catch(() => resolve(dir))
        if (!claimedRealPaths.has(real)) {
          claimedRealPaths.add(real)
          const rel = relative(rootPath, dir).split('\\').join('/')
          const displayName = rel || workspace.name
          const identifier = rel ? `${workspace.name}/${rel}` : workspace.name
          found.push({
            name: displayName,
            relativePath: identifier,
            workspace: workspace.name,
            absolutePath: dir,
          })
        }
      }

      if (depth >= maxDepth) return

      for (const entry of entries) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        const childPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          queue.push({ dir: childPath, depth: depth + 1 })
        } else if (depth === 0 && entry.isSymbolicLink() && allowedLinks.has(entry.name)) {
          const target = await realpath(childPath).catch(() => null)
          if (target !== null && !claimedRealPaths.has(target) && isGitRepository(target)) {
            claimedRealPaths.add(target)
            found.push({
              name: entry.name,
              relativePath: `${workspace.name}/${entry.name}`,
              workspace: workspace.name,
              absolutePath: target,
            })
          }
        }
      }
    }))
  }
  return found
}

export function createWorkspacesRepositorySet({
  workspacesSpec,
  herdrStateDir = '',
  maxDepth = 2,
}: {
  workspacesSpec: string
  herdrStateDir?: string
  maxDepth?: number
}): RepositorySet {
  const initialConfigured = parseWorkspacesSpec(workspacesSpec)

  async function discover(sortByActivity = true): Promise<ServedRepositoryListing> {
    const configured = parseWorkspacesSpec(workspacesSpec)
    const liveHerdr = discoverHerdrSpaces(herdrStateDir)
    const workspaces = mergeWorkspaces(configured, liveHerdr)

    // Scan deeper/more-specific workspace roots first (e.g. Trading inside OnChain)
    // so nested workspaces claim their own repositories before broader parent roots.
    const scanOrder = [...workspaces].sort((a, b) => b.path.length - a.path.length)
    const claimedRealPaths = new Set<string>()
    const perWorkspace = new Map<string, ServedRepository[]>()
    for (const ws of scanOrder) {
      const repos = await scanWorkspaceRoot(ws, maxDepth, claimedRealPaths)
      perWorkspace.set(ws.name, repos)
    }

    const repositories: ServedRepository[] = []
    for (const ws of workspaces) {
      repositories.push(...(perWorkspace.get(ws.name) ?? []))
    }

    if (!sortByActivity) {
      repositories.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      return { rootPath: null, workspaces, repositories }
    }

    const activity = new Map<string, number>()
    for (let offset = 0; offset < repositories.length; offset += 8) {
      await Promise.all(repositories.slice(offset, offset + 8).map(async (repo) => {
        activity.set(repo.relativePath, await repositoryActivity(repo.absolutePath))
      }))
    }
    repositories.sort(
      (a, b) =>
        (activity.get(b.relativePath) ?? 0) - (activity.get(a.relativePath) ?? 0) ||
        a.relativePath.localeCompare(b.relativePath),
    )
    return { rootPath: null, workspaces, repositories }
  }

  let inFlight: Promise<ServedRepositoryListing> | null = null
  const label = initialConfigured.map((w) => w.name).join(', ') || 'Herdr workspaces'

  return {
    description: `workspaces (${label})`,
    list(options) {
      if (options?.sortByActivity === false) return discover(false)
      inFlight ??= discover(true).finally(() => { inFlight = null })
      return inFlight
    },
  }
}
