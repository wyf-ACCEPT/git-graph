import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitService } from './git'
import {
  createWorkspacesRepositorySet,
  discoverHerdrSpaces,
  fastRepositoryActivity,
  parseWorkspacesSpec,
} from './herdr-workspaces'
import type { RepositorySet } from './repository-set'
import { initialMultiWorkspaceSelection } from '../../src/lib/workspace'

const tempDirs: string[] = []
const createdSets: RepositorySet[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initFakeGitRepo(path: string) {
  mkdirSync(join(path, '.git'), { recursive: true })
}

afterEach(() => {
  while (createdSets.length > 0) {
    createdSets.pop()?.dispose?.()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseWorkspacesSpec parses named roots and skips missing directories', () => {
  const base = makeTempDir('gg-ws-')
  const sessions = join(base, 'Sessions')
  const digients = join(base, 'Digients')
  mkdirSync(sessions)
  mkdirSync(digients)

  const parsed = parseWorkspacesSpec(`Sessions=${sessions},Digients=${digients},Missing=${join(base, 'Nope')}`)
  expect(parsed).toEqual([
    { name: 'Sessions', path: sessions },
    { name: 'Digients', path: digients },
  ])
})

test('discoverHerdrSpaces resolves live terminal cwd before space.folder fallback', () => {
  const base = makeTempDir('gg-herdr-')
  const stateDir = join(base, 'state')
  const sessionsDir = join(base, 'Sessions')
  const tabulaLiveDir = join(base, 'TabulaLive')
  mkdirSync(stateDir)
  mkdirSync(sessionsDir)
  mkdirSync(tabulaLiveDir)

  writeFileSync(
    join(stateDir, 'docs.json'),
    JSON.stringify({
      'herdr-app': {
        value: {
          spaces: [
            {
              name: 'Tabula',
              folder: sessionsDir,
              tabs: [{ root: { children: [{ content: { terminal: 't85' } }] } }],
            },
          ],
        },
      },
    }),
  )
  writeFileSync(
    join(stateDir, 'terminals.json'),
    JSON.stringify({
      terminals: {
        t85: { address: 't85', cwd: tabulaLiveDir, state: 'live' },
      },
    }),
  )

  expect(discoverHerdrSpaces(stateDir)).toEqual([{ name: 'Tabula', path: tabulaLiveDir }])
})

test('createWorkspacesRepositorySet discovers depth-2 repos, skips Archive, and deduplicates nested workspaces', async () => {
  const base = makeTempDir('gg-multi-')
  const sessions = join(base, 'Sessions')
  const onchain = join(base, 'OnChain')
  const trading = join(onchain, '26-trading')

  initFakeGitRepo(join(sessions, '6y-AltHistoryVideos'))
  initFakeGitRepo(join(sessions, '6y-CCGramHerdr', 'ccgram'))
  initFakeGitRepo(join(sessions, 'Archive', 'OldRepo'))
  initFakeGitRepo(join(trading, 'var'))
  initFakeGitRepo(join(onchain, '26-2-polymarket'))

  const set = createWorkspacesRepositorySet({
    workspacesSpec: `Sessions=${sessions},Trading=${trading},OnChain=${onchain}`,
    refreshIntervalMs: 0,
  })
  createdSets.push(set)
  const listing = await set.list({ sortByActivity: false })

  expect(listing.rootPath).toBeNull()
  expect(listing.workspaces?.map((w) => w.name)).toEqual(['Sessions', 'Trading', 'OnChain'])
  expect(listing.repositories.map((r) => ({ id: r.relativePath, name: r.name, ws: r.workspace }))).toEqual([
    { id: 'OnChain/26-2-polymarket', name: '26-2-polymarket', ws: 'OnChain' },
    { id: 'Sessions/6y-AltHistoryVideos', name: '6y-AltHistoryVideos', ws: 'Sessions' },
    { id: 'Sessions/6y-CCGramHerdr/ccgram', name: '6y-CCGramHerdr/ccgram', ws: 'Sessions' },
    { id: 'Trading/var', name: 'var', ws: 'Trading' },
  ])
})

test('initialMultiWorkspaceSelection migrates legacy ?root= URLs and honours ?workspace=', () => {
  const list = {
    rootPath: null,
    workspaces: [
      { name: 'Sessions', path: '/Users/demo/Sessions' },
      { name: 'Digients', path: '/Users/demo/Digients' },
    ],
    repositories: [
      { name: 'digients-api', relativePath: 'Digients/digients-api', workspace: 'Digients' },
      { name: '6y-AltHistoryVideos', relativePath: 'Sessions/6y-AltHistoryVideos', workspace: 'Sessions' },
    ],
  }

  expect(
    initialMultiWorkspaceSelection(
      list,
      '?root=%2FUsers%2Fdemo%2FSessions%2F6y-AltHistoryVideos&repo=6y-AltHistoryVideos',
    ),
  ).toEqual({
    workspace: 'Sessions',
    repository: 'Sessions/6y-AltHistoryVideos',
  })

  expect(initialMultiWorkspaceSelection(list, '?workspace=Sessions')).toEqual({
    workspace: 'Sessions',
    repository: 'Sessions/6y-AltHistoryVideos',
  })

  expect(initialMultiWorkspaceSelection(list, '')).toEqual({
    workspace: '',
    repository: 'Digients/digients-api',
  })
})

test('in-memory hot cache serves instant hits while resolving newly created and deleted repos on demand', async () => {
  const base = makeTempDir('gg-cache-')
  const sessions = join(base, 'Sessions')
  initFakeGitRepo(join(sessions, '6a-Existing'))

  let clock = 10_000
  const set = createWorkspacesRepositorySet({
    workspacesSpec: `Sessions=${sessions}`,
    staleAfterMs: 15_000,
    refreshIntervalMs: 0,
    missCooldownMs: 1_000,
    warmOnCreate: false,
    now: () => clock,
  })
  createdSets.push(set)
  const gitService = createGitService({ repositories: set })

  const initial = await set.list()
  expect(initial.repositories.map((r) => r.relativePath)).toEqual(['Sessions/6a-Existing'])

  // Create a brand-new repository while the listing cache is still fresh (< staleAfterMs).
  const brandNewDir = join(sessions, '6z-BrandNew')
  initFakeGitRepo(brandNewDir)
  clock += 500

  // `list()` hits the warm in-memory snapshot immediately without synchronous disk re-scan.
  const cachedHit = await set.list()
  expect(cachedHit.repositories.map((r) => r.relativePath)).toEqual(['Sessions/6a-Existing'])

  // Direct lookup (`resolveById` / `resolveLocalPath` used by `/api/git/log` and `gg`)
  // detects the cache miss, refreshes once on demand, and resolves the new repo immediately.
  const resolvedLocal = await gitService.resolveLocalPath(brandNewDir)
  expect(resolvedLocal).toEqual({ workspace: 'Sessions', repo: 'Sessions/6z-BrandNew' })
  expect((await set.resolveById!('Sessions/6z-BrandNew'))?.absolutePath).toBe(brandNewDir)

  // Deleting the repository on disk invalidates the stale entry immediately on lookup.
  rmSync(brandNewDir, { recursive: true, force: true })
  clock += 2_000
  expect(await set.resolveById!('Sessions/6z-BrandNew')).toBeUndefined()
})

test('fastRepositoryActivity reads .git metadata and worktree gitdir pointers without spawning git', async () => {
  const base = makeTempDir('gg-activity-')
  const olderRepo = join(base, 'older')
  const newerWorktree = join(base, 'newer-worktree')
  const externalGitDir = join(base, 'main-git', 'worktrees', 'newer')

  mkdirSync(join(olderRepo, '.git', 'logs'), { recursive: true })
  writeFileSync(join(olderRepo, '.git', 'logs', 'HEAD'), 'commit 1\n')
  const t1 = new Date('2026-01-01T00:00:00Z')
  utimesSync(olderRepo, t1, t1)
  utimesSync(join(olderRepo, '.git'), t1, t1)
  utimesSync(join(olderRepo, '.git', 'logs', 'HEAD'), t1, t1)

  mkdirSync(newerWorktree, { recursive: true })
  mkdirSync(join(externalGitDir, 'logs'), { recursive: true })
  writeFileSync(join(newerWorktree, '.git'), `gitdir: ${externalGitDir}\n`)
  const indexPath = join(externalGitDir, 'index')
  writeFileSync(indexPath, 'DIRC')
  const t2 = new Date('2026-06-01T00:00:00Z')
  utimesSync(newerWorktree, t1, t1)
  utimesSync(join(newerWorktree, '.git'), t1, t1)
  utimesSync(indexPath, t2, t2)

  const [olderTs, newerTs] = await Promise.all([
    fastRepositoryActivity(olderRepo),
    fastRepositoryActivity(newerWorktree),
  ])
  expect(newerTs).toBeGreaterThan(olderTs)
})
