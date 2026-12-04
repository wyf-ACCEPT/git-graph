import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { COMMIT_LOG_ARGUMENTS, parseGitLog } from '../../shared/gitLog'
import {
  COMMIT_DETAIL_ARGUMENTS,
  parseCommitDetail,
  type ParsedCommitDetail,
} from '../../shared/commitDetail'
import {
  FILE_DIFF_ARGUMENTS,
  MAX_FILE_DIFF_BYTES,
  languageForPath,
  splitPatchIntoFileHunks,
} from '../../shared/fileDiff'
import {
  COMPARE_FILE_DIFF_ARGUMENTS,
  COMPARE_SUMMARY_ARGUMENTS,
  compareRevisionArguments,
} from '../../shared/compareDiff'
import {
  EMPTY_TREE_HASH,
  LIST_UNTRACKED_ARGUMENTS,
  NO_INDEX_DIFFERENCES_EXIT_CODE,
  UNTRACKED_FILE_DIFF_ARGUMENTS,
  WORKING_FILE_DIFF_ARGUMENTS,
  WORKING_SUMMARY_ARGUMENTS,
  isBinaryNoIndexPatch,
} from '../../shared/workingTree'
import { isGitRepository, type RepositorySet, type ServedRepository, type ServedRepositoryListing } from './repository-set'
import { checkoutArguments, type ResolvedCheckout } from '../../shared/checkout'
import { MAX_FILE_CHANGES, parseCommitFileChanges } from '../../shared/commitDetail'
import { FIELD_SEPARATOR } from '../../shared/gitLog'
import { createPullService } from './pull'
import { createBranchSyncService } from './branchSync'
import { createRepositoryActions } from './actions'
import type {
  BranchList,
  CheckoutResult,
  CheckoutTarget,
  CommitDetail,
  CommitFileChange,
  CommitLog,
  CompareSummary,
  FileDiff,
  RepositoryList,
  WorkingTree,
} from '../../shared/git.schema'

export type ReadCommitLogFailureReason = 'unknown-repository' | 'git-failed'

export type ReadCommitLogResult =
  | { ok: true; log: CommitLog }
  | { ok: false; reason: ReadCommitLogFailureReason; detail?: string }

export type ReadCommitDetailFailureReason =
  | 'unknown-repository'
  | 'unknown-commit'
  | 'invalid-hash'
  | 'git-failed'

export type ReadCommitDetailResult =
  | { ok: true; detail: CommitDetail }
  | { ok: false; reason: ReadCommitDetailFailureReason; detail?: string }

export type ReadFileDiffFailureReason = ReadCommitDetailFailureReason | 'unknown-file'

export type ReadFileDiffResult =
  | { ok: true; diff: FileDiff }
  | { ok: false; reason: ReadFileDiffFailureReason; detail?: string }

export type ReadBranchesFailureReason = 'unknown-repository' | 'git-failed'

export type ReadBranchesResult =
  | { ok: true; branches: BranchList }
  | { ok: false; reason: ReadBranchesFailureReason; detail?: string }

export type ReadCompareFailureReason = 'unknown-repository' | 'unknown-ref' | 'git-failed'

export type ReadCompareSummaryResult =
  | { ok: true; summary: CompareSummary }
  | { ok: false; reason: ReadCompareFailureReason; detail?: string }

export type ReadCompareFileDiffFailureReason = ReadCompareFailureReason | 'unknown-file'

export type ReadCompareFileDiffResult =
  | { ok: true; diff: FileDiff }
  | { ok: false; reason: ReadCompareFileDiffFailureReason; detail?: string }

export type ReadWorkingTreeFailureReason = 'unknown-repository' | 'git-failed'

export type ReadWorkingTreeResult =
  | { ok: true; working: WorkingTree }
  | { ok: false; reason: ReadWorkingTreeFailureReason; detail?: string }

export type ReadWorkingFileDiffFailureReason = ReadWorkingTreeFailureReason | 'unknown-file'

export type ReadWorkingFileDiffResult =
  | { ok: true; diff: FileDiff }
  | { ok: false; reason: ReadWorkingFileDiffFailureReason; detail?: string }

export type CheckoutFailureReason =
  | 'unknown-repository'
  | 'unknown-ref'
  | 'unknown-commit'
  | 'invalid-hash'
  | 'checkout-refused'
  | 'branch-exists'
  | 'repository-busy'
  | 'worktree-dirty'
  | 'git-failed'

export type CheckoutOutcome =
  | { ok: true; result: CheckoutResult }
  | { ok: false; reason: CheckoutFailureReason; detail?: string }

// Hashes reach `git show` as an argument, so they are re-checked here even
// though the route schema already validates them — the service is the boundary
// that owns what may be handed to the shell.
const COMMIT_HASH_PATTERN = /^[0-9a-fA-F]{4,40}$/

/** Local branches live here; stripped from a full `%(refname)` to get the branch name. */
const LOCAL_BRANCH_PREFIX = 'refs/heads/'

/** Tags live here; a tag checkout names the full refname so it has one reading. */
const TAG_PREFIX = 'refs/tags/'

/** git's line-per-entry stdout as trimmed, non-empty lines. */
const nonEmptyLines = (stdout: string) =>
  stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

