import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspacesRepositorySet, discoverHerdrSpaces, parseWorkspacesSpec } from './herdr-workspaces'
import { initialMultiWorkspaceSelection } from '../../src/lib/workspace'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initFakeGitRepo(path: string) {
  mkdirSync(join(path, '.git'), { recursive: true })
}

afterEach(() => {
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
  })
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
