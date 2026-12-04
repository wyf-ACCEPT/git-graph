import { repositoryActivity } from './repository-activity'
import { existsSync, readFileSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { RepositorySummary, WorkspaceSummary } from '../../shared/git.schema'

// Which repositories this server serves — the membership every request's
// repository identifier is re-validated against before anything reaches git.
// Filesystem configuration determines membership. Git activity only orders the
// root listing; it never widens the served set. The git service composes one of
// the two sets below.
//
//   - The served root (`GIT_GRAPH_ROOT`, the default): the root itself when it
//     is a repository plus its immediate child repositories. The identifier is the path
//     relative to the root (`''` for the root itself).
//   - A repositories file (`GIT_GRAPH_REPOSITORIES_FILE`): exactly the absolute
//     paths the file names, one per line, wherever they live. This is how a
//     supervising host (nightshift-ui) has the server serve the repositories it
//     knows by absolute path, including ones outside any common root. The
//     identifier is the absolute path as the file names it (normalised).
//
// Either way a request can only name a member; it never widens the set. The file
// is re-read on every lookup, so a host can grow or shrink the set without a
// restart — and whoever can write that file decides what the server serves, just
// as whoever sets the environment does. A file that goes missing or malformed at
// runtime serves nothing (the lookup fails) rather than a guessed subset.

/** A listed repository: its public summary plus where it is on disk. */
export type ServedRepository = RepositorySummary & {
  absolutePath: string
  /** Canonical realpath when already resolved during workspace discovery. */
  realPath?: string
}

export type ServedRepositoryListing = {
  /** The scanned root, or null when the set is an explicit list or multi-workspace set. */
  rootPath: string | null
  /** Present when serving multiple named workspaces (e.g. Herdr spaces). */
  workspaces?: WorkspaceSummary[]
  repositories: ServedRepository[]
}

export type RepositorySet = {
  /** One line for the startup banner and `/api/status`: what is being served. */
  description: string
  list(options?: { sortByActivity?: boolean; forceRefresh?: boolean }): Promise<ServedRepositoryListing>
  /** Fast O(1) lookup with cache-miss / deleted-path revalidation when backed by an in-memory cache. */
  resolveById?(repositoryIdentifier: string): Promise<ServedRepository | undefined>
  /** Force an immediate re-scan when backed by an in-memory cache. */
  refresh?(): Promise<ServedRepositoryListing>
  /** Stop background refresh timers (used in tests and clean shutdown). */
  dispose?(): void
}

// A `.git` entry marks a repository — a directory for normal clones, a file
// for worktrees and submodules. Both render fine, so both count.
export const isGitRepository = (directoryPath: string) => existsSync(join(directoryPath, '.git'))

const byNameThenIdentifier = (first: ServedRepository, second: ServedRepository) =>
  first.name.localeCompare(second.name) || first.relativePath.localeCompare(second.relativePath)

/** The served root: the root itself (if it is a repository) plus its immediate child repositories. */
export function createServedRootRepositorySet(rootAbsolutePath: string): RepositorySet {
  const servedRoot = resolve(rootAbsolutePath)
  if (!existsSync(servedRoot)) {
    throw new Error(`git-graph root does not exist: ${servedRoot}`)
  }
  const discover = async (sortByActivity = true): Promise<ServedRepositoryListing> => {
    const repositories: ServedRepository[] = []
    const linksFile = join(servedRoot, '.codex', 'git-graph-links.json')
    const configuredLinks: unknown = existsSync(linksFile) ? JSON.parse(readFileSync(linksFile, 'utf8')) : []
    if (!Array.isArray(configuredLinks) || !configuredLinks.every((name) => typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name))) {
      throw new Error(`Invalid repository links file: ${linksFile}. Expected an array of immediate child names.`)
    }
    const allowedLinks = new Set<string>(configuredLinks)
    const linkedTargets = new Set([await realpath(servedRoot)])
    // Do not follow directory symlinks or descend into Git metadata, secrets,
    // dependency trees and generated caches. Worktrees use a `.git` file.
    const skipped = new Set([
      '.git', '.env', '.codex', '.claude', '.cache', '.runtime', '.Trash',
      'node_modules', '.venv', 'venv', '__pycache__', 'target',
      '.pnpm-store', '.yarn', '.npm', '.gradle', '.build', '.swiftpm',
      '.next', '.nuxt', '.svelte-kit', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
    ])
    const pending = [servedRoot]
    const visit = async (absolutePath: string): Promise<void> => {
      let entries
      try { entries = await readdir(absolutePath, { withFileTypes: true }) } catch (error) {
        // An inaccessible nested directory is outside discovery; failure to
        // read the explicitly selected root still fails visibly.
        if (absolutePath === servedRoot || !['EACCES', 'EPERM', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        return
      }
      if (entries.some((entry) => entry.name === '.git' && (entry.isDirectory() || entry.isFile()))) {
        repositories.push({ name: basename(absolutePath), relativePath: relative(servedRoot, absolutePath), absolutePath })
      }
      // Named virtualenvs need not be called .venv; never traverse packages.
      if (entries.some((entry) => entry.name === 'pyvenv.cfg' && entry.isFile())) return
      for (const entry of entries) {
        if (absolutePath !== servedRoot || skipped.has(entry.name)) continue
        const childPath = join(absolutePath, entry.name)
        if (entry.isDirectory()) pending.push(childPath)
        if (entry.isSymbolicLink() && allowedLinks.has(entry.name)) {
          const target = await realpath(childPath).catch(() => null)
          if (target !== null && !linkedTargets.has(target) && isGitRepository(target)) {
            linkedTargets.add(target)
            repositories.push({ name: entry.name, relativePath: entry.name, absolutePath: target })
          }
        }
      }
    }
    while (pending.length) await Promise.all(pending.splice(0, 16).map(visit))
    if (!sortByActivity) return { rootPath: servedRoot, repositories }
    const activity = new Map<string, number>()
    for (let offset = 0; offset < repositories.length; offset += 8) {
      await Promise.all(repositories.slice(offset, offset + 8).map(async (repo) => {
        activity.set(repo.relativePath, await repositoryActivity(repo.absolutePath))
      }))
    }
    repositories.sort((first, second) => activity.get(second.relativePath)! - activity.get(first.relativePath)! || byNameThenIdentifier(first, second))
    return { rootPath: servedRoot, repositories }
  }
  // Simultaneous graph/status requests share traversal, but the next lookup
  // scans again: removing a repository never leaves a persistent allowlist.
  let inFlight: Promise<ServedRepositoryListing> | null = null
  return {
    description: servedRoot,
    list(options) {
      if (options?.sortByActivity === false) return discover(false)
      inFlight ??= discover().finally(() => { inFlight = null })
      return inFlight
    },
  }
}

export type RepositoriesFileParse = { ok: true; paths: string[] } | { ok: false; reason: string }

/**
 * Parse a repositories file: one absolute path per line; blank lines and lines
 * starting with `#` are ignored. Every path must be absolute — a relative one
 * would resolve against whatever the server's working directory happens to be —
 * and a single bad line refuses the whole file rather than serving the rest.
 * Paths are normalised (`resolve`: no trailing slash, no `.`/`..` segments) and
 * de-duplicated; the normalised form is the identifier requests must send.
 */
export function parseRepositoriesFile(text: string): RepositoriesFileParse {
  const paths: string[] = []
  const lines = text.split('\n')
  for (const [lineIndex, rawLine] of lines.entries()) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    if (!isAbsolute(line)) {
      return { ok: false, reason: `line ${lineIndex + 1} is not an absolute path: ${JSON.stringify(line)}` }
    }
    const normalisedPath = resolve(line)
    if (!paths.includes(normalisedPath)) paths.push(normalisedPath)
  }
  return { ok: true, paths }
}

function readRepositoriesFile(filePath: string): string[] {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new Error(`git-graph repositories file cannot be read: ${filePath} (${(error as Error).message})`)
  }
  const parsed = parseRepositoriesFile(text)
  if (!parsed.ok) throw new Error(`git-graph repositories file ${filePath}: ${parsed.reason}`)
  return parsed.paths
}

/**
 * Exactly the repositories a file names. Read once here so a missing or malformed
 * file crashes the boot, then re-read on every listing. A named path that is not
 * (or no longer) a git repository is left out of the listing, the way the root
 * scan leaves out a directory that is not one — a host can name its projects
 * without first checking which of them are repositories.
 */
export function createListedRepositorySet(repositoriesFilePath: string): RepositorySet {
  const filePath = resolve(repositoriesFilePath)
  readRepositoriesFile(filePath)
  return {
    description: `the repositories listed in ${filePath}`,
    async list() {
      const repositories = readRepositoriesFile(filePath)
        .filter(isGitRepository)
        .map((absolutePath) => ({ name: basename(absolutePath) || absolutePath, relativePath: absolutePath, absolutePath }))
      repositories.sort(byNameThenIdentifier)
      return { rootPath: null, repositories }
    },
  }
}