export function createGitService({ repositories: repositorySet, now, networkTimeoutMs }: {
  repositories: RepositorySet; now?: () => number; networkTimeoutMs?: number
}) {
  const busyRepositories = new Set<string>()
  const { previewAction, executeAction, operationState } = createRepositoryActions({ resolveRepository, runGit, busyRepositories, networkTimeoutMs,
    resolveCommit: async (path, hash) => {
      const result = await resolveCheckout(path, { kind: 'commit', hash })
      return result.ok && result.checkout.kind === 'detach' ? result.checkout.revision : null
    },
  })
  const { branchSync, push } = createBranchSyncService({ resolveRepository, runGit, busyRepositories, networkTimeoutMs })
  const { pull, fetchAll } = createPullService({ resolveRepository, runGit, busyRepositories, now, networkTimeoutMs })
  /** The served repositories as the listing route reports them (no disk paths). */
  async function listRepositories(): Promise<RepositoryList> {
    const { rootPath, workspaces, repositories } = await repositorySet.list()
    const mapped = repositories.map(({ name, relativePath, workspace }) =>
      workspace === undefined ? { name, relativePath } : { name, relativePath, workspace },
    )
    return workspaces === undefined
      ? { rootPath, repositories: mapped }
      : { rootPath, workspaces, repositories: mapped }
  }

  /**
   * Resolve a local directory path (e.g. from `gg` in a terminal) against the
   * served repositories and workspaces without exposing unserved paths.
   */
  async function resolveLocalPath(targetPath: string): Promise<{ workspace: string | null; repo: string | null } | null> {
    if (!targetPath) return null
    const normalized = await realpath(resolve(targetPath)).catch(() => resolve(targetPath))

    async function findContainingRepo(listing: ServedRepositoryListing): Promise<ServedRepository | null> {
      const candidates = await Promise.all(
        listing.repositories.map(async (repo) => ({
          repo,
          real: repo.realPath ?? (await realpath(repo.absolutePath).catch(() => resolve(repo.absolutePath))),
        })),
      )
      // Deepest repository containing targetPath wins (handles nested repos cleanly).
      candidates.sort((a, b) => b.real.length - a.real.length)
      for (const { repo, real } of candidates) {
        if ((normalized === real || normalized.startsWith(`${real}/`)) && isGitRepository(repo.absolutePath)) {
          return repo
        }
      }
      return null
    }

    let listing = await repositorySet.list({ sortByActivity: true })
    let matchedRepo = await findContainingRepo(listing)
    if (!matchedRepo && repositorySet.refresh) {
      // Re-scan once on repo miss so a brand-new `git init` directory is picked up immediately by `gg`.
      listing = await repositorySet.refresh()
      matchedRepo = await findContainingRepo(listing)
    }
    if (matchedRepo) {
      return {
        workspace: matchedRepo.workspace ?? null,
        repo: matchedRepo.relativePath,
      }
    }
    if (listing.workspaces) {
      const sortedWs = [...listing.workspaces].sort((a, b) => b.path.length - a.path.length)
      const matchedWs = sortedWs.find((ws) => normalized === ws.path || normalized.startsWith(`${ws.path}/`))
      if (matchedWs) {
        const firstInWs = listing.repositories.find((r) => r.workspace === matchedWs.name)
        return {
          workspace: matchedWs.name,
          repo: firstInWs?.relativePath ?? null,
        }
      }
    }
    return null
  }

  /**
   * Resolve a repository identifier from the served set. Identifiers are always
   * re-validated against it, so arbitrary paths can never reach the shell.
   */
  async function resolveRepository(repositoryIdentifier: string): Promise<ServedRepository | undefined> {
    if (repositorySet.resolveById) {
      return repositorySet.resolveById(repositoryIdentifier)
    }
    const { repositories } = await repositorySet.list({ sortByActivity: false })
    return repositories.find((candidate) => candidate.relativePath === repositoryIdentifier)
  }

  /** Run git in a resolved repository and collect its output. */
  async function runGit(repositoryPath: string, gitArguments: string[]) {
    const gitProcess = Bun.spawn(['git', '-C', repositoryPath, ...gitArguments], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(gitProcess.stdout).text(),
      new Response(gitProcess.stderr).text(),
      gitProcess.exited,
    ])
    return { stdout, stderr, exitCode }
  }

  /**
   * The repository's remote names: every configured remote that actually has
   * remote-tracking refs. This is what the ref pills classify decorations
   * against instead of guessing at an `origin/` prefix — remote names are
   * arbitrary, so only git's own listings tell the remote-tracking ref
   * `fork/main` from a local branch named `feature/main`.
   *
   * It takes **both** listings because each answers half of it, and neither
   * half can be recovered from the other:
   *
   * - `git remote` is the only authority on what a remote is *called*. A remote
   *   name may contain a slash (`git remote add fork/alice …` is accepted), and
   *   `refs/remotes/fork/alice/main` cannot be re-split into the remote
   *   `fork/alice` and the branch `main` without being told the name — splitting
   *   at the first slash invents a remote called `fork` and a branch called
   *   `alice/main`, neither of which exists. The client matches these names
   *   longest-first for exactly this reason.
   * - `refs/remotes` is what keeps a *configured but never fetched* remote out
   *   of the list. Only a remote with refs can appear in a decoration, so a
   *   bare `git remote` read would let a configured-but-empty remote `foo`
   *   claim the local branch `foo/bar` as its own.
   *
   * A ref counts for the **longest** configured name that prefixes it, and for
   * that name only. `git remote add` refuses a name that nests another, but a
   * hand-edited config holding both `fork` and `fork/alice` is accepted and
   * listed, and then `refs/remotes/fork/alice/main` starts with `refs/remotes/
   * fork/` too — a plain prefix test would admit the empty `fork` on the
   * strength of `fork/alice`'s refs, which is exactly the forged claim the
   * filter exists to prevent.
   *
   * The refs are read as full `%(refname)`, not `%(refname:short)`: shortening
   * is ambiguity-sensitive, so a repository holding both `refs/heads/origin/main`
   * and `refs/remotes/origin/main` prints the latter as `remotes/origin/main` —
   * whereupon a structural read of the short name reports a remote named
   * `remotes` and loses `origin` entirely. Full refnames have one shape.
   *
   * There is no fallback: an empty list is git's authoritative "no remotes with
   * refs here", and the client classifies against it as such. So a failure here
   * is not fatal but it is not free — the graph still renders, with every
   * decoration read as a local branch under the qualified name git printed
   * (`origin/main` as a branch called that), which is the pre-grouping
   * rendering. It errs toward claiming no sync, never toward claiming one that
   * does not exist.
   */
  async function readRemoteNames(repositoryPath: string): Promise<string[]> {
    const [configured, trackingRefs] = await Promise.all([
      runGit(repositoryPath, ['remote']),
      runGit(repositoryPath, ['for-each-ref', '--format=%(refname)', 'refs/remotes']),
    ])
    if (configured.exitCode !== 0 || trackingRefs.exitCode !== 0) return []

    // Longest first, so the first prefix that matches a ref is the name that
    // owns it.
    const configuredNames = nonEmptyLines(configured.stdout).sort(
      (first, second) => second.length - first.length,
    )
    const namesWithRefs = new Set<string>()
    for (const refName of nonEmptyLines(trackingRefs.stdout)) {
      const owner = configuredNames.find((name) => refName.startsWith(`refs/remotes/${name}/`))
      if (owner !== undefined) namesWithRefs.add(owner)
    }

    return [...namesWithRefs].sort((first, second) => first.localeCompare(second))
  }

  /**
   * Read the commit history of one listed repository via `git log --all
   * --topo-order`.
   */
  async function readCommitLog(
    repositoryIdentifier: string,
    { limit }: { limit: number },
  ): Promise<ReadCommitLogResult> {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    // The log and the remote names are independent reads the same response
    // needs, so they run as one round trip rather than back to back.
    const repositoryPath = repository.absolutePath
    const [{ stdout, stderr, exitCode }, remotes] = await Promise.all([
      runGit(repositoryPath, [...COMMIT_LOG_ARGUMENTS, '-n', String(limit)]),
      readRemoteNames(repositoryPath),
    ])

    if (exitCode !== 0) {
      // A freshly-initialized repository has no refs yet — that is an empty
      // graph, not an error.
      if (/does not have any commits yet|bad default revision/i.test(stderr)) {
        return {
          ok: true,
          log: { repository: repository.name, commits: [], remotes, truncated: false },
        }
      }
      return { ok: false, reason: 'git-failed', detail: stderr.trim() }
    }

    const commits = parseGitLog(stdout)
    return {
      ok: true,
      log: { repository: repository.name, commits, remotes, truncated: commits.length >= limit },
    }
  }

  /**
   * Describe a single commit: its full metadata, message body, and the files it
   * changed (against the first parent for merges). The hash is checked against
   * {@link COMMIT_HASH_PATTERN} and passed after `--`, so it can never be read
   * as an option or a path.
   */
  async function readCommitDetail(
    repositoryIdentifier: string,
    commitHash: string,
  ): Promise<ReadCommitDetailResult> {
    if (!COMMIT_HASH_PATTERN.test(commitHash)) return { ok: false, reason: 'invalid-hash' }

    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    // Like the commit log, the detail carries the repository's remote names so
    // the refs it reports can be classified and grouped by whoever renders them
    // — the standalone commit tab has no other payload to learn them from.
    const repositoryPath = repository.absolutePath
    const [shown, remotes] = await Promise.all([
      showCommit(repositoryPath, commitHash),
      readRemoteNames(repositoryPath),
    ])
    if (!shown.ok) return shown
    return { ok: true, detail: { ...shown.parsed, remotes } }
  }

  /**
   * `git show` for one commit, parsed but without the remote names — the half
   * of {@link readCommitDetail} that {@link readFileDiff} also needs. The file
   * diff only reads the commit's file list and parents, so it must not pay for
   * the two extra `git` processes the remote names cost on every diff open.
   */
  async function showCommit(
    repositoryPath: string,
    commitHash: string,
  ): Promise<{ ok: true; parsed: ParsedCommitDetail } | (ReadCommitDetailResult & { ok: false })> {
    const { stdout, stderr, exitCode } = await runGit(repositoryPath, [
      ...COMMIT_DETAIL_ARGUMENTS,
      commitHash,
      '--',
    ])

    if (exitCode !== 0) {
      // git phrases a missing object several ways depending on how the
      // revision failed to resolve; all of them mean "no such commit here".
      if (
        /unknown revision|bad revision|bad object|ambiguous argument|does not have any commits yet/i.test(
          stderr,
        )
      ) {
        return { ok: false, reason: 'unknown-commit' }
      }
      return { ok: false, reason: 'git-failed', detail: stderr.trim() }
    }

    const parsed = parseCommitDetail(stdout)
    if (!parsed) return { ok: false, reason: 'git-failed', detail: 'could not parse git show output' }
    return { ok: true, parsed }
  }

  /**
   * The unified patch for one file of one commit, plus both complete blobs the
   * patch applies between.
   *
   * `filePath` is untrusted input, and it is validated by **membership**, not
   * by pattern: the commit's own file listing is read first and the request is
   * rejected unless git itself named this path (or named it as the source of a
   * rename). That makes the guard a lookup against data git produced, which no
   * regex can match for strength. The path is still passed after `--`, and the
   * hash still goes through {@link COMMIT_HASH_PATTERN}.
   */
  async function readFileDiff(
    repositoryIdentifier: string,
    commitHash: string,
    filePath: string,
  ): Promise<ReadFileDiffResult> {
    if (!COMMIT_HASH_PATTERN.test(commitHash)) return { ok: false, reason: 'invalid-hash' }

    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    const repositoryPath = repository.absolutePath
    const shown = await showCommit(repositoryPath, commitHash)
    if (!shown.ok) return shown

    const { parsed: detail } = shown
    const fileChange = detail.files.find(
      (candidate) => candidate.path === filePath || candidate.previousPath === filePath,
    )
    if (!fileChange) return { ok: false, reason: 'unknown-file' }

    // From here on the paths handed to git are git's own strings, not the
    // caller's. The old side of a rename lives at the previous path.
    const newPath = fileChange.path
    const oldPath = fileChange.previousPath ?? fileChange.path
    const pathArguments = fileChange.previousPath !== null ? [oldPath, newPath] : [newPath]

    const base: FileDiff = {
      path: newPath,
      previousPath: fileChange.previousPath,
      status: fileChange.status,
      hunks: [],
      oldSource: null,
      newSource: null,
      language: languageForPath(newPath),
      binary: fileChange.binary,
      truncated: false,
    }

    // A binary file has no line diff and no source worth sending; the row stays
    // in the listing and the client explains why it cannot be expanded.
    if (fileChange.binary) return { ok: true, diff: base }

    const patch = await runGit(repositoryPath, [
      ...FILE_DIFF_ARGUMENTS,
      commitHash,
      '--',
      ...pathArguments,
    ])
    if (patch.exitCode !== 0) {
      return { ok: false, reason: 'git-failed', detail: patch.stderr.trim() }
    }

    // `git show <hash>^:<path>` fails for an added file and for a root commit —
    // both mean "no blob on the old side", not an error. Same on the new side
    // for a deletion.
    const hasOldSide = fileChange.status !== 'added' && detail.parents.length > 0
    const hasNewSide = fileChange.status !== 'deleted'
    const [oldBlob, newBlob] = await Promise.all([
      hasOldSide ? runGit(repositoryPath, ['show', `${commitHash}^:${oldPath}`]) : null,
      hasNewSide ? runGit(repositoryPath, ['show', `${commitHash}:${newPath}`]) : null,
    ])

    const oldSource = oldBlob?.exitCode === 0 ? oldBlob.stdout : null
    const newSource = newBlob?.exitCode === 0 ? newBlob.stdout : null

    const totalBytes =
      Buffer.byteLength(patch.stdout) +
      Buffer.byteLength(oldSource ?? '') +
      Buffer.byteLength(newSource ?? '')
    // Over the cap the payload is dropped whole rather than clipped: the client
    // highlights complete files, so a clipped blob would highlight the wrong
    // thing rather than merely showing less.
    if (totalBytes > MAX_FILE_DIFF_BYTES) return { ok: true, diff: { ...base, truncated: true } }

    return {
      ok: true,
      diff: {
        ...base,
        hunks: splitPatchIntoFileHunks(patch.stdout),
        oldSource,
        newSource,
      },
    }
  }

  /**
   * The default branch a comparison uses as its base when none is given: the
   * target of `origin/HEAD` when a remote names one, otherwise `main`, then
   * `master`, then the checked-out branch, then the first branch. Null only when
   * the repository has no branches at all.
   */
  async function resolveDefaultBranch(
    repositoryPath: string,
    branchNames: string[],
    currentBranch: string | null,
  ): Promise<string | null> {
    if (branchNames.length === 0) return null
    // Read the symref in full and strip the structural prefix. `--short` would
    // print `remotes/origin/main` when a local `origin/main` makes the short
    // name ambiguous, and an `origin/` strip of that leaves a name no branch
    // listing contains — silently falling through to the heuristics below.
    const originHead = await runGit(repositoryPath, ['symbolic-ref', 'refs/remotes/origin/HEAD'])
    if (originHead.exitCode === 0) {
      const originDefault = originHead.stdout.trim().replace(/^refs\/remotes\/origin\//, '')
      if (branchNames.includes(originDefault)) return originDefault
    }
    if (branchNames.includes('main')) return 'main'
    if (branchNames.includes('master')) return 'master'
    if (currentBranch && branchNames.includes(currentBranch)) return currentBranch
    return branchNames[0] ?? null
  }

  /**
   * Read a repository's local branch names, the checked-out one, and the default.
   *
   * Full `%(refname)` with the `refs/heads/` prefix stripped, never
   * `%(refname:short)`: shortening is ambiguity-sensitive, so a local branch
   * `origin/main` next to `refs/remotes/origin/main` lists as `heads/origin/main`
   * — a name no `%d` decoration ever prints, so the compare link the pill builds
   * for that branch would fail the membership guard against this very listing.
   */
  async function readBranchData(repositoryPath: string) {
    const { stdout, stderr, exitCode } = await runGit(repositoryPath, [
      'for-each-ref',
      `--format=%(refname)${FIELD_SEPARATOR}%(HEAD)`,
      'refs/heads',
    ])
    if (exitCode !== 0) return { ok: false as const, detail: stderr.trim() }

    const branchNames: string[] = []
    let currentBranch: string | null = null
    for (const line of nonEmptyLines(stdout)) {
      const [refName, headMarker] = line.split(FIELD_SEPARATOR)
      if (!refName?.startsWith(LOCAL_BRANCH_PREFIX)) continue
      const name = refName.slice(LOCAL_BRANCH_PREFIX.length)
      branchNames.push(name)
      if (headMarker?.trim() === '*') currentBranch = name
    }
    const defaultBranch = await resolveDefaultBranch(repositoryPath, branchNames, currentBranch)
    return { ok: true as const, branchNames, currentBranch, defaultBranch }
  }

  /** List the local branches of one listed repository, default branch first. */
  async function readBranches(repositoryIdentifier: string): Promise<ReadBranchesResult> {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    const data = await readBranchData(repository.absolutePath)
    if (!data.ok) return { ok: false, reason: 'git-failed', detail: data.detail }

    const branches = data.branchNames
      .map((name) => ({
        name,
        isDefault: name === data.defaultBranch,
        isCurrent: name === data.currentBranch,
      }))
      // Default first, then alphabetical — the base a compare picks by default
      // is the one a reader most wants at the top of the list.
      .sort((first, second) => {
        if (first.isDefault !== second.isDefault) return first.isDefault ? -1 : 1
        return first.name.localeCompare(second.name)
      })

    return {
      ok: true,
      branches: { repository: repository.name, defaultBranch: data.defaultBranch, branches },
    }
  }

  /**
   * Resolve and validate a comparison's endpoints. Both refs are checked by
   * **membership** against the repository's own branch listing — the same
   * discipline the file-diff path uses — so only names git itself produced ever
   * reach the shell. An empty base means "the default branch".
   */
  async function resolveComparison(repositoryIdentifier: string, headRef: string, baseRef: string) {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false as const, reason: 'unknown-repository' as const }

    const repositoryPath = repository.absolutePath
    const data = await readBranchData(repositoryPath)
    if (!data.ok) return { ok: false as const, reason: 'git-failed' as const, detail: data.detail }

    const branchNames = new Set(data.branchNames)
    const resolvedBase = baseRef || data.defaultBranch || ''
    if (!resolvedBase || !branchNames.has(resolvedBase)) {
      return { ok: false as const, reason: 'unknown-ref' as const, detail: `no such branch: ${resolvedBase || '(default)'}` }
    }
    if (!branchNames.has(headRef)) {
      return { ok: false as const, reason: 'unknown-ref' as const, detail: `no such branch: ${headRef}` }
    }

    const mergeBaseResult = await runGit(repositoryPath, ['merge-base', resolvedBase, headRef])
    const mergeBase = mergeBaseResult.exitCode === 0 ? mergeBaseResult.stdout.trim() : null
    return { ok: true as const, repositoryPath, base: resolvedBase, head: headRef, mergeBase }
  }

  /**
   * The files that differ between a branch and its base — the three-dot,
   * merge-base comparison a pull request shows. Reuses the commit-detail file
   * parser, since `git diff --raw --numstat` produces the same wire format.
   */
  async function readCompareSummary(
    repositoryIdentifier: string,
    headRef: string,
    baseRef: string,
  ): Promise<ReadCompareSummaryResult> {
    const comparison = await resolveComparison(repositoryIdentifier, headRef, baseRef)
    if (!comparison.ok) return comparison

    const { repositoryPath, base, head, mergeBase } = comparison
    const diff = await runGit(repositoryPath, [
      ...COMPARE_SUMMARY_ARGUMENTS,
      ...compareRevisionArguments(base, head, mergeBase !== null),
      '--',
    ])
    if (diff.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: diff.stderr.trim() }

    const abbreviatedMergeBase = mergeBase
      ? (await runGit(repositoryPath, ['rev-parse', '--short', mergeBase])).stdout.trim() || mergeBase.slice(0, 9)
      : null
    const { files, truncated } = parseCommitFileChanges(diff.stdout)
    return {
      ok: true,
      summary: { base, head, mergeBase: abbreviatedMergeBase, files, filesTruncated: truncated },
    }
  }

  /**
   * The unified patch for one file of a branch comparison, plus both complete
   * blobs the patch applies between. `filePath` is validated by membership
   * against the comparison's own file listing, exactly as {@link readFileDiff}
   * validates against a commit's listing. The old side is the merge-base blob,
   * which is what makes the diff match the three-dot summary.
   */
  async function readCompareFileDiff(
    repositoryIdentifier: string,
    headRef: string,
    baseRef: string,
    filePath: string,
  ): Promise<ReadCompareFileDiffResult> {
    const comparison = await resolveComparison(repositoryIdentifier, headRef, baseRef)
    if (!comparison.ok) return comparison

    const { repositoryPath, base, head, mergeBase } = comparison
    const summary = await runGit(repositoryPath, [
      ...COMPARE_SUMMARY_ARGUMENTS,
      ...compareRevisionArguments(base, head, mergeBase !== null),
      '--',
    ])
    if (summary.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: summary.stderr.trim() }

    const { files } = parseCommitFileChanges(summary.stdout)
    const fileChange = files.find(
      (candidate) => candidate.path === filePath || candidate.previousPath === filePath,
    )
    if (!fileChange) return { ok: false, reason: 'unknown-file' }

    // From here the paths handed to git are git's own strings, not the caller's.
    const newPath = fileChange.path
    const oldPath = fileChange.previousPath ?? fileChange.path
    const oldRef = mergeBase ?? base
    const pathArguments = fileChange.previousPath !== null ? [oldPath, newPath] : [newPath]

    const base_: FileDiff = {
      path: newPath,
      previousPath: fileChange.previousPath,
      status: fileChange.status,
      hunks: [],
      oldSource: null,
      newSource: null,
      language: languageForPath(newPath),
      binary: fileChange.binary,
      truncated: false,
    }
    if (fileChange.binary) return { ok: true, diff: base_ }

    const patch = await runGit(repositoryPath, [
      ...COMPARE_FILE_DIFF_ARGUMENTS,
      ...compareRevisionArguments(base, head, mergeBase !== null),
      '--',
      ...pathArguments,
    ])
    if (patch.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: patch.stderr.trim() }

    const hasOldSide = fileChange.status !== 'added'
    const hasNewSide = fileChange.status !== 'deleted'
    const [oldBlob, newBlob] = await Promise.all([
      hasOldSide ? runGit(repositoryPath, ['show', `${oldRef}:${oldPath}`]) : null,
      hasNewSide ? runGit(repositoryPath, ['show', `${head}:${newPath}`]) : null,
    ])

    const oldSource = oldBlob?.exitCode === 0 ? oldBlob.stdout : null
    const newSource = newBlob?.exitCode === 0 ? newBlob.stdout : null

    const totalBytes =
      Buffer.byteLength(patch.stdout) +
      Buffer.byteLength(oldSource ?? '') +
      Buffer.byteLength(newSource ?? '')
    if (totalBytes > MAX_FILE_DIFF_BYTES) return { ok: true, diff: { ...base_, truncated: true } }

    return {
      ok: true,
      diff: { ...base_, hunks: splitPatchIntoFileHunks(patch.stdout), oldSource, newSource },
    }
  }

  /** The worktree contents of one file, or null when it cannot be read as text. */
  async function readWorktreeFile(repositoryPath: string, relativePath: string): Promise<string | null> {
    try {
      return await Bun.file(join(repositoryPath, relativePath)).text()
    } catch {
      return null
    }
  }

  /**
   * Everything uncommitted in a repository: tracked modifications and deletions
   * (`git diff HEAD`, which folds the index and the worktree together) plus
   * untracked files (`git ls-files --others`, since `git diff` never lists files
   * git has not been told about). Tracked and untracked are disjoint by
   * construction — a file cannot be both — so the combined list needs no dedup.
   * The two halves are kept separately as well, because a single file's diff is
   * read one way for a tracked file and another for an untracked one.
   */
  async function collectWorkingChanges(repositoryPath: string) {
    const headResult = await runGit(repositoryPath, ['rev-parse', '--short', '--verify', 'HEAD'])
    const head = headResult.exitCode === 0 ? headResult.stdout.trim() || null : null
    const branchResult = await runGit(repositoryPath, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null

    // No HEAD (a repository with no commits yet) → measure against the empty
    // tree, so every tracked file reads as an addition.
    const baseRevision = head ?? EMPTY_TREE_HASH
    const trackedResult = await runGit(repositoryPath, [...WORKING_SUMMARY_ARGUMENTS, baseRevision, '--'])
    if (trackedResult.exitCode !== 0) {
      return { ok: false as const, detail: trackedResult.stderr.trim() }
    }
    const { files: tracked } = parseCommitFileChanges(trackedResult.stdout)

    const untrackedResult = await runGit(repositoryPath, [...LIST_UNTRACKED_ARGUMENTS])
    const untracked: CommitFileChange[] =
      untrackedResult.exitCode === 0
        ? untrackedResult.stdout
            .split('\0')
            .filter((untrackedPath) => untrackedPath.length > 0)
            .map((untrackedPath) => ({
              path: untrackedPath,
              previousPath: null,
              status: 'added' as const,
              // git reports no line counts for an untracked file without a
              // per-file diff; the numbers surface when its diff is opened.
              additions: null,
              deletions: null,
              binary: false,
            }))
        : []

    const untrackedPaths = new Set(untracked.map((file) => file.path))
    const combined = [...tracked, ...untracked].sort((first, second) =>
      first.path.localeCompare(second.path),
    )
    return {
      ok: true as const,
      head,
      branch,
      baseRevision,
      untrackedPaths,
      files: combined.slice(0, MAX_FILE_CHANGES),
      filesTruncated: combined.length > MAX_FILE_CHANGES,
    }
  }

  /** The uncommitted changes of one listed repository — the working-tree file list. */
  async function readWorkingTree(repositoryIdentifier: string): Promise<ReadWorkingTreeResult> {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    const changes = await collectWorkingChanges(repository.absolutePath)
    if (!changes.ok) return { ok: false, reason: 'git-failed', detail: changes.detail }

    return {
      ok: true,
      working: {
        repository: repository.name,
        head: changes.head,
        branch: changes.branch,
        files: changes.files,
        filesTruncated: changes.filesTruncated,
      },
    }
  }

  /**
   * The unified patch for one uncommitted file, plus both complete blobs the
   * patch applies between. `filePath` is validated by **membership** against the
   * working tree's own file listing, exactly as {@link readFileDiff} validates
   * against a commit's. The new side is the worktree file read from disk (that is
   * what "uncommitted" means — the content on disk, past the index); the old side
   * is the HEAD blob, or nothing for an added or untracked file.
   */
  async function readWorkingFileDiff(
    repositoryIdentifier: string,
    filePath: string,
  ): Promise<ReadWorkingFileDiffResult> {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    const repositoryPath = repository.absolutePath
    const changes = await collectWorkingChanges(repositoryPath)
    if (!changes.ok) return { ok: false, reason: 'git-failed', detail: changes.detail }

    const fileChange = changes.files.find(
      (candidate) => candidate.path === filePath || candidate.previousPath === filePath,
    )
    if (!fileChange) return { ok: false, reason: 'unknown-file' }

    // From here on the paths handed to git are git's own strings, not the
    // caller's. The old side of a rename lives at the previous path.
    const newPath = fileChange.path
    const oldPath = fileChange.previousPath ?? fileChange.path
    const isUntracked = changes.untrackedPaths.has(newPath)

    const base: FileDiff = {
      path: newPath,
      previousPath: fileChange.previousPath,
      status: fileChange.status,
      hunks: [],
      oldSource: null,
      newSource: null,
      language: languageForPath(newPath),
      binary: fileChange.binary,
      truncated: false,
    }
    if (fileChange.binary) return { ok: true, diff: base }

    // An untracked file is absent from every tree, so `git diff HEAD` cannot see
    // it — it is diffed from `/dev/null` with `--no-index`, which exits 1 (not 0)
    // precisely when the file has content to show.
    const patch = isUntracked
      ? await runGit(repositoryPath, [...UNTRACKED_FILE_DIFF_ARGUMENTS, '--', '/dev/null', newPath])
      : await runGit(repositoryPath, [
          ...WORKING_FILE_DIFF_ARGUMENTS,
          changes.baseRevision,
          '--',
          ...(fileChange.previousPath !== null ? [oldPath, newPath] : [newPath]),
        ])
    if (isUntracked ? patch.exitCode > NO_INDEX_DIFFERENCES_EXIT_CODE : patch.exitCode !== 0) {
      return { ok: false, reason: 'git-failed', detail: patch.stderr.trim() }
    }

    // A tracked binary is caught up front by its `-` numstat counts, but an
    // untracked one is only revealed here, by git's binary marker in the
    // `--no-index` patch. Return the binary notice rather than reading the file
    // as text (mojibake) and building a line diff from a hunk-less patch.
    if (isUntracked && isBinaryNoIndexPatch(patch.stdout)) {
      return { ok: true, diff: { ...base, binary: true } }
    }

    // No old blob for an added/untracked file, a deleted file has no new blob,
    // and a repository with no HEAD has no old side at all.
    const hasOldSide = !isUntracked && fileChange.status !== 'added' && changes.head !== null
    const hasNewSide = fileChange.status !== 'deleted'
    const [oldBlob, newSource] = await Promise.all([
      hasOldSide ? runGit(repositoryPath, ['show', `HEAD:${oldPath}`]) : null,
      hasNewSide ? readWorktreeFile(repositoryPath, newPath) : null,
    ])
    const oldSource = oldBlob?.exitCode === 0 ? oldBlob.stdout : null

    const totalBytes =
      Buffer.byteLength(patch.stdout) +
      Buffer.byteLength(oldSource ?? '') +
      Buffer.byteLength(newSource ?? '')
    if (totalBytes > MAX_FILE_DIFF_BYTES) return { ok: true, diff: { ...base, truncated: true } }

    return {
      ok: true,
      diff: { ...base, hunks: splitPatchIntoFileHunks(patch.stdout), oldSource, newSource },
    }
  }

  /**
   * Turn an untrusted checkout target into something git may be handed, or say
   * why not. Every branch of this holds the same **membership** line as the read
   * routes — the caller's string is only ever used to *find* one of git's own:
   *
   * - a branch must be a name `for-each-ref refs/heads` lists, and the name
   *   handed on is that listing's string;
   * - a tag must be a name `for-each-ref refs/tags` lists, and is handed on as
   *   the full `refs/tags/…` refname, so a branch of the same name cannot win;
   * - a commit hash must resolve to a commit *whose own full hash starts with
   *   it* (a hex-looking branch name would otherwise resolve to its tip) and that
   *   is reachable from a ref or from HEAD — the history `git log --all` shows —
   *   and is handed on as that full hash.
   */
  async function resolveCheckout(
    repositoryPath: string,
    target: CheckoutTarget,
  ): Promise<{ ok: true; checkout: ResolvedCheckout } | { ok: false; reason: CheckoutFailureReason; detail?: string }> {
    switch (target.kind) {
      case 'remote-branch': {
        // Resolve only origin's real tracking refs. Never accept a caller-supplied
        // start point, a symbolic origin/HEAD alias, or an existing local branch.
        const data = await readBranchData(repositoryPath)
        if (!data.ok) return { ok: false, reason: 'git-failed', detail: data.detail }
        if (data.branchNames.includes(target.name)) {
          return { ok: false, reason: 'branch-exists', detail: `Local branch ${target.name} already exists. Refresh the graph and switch to that branch instead.` }
        }
        const validName = await runGit(repositoryPath, ['check-ref-format', '--branch', target.name])
        if (validName.exitCode !== 0 || target.name === 'HEAD') {
          return { ok: false, reason: 'unknown-ref', detail: 'Not a valid local branch name.' }
        }
        const remoteNames = await readRemoteNames(repositoryPath)
        if (!remoteNames.includes('origin')) return { ok: false, reason: 'unknown-ref', detail: 'No origin tracking branches are available.' }
        const refs = await runGit(repositoryPath, ['for-each-ref', `--format=%(refname)${FIELD_SEPARATOR}%(symref)`, 'refs/remotes/origin'])
        if (refs.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: refs.stderr.trim() }
        const wantedRef = `refs/remotes/origin/${target.name}`
        if (remoteNames.some((name) => name !== 'origin' && wantedRef.startsWith(`refs/remotes/${name}/`))) {
          return { ok: false, reason: 'unknown-ref', detail: 'This tracking ref belongs to a different remote.' }
        }
        const matched = refs.stdout.split('\n').find((line) => {
          const [name, symbolicTarget] = line.split(FIELD_SEPARATOR)
          return name === wantedRef && symbolicTarget === ''
        })
        if (matched === undefined) return { ok: false, reason: 'unknown-ref', detail: `No such origin branch: ${target.name}` }
        return { ok: true, checkout: { kind: 'tracking-branch', name: target.name, startPoint: wantedRef } }
      }
      case 'branch': {
        const data = await readBranchData(repositoryPath)
        if (!data.ok) return { ok: false, reason: 'git-failed', detail: data.detail }
        const branchName = data.branchNames.find((name) => name === target.name)
        if (branchName === undefined) {
          return { ok: false, reason: 'unknown-ref', detail: `no such branch: ${target.name}` }
        }
        return { ok: true, checkout: { kind: 'branch', name: branchName } }
      }
      case 'tag': {
        const tags = await runGit(repositoryPath, ['for-each-ref', '--format=%(refname)', 'refs/tags'])
        if (tags.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: tags.stderr.trim() }
        const tagRef = nonEmptyLines(tags.stdout).find((refName) => refName === `${TAG_PREFIX}${target.name}`)
        if (tagRef === undefined) return { ok: false, reason: 'unknown-ref', detail: `no such tag: ${target.name}` }
        return { ok: true, checkout: { kind: 'detach', revision: tagRef } }
      }
      case 'commit': {
        if (!COMMIT_HASH_PATTERN.test(target.hash)) return { ok: false, reason: 'invalid-hash' }
        const resolved = await runGit(repositoryPath, [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${target.hash}^{commit}`,
        ])
        const fullHash = resolved.stdout.trim()
        if (resolved.exitCode !== 0 || !fullHash.startsWith(target.hash.toLowerCase())) {
          return { ok: false, reason: 'unknown-commit' }
        }
        const [containingRef, headAncestry] = await Promise.all([
          runGit(repositoryPath, ['for-each-ref', '--count=1', '--format=%(refname)', '--contains', fullHash]),
          runGit(repositoryPath, ['merge-base', '--is-ancestor', fullHash, 'HEAD']),
        ])
        const isInHistory =
          (containingRef.exitCode === 0 && containingRef.stdout.trim() !== '') || headAncestry.exitCode === 0
        if (!isInHistory) return { ok: false, reason: 'unknown-commit' }
        return { ok: true, checkout: { kind: 'detach', revision: fullHash } }
      }
    }
  }

  /**
   * Check out a branch, a tag, or a commit in one listed repository — the first
   * git write the service performs. The target is resolved through
   * {@link resolveCheckout}'s membership guards before git sees any of it, and
   * the switch itself is `git switch` (see `shared/checkout.ts`), never a shell.
   *
   * git's own safety stays in charge: a switch that would overwrite uncommitted
   * changes is refused by git, and that refusal comes back as `checkout-refused`
   * carrying git's stderr verbatim, so the user reads git's reason rather than
   * ours.
   */
  async function performCheckout(
    repositoryIdentifier: string,
    target: CheckoutTarget,
    { requireClean = false }: { requireClean?: boolean } = {},
  ): Promise<CheckoutOutcome> {
    const repository = await resolveRepository(repositoryIdentifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }

    const repositoryPath = repository.absolutePath
    const resolved = await resolveCheckout(repositoryPath, target)
    if (!resolved.ok) return resolved

    // Check on disk immediately before the switch, never trust a cached UI badge.
    if (requireClean) {
      const status = await runGit(repositoryPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])
      if (status.exitCode !== 0) return { ok: false, reason: 'git-failed', detail: status.stderr.trim() }
      if (status.stdout.length > 0) return { ok: false, reason: 'worktree-dirty' }
    }

    const switched = await runGit(repositoryPath, checkoutArguments(resolved.checkout))
    if (switched.exitCode !== 0) {
      return { ok: false, reason: 'checkout-refused', detail: switched.stderr.trim() || switched.stdout.trim() }
    }

    // The symref is read in full and stripped, never `--short`: a local branch
    // `origin/main` beside `refs/remotes/origin/main` shortens to
    // `heads/origin/main`, a name no listing or decoration uses.
    const [headResult, branchResult] = await Promise.all([
      runGit(repositoryPath, ['rev-parse', '--short', '--verify', 'HEAD']),
      runGit(repositoryPath, ['symbolic-ref', '-q', 'HEAD']),
    ])
    const headRef = branchResult.exitCode === 0 ? branchResult.stdout.trim() : ''
    return {
      ok: true,
      result: {
        repository: repository.name,
        head: headResult.stdout.trim(),
        branch: headRef.startsWith(LOCAL_BRANCH_PREFIX) ? headRef.slice(LOCAL_BRANCH_PREFIX.length) : null,
        // git reports a successful switch on stderr; keep only its first line.
        message: (switched.stderr.trim() || switched.stdout.trim()).split('\n')[0] ?? '',
      },
    }
  }

  async function checkout(identifier: string, target: CheckoutTarget, options: { requireClean?: boolean } = {}): Promise<CheckoutOutcome> {
    const repository = await resolveRepository(identifier)
    if (!repository) return { ok: false, reason: 'unknown-repository' }
    if (busyRepositories.has(repository.absolutePath)) return { ok: false, reason: 'repository-busy', detail: 'Another Git action is running in this repository. Try again when it finishes.' }
    busyRepositories.add(repository.absolutePath)
    try { return await performCheckout(identifier, target, options) }
    finally { busyRepositories.delete(repository.absolutePath) }
  }

  return {
    previewAction,
    executeAction,
    operationState,
    listRepositories,
    resolveLocalPath,
    readCommitLog,
    readCommitDetail,
    readFileDiff,
    readBranches,
    readCompareSummary,
    readCompareFileDiff,
    readWorkingTree,
    readWorkingFileDiff,
    checkout,
    pull,
    fetchAll,
    branchSync,
    push,
  }
}

export type GitService = ReturnType<typeof createGitService>
