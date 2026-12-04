import { afterEach, expect, test } from 'bun:test'
import { act, cleanup, render } from '@testing-library/react'
import { App } from './App'

const originalFetch = globalThis.fetch
const initialUrl = location.href

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  location.href = initialUrl
})

test('fires /api/git/log in parallel with /api/git/repos at t=0ms when ?repo= is in URL without duplicate refetch', async () => {
  location.href = 'http://localhost/?workspace=Sessions&repo=Sessions%2Fdemo'

  const requestedUrls: string[] = []
  let resolveRepos!: (response: Response) => void

  globalThis.fetch = ((input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(raw, 'http://localhost')
    requestedUrls.push(`${parsed.pathname}${parsed.search}`)

    if (parsed.pathname === '/api/git/repos') {
      return new Promise<Response>((resolve) => {
        resolveRepos = resolve
      })
    }
    if (parsed.pathname === '/api/git/log') {
      return Promise.resolve(
        Response.json({
          repository: 'demo',
          commits: [
            {
              hash: 'abcdef1234567890abcdef1234567890abcdef12',
              shortHash: 'abcdef1',
              parents: [],
              authorName: 'Jason',
              authorEmail: 'importwyf@gmail.com',
              authoredAt: '2026-12-04T00:00:00.000Z',
              subject: 'initial commit',
              decorations: ['HEAD -> main'],
            },
          ],
          remotes: ['origin'],
          truncated: false,
        }),
      )
    }
    if (parsed.pathname === '/api/git/branches') {
      return Promise.resolve(
        Response.json({
          defaultBranch: 'main',
          branches: [{ name: 'main', current: true }],
        }),
      )
    }
    if (parsed.pathname === '/api/git/working') {
      return Promise.resolve(Response.json({ files: [], truncated: false }))
    }
    if (parsed.pathname === '/api/git/branch-sync') {
      return Promise.resolve(
        Response.json({
          revision: 'abcdef1',
          branch: 'main',
          upstream: null,
          ahead: 0,
          behind: 0,
          canPull: false,
          canPush: false,
          reason: 'No upstream.',
        }),
      )
    }
    if (parsed.pathname === '/api/git/operation') {
      return Promise.resolve(
        Response.json({
          branch: 'main',
          detached: false,
          clean: true,
          remotes: ['origin'],
          operation: null,
          conflicts: [],
        }),
      )
    }
    return Promise.resolve(new Response('not mocked', { status: 404 }))
  }) as typeof fetch

  await act(async () => {
    render(<App />)
  })

  // Before `/api/git/repos` has resolved, `/api/git/log` must ALREADY be dispatched in parallel,
  // and `/api/status` must NOT have blocked the boot.
  expect(requestedUrls.some((u) => u.startsWith('/api/status'))).toBe(false)
  expect(requestedUrls.filter((u) => u.startsWith('/api/git/repos'))).toHaveLength(1)
  expect(requestedUrls.filter((u) => u.startsWith('/api/git/log?'))).toHaveLength(1)
  expect(requestedUrls.find((u) => u.startsWith('/api/git/log?'))).toContain('repo=Sessions%2Fdemo')

  // Resolving `/api/git/repos` with the same repository must NOT cancel or re-fire `/api/git/log`.
  await act(async () => {
    resolveRepos(
      Response.json({
        rootPath: null,
        workspaces: [{ name: 'Sessions', path: '/Users/demo/Sessions' }],
        repositories: [{ name: 'demo', relativePath: 'Sessions/demo', workspace: 'Sessions' }],
      }),
    )
  })

  expect(requestedUrls.filter((u) => u.startsWith('/api/git/log?'))).toHaveLength(1)
})
