/**
 * Per-user Graph token acquisition (#110) — MSAL, config and store are mocked,
 * so this runs with no tenant, no network and no database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createServer } from 'node:http'

const nativeFetch = globalThis.fetch

vi.mock('@hames-ai/harness-patterns/assert.server', () => ({
  assertServerOnImport: vi.fn(),
  assertServer: vi.fn(),
  ServerOnlyError: class ServerOnlyError extends Error {},
}))

// ---- MSAL double ------------------------------------------------------------
// The class must be hoisted with the mock factory: vi.mock is lifted above
// normal declarations, so a plain `class` here would still be in its TDZ when
// the factory runs.
const { FakeInteractionRequiredAuthError } = vi.hoisted(() => ({
  FakeInteractionRequiredAuthError: class extends Error {},
}))

type FakeAccount = { homeAccountId: string }

const acquireTokenSilent = vi.fn()
const cacheState = {
  deserialize: vi.fn(),
  serialize: vi.fn(() => '{"cache":"rotated"}'),
  hasChanged: vi.fn(() => true),
  getAccountByHomeId: vi.fn<(id: string) => Promise<FakeAccount | null>>(async () => ({
    homeAccountId: 'hai-1',
  })),
  getAllAccounts: vi.fn<() => Promise<FakeAccount[]>>(async () => [{ homeAccountId: 'hai-1' }]),
}

vi.mock('@azure/msal-node', () => ({
  ConfidentialClientApplication: class {
    getTokenCache() {
      return cacheState
    }
    acquireTokenSilent = acquireTokenSilent
  },
  InteractionRequiredAuthError: FakeInteractionRequiredAuthError,
}))

vi.mock('../../../lib/auth/entra-config.server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/auth/entra-config.server')>()),
  buildEntraConfig: () => ({
    tenantId: 't',
    clientId: 'c',
    clientSecret: 's',
    authority: 'https://login.microsoftonline.com/t',
    redirectUri: 'http://localhost:3444/api/auth/callback',
    postLogoutRedirectUri: 'http://localhost:3444/auth/signin',
    scopes: ['User.Read'],
  }),
  msalConfiguration: () => ({ auth: { clientId: 'c' } }),
}))

const loadUserTokenCache = vi.fn<(userId: string) => Promise<unknown>>()
const saveUserTokenCache = vi.fn<
  (userId: string, cache: string, homeAccountId: string | null) => Promise<void>
>(async () => {})
vi.mock('../../../lib/auth/user-tokens.server', () => ({
  loadUserTokenCache: (userId: string) => loadUserTokenCache(userId),
  saveUserTokenCache: (userId: string, cache: string, hai: string | null) =>
    saveUserTokenCache(userId, cache, hai),
}))

import {
  getUserGraphToken,
  graphFetch,
  GraphAuthRequiredError,
  GRAPH_BASE,
} from '../../../lib/auth/graph-token.server'

const USER = 'oid-123'

beforeEach(() => {
  vi.clearAllMocks()
  cacheState.hasChanged.mockReturnValue(true)
  cacheState.serialize.mockReturnValue('{"cache":"rotated"}')
  cacheState.getAccountByHomeId.mockResolvedValue({ homeAccountId: 'hai-1' })
  cacheState.getAllAccounts.mockResolvedValue([{ homeAccountId: 'hai-1' }])
  loadUserTokenCache.mockResolvedValue({
    homeAccountId: 'hai-1',
    tokenCache: '{"cache":"stored"}',
    updatedAt: new Date(0),
  })
  acquireTokenSilent.mockResolvedValue({ accessToken: 'tok-abc' })
})

describe('getUserGraphToken', () => {
  // Mutation: remove the mint assertion; refusal and no-I/O checks must turn red.
  it.each([
    'Calendars.Read',
    'Mail.ReadWrite',
    'Sites.Manage.All',
    '.default',
    'https://graph.microsoft.com/.default',
    'Unknown.Read',
    'mail.readWRITE',
  ])('refuses %s before reading the token cache or invoking MSAL', async (scope) => {
    await expect(getUserGraphToken(USER, ['User.Read', scope])).rejects.toThrow(
      /not in the consented set/,
    )
    expect(loadUserTokenCache).not.toHaveBeenCalled()
    expect(acquireTokenSilent).not.toHaveBeenCalled()
  })

  it.each(['Mail.Send', 'Calendars.ReadWrite', 'mail.sEND', 'calendars.READWRITE'])(
    'allows the already-consented scope %s at the delegated mint',
    async (scope) => {
      await expect(getUserGraphToken(USER, [scope])).resolves.toBe('tok-abc')
      expect(acquireTokenSilent).toHaveBeenCalledWith(expect.objectContaining({ scopes: [scope] }))
    },
  )

  it("returns a delegated token and rehydrates the user's cache", async () => {
    await expect(getUserGraphToken(USER)).resolves.toBe('tok-abc')
    expect(cacheState.deserialize).toHaveBeenCalledWith('{"cache":"stored"}')
    expect(acquireTokenSilent).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ['User.Read'] }),
    )
  })

  it('persists the rotated cache when MSAL mutated it', async () => {
    await getUserGraphToken(USER)
    expect(saveUserTokenCache).toHaveBeenCalledWith(USER, '{"cache":"rotated"}', 'hai-1')
  })

  it('skips the write-back when the cache is unchanged', async () => {
    cacheState.hasChanged.mockReturnValue(false)
    await getUserGraphToken(USER)
    expect(saveUserTokenCache).not.toHaveBeenCalled()
  })

  it('still returns the token when the write-back fails', async () => {
    saveUserTokenCache.mockRejectedValueOnce(new Error('db down'))
    await expect(getUserGraphToken(USER)).resolves.toBe('tok-abc')
  })

  it('passes through custom scopes', async () => {
    await getUserGraphToken(USER, ['Mail.Read'])
    expect(acquireTokenSilent).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ['Mail.Read'] }),
    )
  })

  it('throws GraphAuthRequiredError when the user has no stored cache', async () => {
    loadUserTokenCache.mockResolvedValue(null)
    await expect(getUserGraphToken(USER)).rejects.toBeInstanceOf(GraphAuthRequiredError)
    expect(acquireTokenSilent).not.toHaveBeenCalled()
  })

  it('throws GraphAuthRequiredError when no account resolves', async () => {
    cacheState.getAccountByHomeId.mockResolvedValue(null)
    cacheState.getAllAccounts.mockResolvedValue([])
    await expect(getUserGraphToken(USER)).rejects.toBeInstanceOf(GraphAuthRequiredError)
  })

  it('falls back to the sole cached account when the recorded id misses', async () => {
    cacheState.getAccountByHomeId.mockResolvedValue(null)
    cacheState.getAllAccounts.mockResolvedValue([{ homeAccountId: 'hai-2' }])
    await expect(getUserGraphToken(USER)).resolves.toBe('tok-abc')
  })

  it('maps InteractionRequiredAuthError → GraphAuthRequiredError', async () => {
    acquireTokenSilent.mockRejectedValue(new FakeInteractionRequiredAuthError('consent'))
    await expect(getUserGraphToken(USER)).rejects.toBeInstanceOf(GraphAuthRequiredError)
  })

  it('propagates unexpected errors unchanged', async () => {
    acquireTokenSilent.mockRejectedValue(new Error('network boom'))
    await expect(getUserGraphToken(USER)).rejects.toThrow('network boom')
  })

  it('demands re-auth when MSAL resolves without an access token', async () => {
    for (const result of [null, {}, { accessToken: '' }]) {
      acquireTokenSilent.mockResolvedValueOnce(result)
      await expect(getUserGraphToken(USER)).rejects.toBeInstanceOf(GraphAuthRequiredError)
    }
    // The empty-token exit must not be mistaken for success and written back.
    expect(saveUserTokenCache).not.toHaveBeenCalled()
  })
})

describe('graphFetch', () => {
  // Mutation: remove the delegated method guard; these must fail before cache/MSAL/HTTP.
  it.each([
    ['/me/sendMail', 'POST', 'Mail.Send'],
    ['/me/events', 'POST', 'Calendars.ReadWrite'],
    ['/me/events', 'PATCH', 'Calendars.ReadWrite'],
    ['/me/events', 'DELETE', 'Calendars.ReadWrite'],
    ['/me/events', 'PUT', 'Calendars.ReadWrite'],
    ['/search/query/extra', 'POST', 'Files.Read.All'],
    ['https://graph.microsoft.com/v1.0/search/query', 'POST', 'Files.Read.All'],
    ['/search/query', 'PATCH', 'Files.Read.All'],
  ])('refuses delegated %s %s before cache access, MSAL or HTTP', async (path, method, scope) => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(graphFetch(USER, path, { method, scopes: [scope] })).rejects.toThrow(/read-only/)
    expect(loadUserTokenCache).not.toHaveBeenCalled()
    expect(acquireTokenSilent).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('allows POST only for the exact Microsoft Search query path', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ value: [] }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const body = { requests: [{ entityTypes: ['driveItem'], query: { queryString: 'budget' } }] }
    await expect(
      graphFetch(USER, '/search/query', { method: 'POST', scopes: ['Files.Read.All'], body }),
    ).resolves.toEqual({ value: [] })
    expect(fetchMock).toHaveBeenCalledWith(
      `${GRAPH_BASE}/search/query`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    )
  })

  it('refuses an unconsented request before MSAL or HTTP', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(graphFetch(USER, '/me/messages', { scopes: ['Mail.ReadWrite'] })).rejects.toThrow(
      /not in the consented set/,
    )
    expect(loadUserTokenCache).not.toHaveBeenCalled()
    expect(acquireTokenSilent).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('attaches the bearer token and returns parsed JSON', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ displayName: 'U' }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(graphFetch(USER, '/me')).resolves.toEqual({ displayName: 'U' })

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`${GRAPH_BASE}/me`)
    expect((init.headers as Headers).get('authorization')).toBe('Bearer tok-abc')
  })

  it('propagates cancellation to an outstanding HTTP request', async () => {
    let started!: () => void
    let closed!: () => void
    const requestStarted = new Promise<void>((resolve) => (started = resolve))
    const requestClosed = new Promise<void>((resolve) => (closed = resolve))
    const server = createServer((request) => {
      request.on('close', closed)
      started()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const controller = new AbortController()
    vi.stubGlobal('fetch', nativeFetch)
    const pending = graphFetch(USER, `http://127.0.0.1:${address.port}/organization`, {
      signal: controller.signal,
    }).then(
      () => 'resolved',
      () => 'rejected',
    )
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      await requestStarted
      controller.abort()
      expect(
        await Promise.race([
          pending,
          new Promise<string>((resolve) => {
            deadline = setTimeout(() => resolve('not cancelled'), 1000)
          }),
        ]),
      ).toBe('rejected')
      await requestClosed
    } finally {
      clearTimeout(deadline)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await pending
    }
  })

  it('does not send a request after cancellation during token acquisition', async () => {
    let release!: (token: { accessToken: string }) => void
    acquireTokenSilent.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const pending = graphFetch(USER, '/organization', { signal: controller.signal })
    // Let the cache/account awaits reach the token acquisition.
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    controller.abort()
    release({ accessToken: 'tok-abc' })
    await expect(pending).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts an absolute URL (nextLink pagination)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchMock)
    await graphFetch(USER, 'https://graph.microsoft.com/v1.0/me/messages?$skip=10')
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toContain('$skip=10')
  })

  it('maps 401/403 to GraphAuthRequiredError carrying the HTTP status', async () => {
    for (const status of [401, 403]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, status, statusText: 'no' })),
      )
      const err = await graphFetch(USER, '/me').then(
        () => null,
        (e) => e as GraphAuthRequiredError,
      )
      expect(err).toBeInstanceOf(GraphAuthRequiredError)
      // Status lets tools tell "sign in again" (401) apart from a per-item
      // denial where re-auth cannot help (403 on SharePoint Embedded, #137).
      expect(err!.status).toBe(status)
    }
  })

  it('token-acquisition failures carry NO status (no HTTP request was made)', async () => {
    loadUserTokenCache.mockResolvedValue(null)
    const err = await getUserGraphToken(USER).then(
      () => null,
      (e) => e as GraphAuthRequiredError,
    )
    expect(err).toBeInstanceOf(GraphAuthRequiredError)
    expect(err!.status).toBeUndefined()
  })

  it('throws a plain error on other failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500, statusText: 'Server Error' })),
    )
    await expect(graphFetch(USER, '/me')).rejects.toThrow(/500/)
  })

  it('returns null for 204 No Content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 204 })),
    )
    await expect(graphFetch(USER, '/me')).resolves.toBeNull()
  })

  it('asks for JSON by default and never sends a body-less Content-Type', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchMock)
    await graphFetch(USER, '/me')
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
      .headers as Headers
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('content-type')).toBeNull()
  })

  describe("responseType: 'base64'", () => {
    const BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d])

    function stubBinaryFetch() {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => BYTES.buffer,
        json: async () => {
          throw new Error('json() must not be called in binary mode')
        },
      }))
      vi.stubGlobal('fetch', fetchMock)
      return fetchMock
    }

    it('returns the raw bytes base64-encoded', async () => {
      stubBinaryFetch()
      await expect(
        graphFetch(USER, '/me/drive/items/01ABC/content', { responseType: 'base64' }),
      ).resolves.toBe(Buffer.from(BYTES).toString('base64'))
    })

    it('asks for any content type — a blob endpoint has no JSON to give', async () => {
      const fetchMock = stubBinaryFetch()
      await graphFetch(USER, '/me/drive/items/01ABC/content', {
        responseType: 'base64',
        scopes: ['Files.Read.All'],
      })
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      const headers = init.headers as Headers
      expect(url).toBe(`${GRAPH_BASE}/me/drive/items/01ABC/content`)
      expect(headers.get('accept')).toBe('*/*')
      // Still delegated, and the 302 to the CDN is followed by fetch itself —
      // which drops Authorization cross-origin (see graphFetch's doc comment).
      expect(headers.get('authorization')).toBe('Bearer tok-abc')
      expect(init.redirect).toBeUndefined()
      expect(acquireTokenSilent).toHaveBeenCalledWith(
        expect.objectContaining({ scopes: ['Files.Read.All'] }),
      )
    })

    it('still maps 401/403 and 204 the same way', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false, status: 403, statusText: 'no' })),
      )
      await expect(
        graphFetch(USER, '/x/content', { responseType: 'base64' }),
      ).rejects.toBeInstanceOf(GraphAuthRequiredError)

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, status: 204 })),
      )
      await expect(graphFetch(USER, '/x/content', { responseType: 'base64' })).resolves.toBeNull()
    })
  })
})
