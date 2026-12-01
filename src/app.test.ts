import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startFakeSite, type FakeSite } from '../test/fake-site.ts'
import { bearerFor, cookieFor, nhiClaims, userClaims, USER } from '../test/tokens.ts'
import config from '#config'
import { createFakeRegistry } from '../test/fake-registry.ts'
import type { Runtime } from './server.ts'

const PROXY = { 'x-forwarded-host': 'portal.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' }
const DATASETS_NAMES = ['list_datasets', 'describe_dataset', 'search_data', 'get_field_values', 'aggregate_data', 'calculate_metric', 'geocode_address']

describe('app registry skills', () => {
  let site: FakeSite, registry: Awaited<ReturnType<typeof createFakeRegistry>>, http: Server, base: string, runtime: Runtime, cacheDir: string
  const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
    const server = createServer(handler)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return { server, origin: `http://127.0.0.1:${(server.address() as any).port}` }
  }
  const rawPost = async (path: string, headers: Record<string, string>, body: object) => {
    const res = await fetch(base + path, { method: 'POST', headers: { ...PROXY, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })
    const text = await res.text()
    return JSON.parse(text.startsWith('event:') || text.startsWith('data:') ? text.split('\n').find(l => l.startsWith('data:'))!.slice(5) : text)
  }
  const skills = async (path: string, headers: Record<string, string>) => (await rpc(path, headers, 'skills/list')).result
  const rpc = (path: string, headers: Record<string, string>, method: string, params: object = {}) =>
    rawPost(path, headers, { jsonrpc: '2.0', id: 1, method, params })

  before(async () => {
    site = await startFakeSite()
    registry = await createFakeRegistry()
    await registry.publish('pub-skill', { 'SKILL.md': '---\nname: pub-skill\ndescription: Public one\n---\nPublic body' }, { public: true })
    await registry.publish('priv-skill', { 'SKILL.md': '---\nname: priv-skill\ndescription: Private one\n---\nPrivate body', 'notes.md': '# notes' }, { privateAccess: [{ type: 'user', id: 'user1' }] })
    cacheDir = await mkdtemp(join(tmpdir(), 'app-skills-'))
    Object.assign(config, {
      mainSiteUrl: site.origin,
      portalUrl: undefined,
      privateDirectoryUrl: site.origin + '/simple-directory',
      refreshInterval: 0,
      trustedForwarder: 'secret',
      upstreamProxyHost: `127.0.0.1:${site.port}`,
      registry: { url: registry.url, secretKey: registry.secretKey, listingTtl: 0, cacheDir }
    })
    const { createRuntime } = await import('./server.ts')
    runtime = await createRuntime(config);
    ({ server: http, origin: base } = await listen(runtime.app))
  })
  after(async () => { runtime.platform.close(); http.close(); await registry.close(); await site.close(); await rm(cacheDir, { recursive: true, force: true }); Object.assign(config, { registry: { listingTtl: 60, cacheDir: '/tmp/skills' } }) })

  it('lists the private skill with its file to the active account, and reads the file', async () => {
    const headers = { ...PROXY, cookie: cookieFor(USER) }
    const { skills: list } = await skills('/mcp-server/mcp', headers)
    const priv = list.find((s: any) => s.frontmatter.name === 'priv-skill')
    assert.ok(priv, JSON.stringify(list.map((s: any) => s.frontmatter.name)))
    assert.ok(list.some((s: any) => s.frontmatter.name === 'pub-skill'))
    assert.ok(list.length > 2, 'API-doc skills come with them')
    assert.match(JSON.stringify(priv), /skill:\/\/priv-skill\/notes\.md/)
    const client = new Client({ name: 'c', version: '0' }, { versionNegotiation: { mode: 'auto' } })
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp-server/mcp'), { requestInit: { headers } }))
    try {
      const read = await client.readResource({ uri: 'skill://priv-skill/notes.md' })
      assert.equal((read.contents[0] as any).text, '# notes')
    } finally { await client.close() }
  })
  it('shows an API-key caller the public skills only', async () => {
    const { skills: list } = await skills('/mcp-server/mcp', { ...PROXY, 'x-apikey': 'key' })
    const found = list.map((s: any) => s.frontmatter.name)
    assert.ok(found.includes('pub-skill'))
    assert.ok(!found.includes('priv-skill'))
  })
  it('serves no registry skill on the datasets server', async () => {
    const { skills: list } = await skills('/mcp-server/datasets/mcp', { ...PROXY, cookie: cookieFor(USER) })
    const found = list.map((s: any) => s.frontmatter.name)
    assert.ok(!found.includes('pub-skill') && !found.includes('priv-skill'))
  })
  it('reports the registry in /status', async () => {
    const status: any = await (await fetch(`${base}/status`)).json()
    assert.deepEqual(status.registry.invalid, [])
  })
  it('still answers /mcp with the API-doc skills when the registry is down', async (t) => {
    t.mock.method(console, 'warn', () => {}) // the listing failures are logged
    await registry.close()
    const { skills: list } = await skills('/mcp-server/mcp', { ...PROXY, cookie: cookieFor(USER) })
    assert.ok(list.some((s: any) => s.frontmatter.name === 'datafair-workflow'))
    // an unknown caller has no last good listing: the API-doc skills alone
    const other = await skills('/mcp-server/mcp', { ...PROXY, 'x-apikey': 'key' })
    assert.ok(!other.skills.some((s: any) => s.frontmatter.name === 'priv-skill'))
    // a cached listing is refreshed in the background: the failure shows in /status once it settles
    for (let i = 0; i < 50; i++) {
      const status: any = await (await fetch(`${base}/status`)).json()
      if (status.registry.error) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('/status reports no registry error')
  })
})

describe('app', () => {
  let site: FakeSite, store: Server, storeOrigin: string, http: Server, base: string, runtime: Runtime
  const storeHeaders: Record<string, string | string[] | undefined>[] = []
  const connect = async (path: string, headers: Record<string, string> = {}, options: ConstructorParameters<typeof Client>[1] = {}) => {
    const client = new Client({ name: 'c', version: '0' }, { versionNegotiation: { mode: 'auto' }, ...options })
    await client.connect(new StreamableHTTPClientTransport(new URL(base + path), { requestInit: { headers } }))
    return client
  }
  const names = async (path: string, headers: Record<string, string> = PROXY) => {
    const client = await connect(path, headers)
    try { return (await client.listTools()).tools.map(t => t.name) } finally { await client.close() }
  }
  const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
    const server = createServer(handler)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return { server, origin: `http://127.0.0.1:${(server.address() as any).port}` }
  }
  const configure = (files: string[]) => Object.assign(config, {
    mainSiteUrl: site.origin,
    portalUrl: undefined,
    privateDirectoryUrl: site.origin + '/simple-directory',
    refreshInterval: 0,
    trustedForwarder: 'secret',
    upstreamProxyHost: `127.0.0.1:${site.port}`,
    extraTools: { ...config.extraTools, geocodeAddress: { ...config.extraTools.geocodeAddress, active: true } },
    files: { urlPrefixes: files }
  })

  before(async () => {
    site = await startFakeSite()
    // a platform tool whose response carries an image (openapi-mcp `response.image`)
    site.setDoc(doc => {
      doc.paths['/data-fair/api/v1/datasets/{id}/preview'] = {
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        get: {
          operationId: 'datafair_previewDataset',
          'x-agent': { name: 'datafair_preview_dataset', description: 'Render a preview of a dataset.', response: { image: '/image' } },
          'x-permissionClass': 'read',
          security: [{ apiKey: [] }, { sdCookie: [] }, { oauth2: ['datasets:read'] }],
          responses: { 200: { description: 'The preview.', content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' }, image: { type: 'object', properties: { mediaType: { type: 'string' }, data: { type: 'string' } } } } } } } } }
        }
      }
    })
    ;({ server: store, origin: storeOrigin } = await listen((req, res) => {
      storeHeaders.push(req.headers)
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': 8 })
      res.end('a,b\n1,2\n')
    }))
    configure([`${storeOrigin}/agent-files/`])
    const { createRuntime } = await import('./server.ts')
    runtime = await createRuntime(config);
    ({ server: http, origin: base } = await listen(runtime.app))
  })
  after(async () => { runtime.platform.close(); http.close(); store.close(); await site.close() })

  it('refuses /mcp without credentials', async () => {
    const res = await fetch(`${base}/mcp-server/mcp`, { method: 'POST', headers: { ...PROXY, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(res.status, 401)
  })
  it('serves /mcp to an unscoped session and calls the requesting site with its identity', async () => {
    const cookie = cookieFor(USER)
    const client = await connect('/mcp-server/mcp', { ...PROXY, cookie })
    try {
      const { tools } = await client.listTools()
      assert.match(tools[0].name, /^datafair_/)
      assert.ok(tools.some(t => t.name === 'geocode_address'))
      assert.ok(tools.some(t => t.name === 'datafair_update_dataset'), 'unscoped: every tool')
      const res: any = await client.callTool({ name: 'datafair_list_account_datasets', arguments: {} })
      assert.equal(res.isError, undefined, res.content[0].text)
      assert.match(res.content[0].text, /cookie=id_token=/, 'the identity reaches the API')
      assert.match(res.content[0].text, /Seen by portal\.test/, 'the call goes to the requesting site')
      const hit = site.hits.at(-1)!
      assert.equal(hit.headers.referer, 'https://portal.test/mcp')
      assert.equal(hit.headers['x-trusted-forwarder'], 'secret')
      assert.equal(hit.headers['x-forwarded-host'], 'portal.test')
      assert.equal(hit.headers.cookie, cookie)
    } finally { await client.close() }
  })
  it('cuts /mcp by the bearer\'s scopes and forwards the bearer', async () => {
    const authorization = 'Bearer ' + bearerFor(nhiClaims('datasets:read', 'https://portal.test'))
    const client = await connect('/mcp-server/mcp', { ...PROXY, authorization })
    try {
      const tools = (await client.listTools()).tools.map(t => t.name)
      assert.ok(tools.includes('datafair_list_account_datasets'))
      assert.ok(!tools.includes('datafair_list_datasets'), 'the published catalog is the datasets server\'s')
      assert.ok(!tools.includes('datafair_update_dataset'))
      assert.ok(tools.includes('geocode_address'))
      const res: any = await client.callTool({ name: 'datafair_list_account_datasets', arguments: {} })
      assert.equal(res.isError, undefined, res.content[0].text)
      assert.equal(site.hits.at(-1)!.headers.authorization, authorization)
    } finally { await client.close() }
  })
  it('refuses a bearer addressed to another site on /mcp', async () => {
    const authorization = 'Bearer ' + bearerFor(nhiClaims('datasets:read', 'https://other.test'))
    await assert.rejects(names('/mcp-server/mcp', { ...PROXY, authorization }))
  })
  it('serves the datasets server anonymously with its seven names', async () => {
    assert.deepEqual(await names('/mcp-server/datasets/mcp'), DATASETS_NAMES)
  })
  it('cuts the datasets server by scopes too', async () => {
    const authorization = 'Bearer ' + bearerFor(nhiClaims('applications:read', 'https://portal.test'))
    assert.deepEqual(await names('/mcp-server/datasets/mcp', { ...PROXY, authorization }), ['geocode_address'])
  })
  it('serves the datasets server anonymously to a credential that does not verify', async () => {
    const authorization = 'Bearer ' + bearerFor(nhiClaims('applications:read', 'https://other.test'))
    assert.deepEqual(await names('/mcp-server/datasets/mcp', { ...PROXY, authorization }), DATASETS_NAMES)
  })
  it('serves the datasets server anonymously to a bearer without the MCP audience', async () => {
    // accepted, its scopes would cut the server down to geocode_address
    const authorization = 'Bearer ' + bearerFor(nhiClaims('applications:read', 'https://portal.test', 'https://portal.test'))
    assert.deepEqual(await names('/mcp-server/datasets/mcp', { ...PROXY, authorization }), DATASETS_NAMES)
  })
  it('refuses a dashboard bearer on /mcp', async () => {
    const authorization = 'Bearer ' + bearerFor(userClaims('datasets:read', 'https://portal.test'))
    await assert.rejects(names('/mcp-server/mcp', { ...PROXY, authorization }))
  })
  it('ignores a client-sent scopes header and drops an expired cookie on the datasets server', async () => {
    const headers = { ...PROXY, cookie: cookieFor(USER, { expiresIn: -1 }), 'x-mcp-scopes': '[]' }
    const client = await connect('/mcp-server/datasets/mcp', headers)
    try {
      assert.deepEqual((await client.listTools()).tools.map(t => t.name), DATASETS_NAMES)
      const res: any = await client.callTool({ name: 'list_datasets', arguments: {} })
      assert.equal(res.isError, undefined, res.content[0].text)
      assert.doesNotMatch(res.content[0].text, /cookie=id_token/)
      assert.equal(site.hits.at(-1)!.headers.cookie, undefined)
    } finally { await client.close() }
  })
  it('ignores a client-sent scopes header on /mcp with an API key', async () => {
    const all = await names('/mcp-server/mcp', { ...PROXY, cookie: cookieFor(USER) })
    assert.deepEqual(await names('/mcp-server/mcp', { ...PROXY, 'x-apikey': 'key', 'x-mcp-scopes': '[]' }), all)
  })
  it('serves an in-cluster caller on the main site', async () => {
    const client = await connect('/mcp', { 'x-apikey': 'key' })
    try {
      const res: any = await client.callTool({ name: 'datafair_list_account_datasets', arguments: {} })
      assert.match(res.content[0].text, /Seen by 127\.0\.0\.1:\d+/)
      assert.match(res.content[0].text, /apikey=key/)
    } finally { await client.close() }
  })
  it('hands out file links on the site the call came through', async () => {
    const onPortal = await connect('/mcp-server/mcp', { ...PROXY, cookie: cookieFor(USER) })
    try {
      const res: any = await onPortal.callTool({ name: 'datafair_download_dataset_file', arguments: { datasetId: 'ds1' } })
      const link = res.content.find((c: any) => c.type === 'resource_link')
      assert.equal(link.uri, 'https://portal.test/data-fair/api/v1/datasets/ds1/raw')
      assert.ok(res.content[0].text.includes('https://portal.test/data-fair/api/v1/datasets/ds1/raw'))
      assert.ok(!res.content[0].text.includes(site.origin), 'no main-site URL left in the text')
    } finally { await onPortal.close() }
    const inCluster = await connect('/mcp', { 'x-apikey': 'key' })
    try {
      const res: any = await inCluster.callTool({ name: 'datafair_download_dataset_file', arguments: { datasetId: 'ds1' } })
      assert.equal(res.content.find((c: any) => c.type === 'resource_link').uri, `${site.origin}/data-fair/api/v1/datasets/ds1/raw`)
    } finally { await inCluster.close() }
  })
  it('returns an image part for a tool annotated response.image', async () => {
    const client = await connect('/mcp', { 'x-apikey': 'key' })
    try {
      const res: any = await client.callTool({ name: 'datafair_preview_dataset', arguments: { id: 'ds1' } })
      assert.equal(res.isError, undefined, res.content[0].text)
      const image = res.content.find((c: any) => c.type === 'image')
      assert.equal(image.mimeType, 'image/png')
      assert.match(image.data, /^iVBORw0KGgo/)
      assert.ok(!JSON.stringify(res.structuredContent ?? {}).includes('iVBORw0KGgo'), 'the image stays out of the structured content')
    } finally { await client.close() }
  })
  it('uploads a file from the store through the site, with an exact length and none of the caller credentials sent to the store', async () => {
    const cookie = cookieFor(USER)
    const client = await connect('/mcp-server/mcp', { ...PROXY, cookie })
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'datafair_create_dataset_from_file')
      assert.ok(tool, 'offered once a file store is configured')
      const before = storeHeaders.length
      const res: any = await client.callTool({ name: 'datafair_create_dataset_from_file', arguments: { file: `${storeOrigin}/agent-files/report.csv?X-Amz-Signature=sig`, title: 'Report' } })
      assert.equal(res.isError, undefined, res.content[0].text)
      const upload = site.uploads.at(-1)!
      assert.equal(Number(upload.headers['content-length']), upload.body.length, 'an exact Content-Length')
      assert.equal(upload.headers['transfer-encoding'], undefined, 'never chunked: data-fair answers 411')
      assert.equal(upload.headers.cookie, cookie, 'the caller identity reaches the API')
      assert.equal(upload.headers['x-forwarded-host'], 'portal.test', 'through the requesting site')
      assert.match(upload.body.toString(), /filename="report.csv"/)
      assert.match(upload.body.toString(), /a,b\n1,2\n/)
      assert.equal(storeHeaders.length, before + 1)
      for (const name of ['cookie', 'x-apikey', 'x-trusted-forwarder', 'authorization']) assert.equal(storeHeaders.at(-1)![name], undefined, `${name} never reaches the file store`)
    } finally { await client.close() }
  })
  it('offers no upload tool without a file store, and the download tools regardless', async () => {
    configure([])
    const { createRuntime } = await import('./server.ts')
    const other = await createRuntime(config)
    const { server, origin } = await listen(other.app)
    try {
      const client = new Client({ name: 'c', version: '0' }, { versionNegotiation: { mode: 'auto' } })
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp-server/mcp'), { requestInit: { headers: { ...PROXY, cookie: cookieFor(USER) } } }))
      const tools = (await client.listTools()).tools.map(t => t.name)
      await client.close()
      for (const name of ['datafair_create_dataset_from_file', 'datafair_replace_dataset_file']) assert.ok(!tools.includes(name), name)
      for (const name of ['datafair_download_dataset_file', 'datafair_download_dataset_converted_file', 'datafair_export_data']) assert.ok(tools.includes(name), name)
    } finally {
      other.platform.close()
      server.close()
      configure([`${storeOrigin}/agent-files/`])
    }
  })
  it('notifies tools/list_changed after a document change', async () => {
    let resolveChanged: () => void
    const changed = new Promise<void>(resolve => { resolveChanged = resolve })
    const client = await connect('/mcp-server/datasets/mcp', PROXY, { listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => resolveChanged() } } })
    try {
      await client.listTools()
      site.setDoc(doc => { delete doc.paths['/data-fair/api/v1/datasets/{id}/metric_agg'].get['x-agent'] })
      assert.equal(await runtime.platform.refresh(), true)
      await Promise.race([changed, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no tools/list_changed')), 2000))])
      assert.ok(!(await client.listTools()).tools.some(t => t.name === 'calculate_metric'))
    } finally { await client.close() }
  })
  it('publishes the datasets server card in the AI catalog', async () => {
    const res = await fetch(`${base}/mcp-server/ai-catalog.json`, { headers: PROXY })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^application\/ai-catalog\+json/)
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
    assert.equal(res.headers.get('vary'), 'X-Forwarded-Host')
    const doc: any = await res.json()
    assert.equal(doc.specVersion, '1.0')
    assert.equal(doc.entries.length, 1)
    assert.equal(doc.entries[0].type, 'application/mcp-server-card+json')
    assert.equal(doc.entries[0].identifier, 'urn:air:portal.test:mcp:datasets')
    const card = doc.entries[0].data
    assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json')
    assert.equal(card.name, 'fr.data-fair/datasets')
    assert.ok(card.description)
    assert.deepEqual(card.remotes, [{ type: 'streamable-http', url: 'https://portal.test/mcp-server/datasets/mcp' }])
  })
  it('no longer serves /profiles nor /v0/servers', async () => {
    for (const path of ['/mcp-server/profiles', '/mcp-server/v0/servers']) {
      assert.equal((await fetch(base + path, { headers: PROXY })).status, 404, path)
    }
  })
  it('keeps /status for in-cluster callers', async () => {
    assert.equal((await fetch(`${base}/mcp-server/status`, { headers: PROXY })).status, 421)
    const status: any = await (await fetch(`${base}/status`)).json()
    assert.equal(status.mainSiteUrl, site.origin)
    assert.deepEqual(status.services.map((s: any) => s.id), ['datafair'])
    assert.ok(Array.isArray(status.missingDatasetsTools))
    assert.ok(status.extraTools)
  })
  it('gives its build information to a super admin only', async () => {
    const info = (headers: Record<string, string>) => fetch(`${base}/mcp-server/api/admin/info`, { headers: { ...PROXY, ...headers } })
    assert.equal((await info({})).status, 401)
    assert.equal((await info({ cookie: cookieFor(USER) })).status, 403)
    assert.equal((await info({ cookie: cookieFor({ ...USER, isAdmin: 1 }) })).status, 403, 'an admin outside admin mode')
    assert.equal((await info({ authorization: 'Bearer ' + bearerFor(nhiClaims('datasets:read', 'https://portal.test')) })).status, 403)
    const res = await info({ cookie: cookieFor({ ...USER, isAdmin: 1, adminMode: 1 }) })
    assert.equal(res.status, 200)
    // the tests run outside production: no BUILD.json is read
    assert.deepEqual(await res.json(), { version: 'test' })
  })
  it('answers its ping without cache', async () => {
    const res = await fetch(`${base}/mcp-server/api/ping`, { headers: PROXY })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'ok')
    assert.match(res.headers.get('cache-control') ?? '', /no-store/)
  })
  it('gives its status to a super admin only', async () => {
    const status = (headers: Record<string, string>) => fetch(`${base}/mcp-server/api/admin/status`, { headers: { ...PROXY, ...headers } })
    assert.equal((await status({})).status, 401)
    assert.equal((await status({ cookie: cookieFor(USER) })).status, 403)
    const res = await status({ cookie: cookieFor({ ...USER, isAdmin: 1, adminMode: 1 }) })
    assert.equal(res.status, 200)
    // no dependency of its own: the platform and registry it relays are other services
    assert.deepEqual(await res.json(), { status: 'ok', message: 'Service is ok', details: [] })
  })
  it('sets the CORS allow-headers clients need for the session id, the API key and a bearer', async () => {
    const res = await fetch(`${base}/mcp-server/mcp`, { method: 'OPTIONS' })
    assert.equal(res.status, 204)
    const allow = res.headers.get('access-control-allow-headers') ?? ''
    assert.match(allow, /x-apiKey/)
    assert.match(allow, /Mcp-Session-Id/)
    assert.match(allow, /Authorization/)
  })

  describe('oauth discovery', () => {
    const METADATA = 'https://portal.test/mcp-server/.well-known/oauth-protected-resource/mcp'
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { method: 'POST', headers: { ...PROXY, 'content-type': 'application/json', ...headers }, body: '{}' })
    // a fresh site each time, the lookup caches per site
    let n = 0
    const fresh = () => ({ ...PROXY, 'x-forwarded-host': `site${++n}.test` })

    it('points a caller without credentials at the metadata', async () => {
      const res = await post('/mcp-server/mcp')
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), `Bearer resource_metadata="${METADATA}"`)
      assert.match(res.headers.get('access-control-expose-headers') ?? '', /WWW-Authenticate/)
    })
    it('marks a refused bearer as an invalid token', async () => {
      const res = await post('/mcp-server/mcp', { authorization: 'Bearer ' + bearerFor(nhiClaims('datasets:read', 'https://portal.test', 'https://portal.test')) })
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), `Bearer error="invalid_token", resource_metadata="${METADATA}"`)
    })
    it('does not mark a refused cookie as an invalid token', async () => {
      const res = await post('/mcp-server/mcp', { cookie: cookieFor(USER, { expiresIn: -1 }) })
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), `Bearer resource_metadata="${METADATA}"`)
    })
    it('offers no metadata on a site that is not an issuer site', async () => {
      site.setDiscovery(404)
      try {
        const headers = fresh()
        const res = await post('/mcp-server/mcp', headers)
        assert.equal(res.status, 401)
        assert.equal(res.headers.get('www-authenticate'), 'Bearer')
        const metadata = await fetch(`${base}/mcp-server/.well-known/oauth-protected-resource/mcp`, { headers })
        assert.equal(metadata.status, 404)
      } finally { site.setDiscovery('default') }
    })
    it('offers no metadata on a site with a path prefix', async () => {
      const res = await post('/portal/mcp-server/mcp')
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), 'Bearer')
      const metadata = await fetch(`${base}/portal/mcp-server/.well-known/oauth-protected-resource/mcp`, { headers: PROXY })
      assert.equal(metadata.status, 404)
    })
    it('never sends a challenge from the datasets server', async () => {
      const res = await post('/mcp-server/datasets/mcp', { authorization: 'Bearer ' + bearerFor(nhiClaims('datasets:read', 'https://portal.test', 'https://portal.test')) })
      assert.notEqual(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), null)
    })
    it('serves the metadata of an issuer site', async () => {
      const res = await fetch(`${base}/mcp-server/.well-known/oauth-protected-resource/mcp`, { headers: PROXY })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('access-control-allow-origin'), '*')
      const doc: any = await res.json()
      assert.equal(doc.resource, 'https://portal.test/mcp-server/mcp')
      assert.deepEqual(doc.authorization_servers, ['https://portal.test/simple-directory'])
      assert.ok(doc.scopes_supported.includes('datasets:read'))
    })
    it('answers the metadata preflight of a browser client', async () => {
      const res = await fetch(`${base}/mcp-server/.well-known/oauth-protected-resource/mcp`, { method: 'OPTIONS', headers: { ...PROXY, origin: 'https://client.test', 'access-control-request-method': 'GET', 'access-control-request-headers': 'mcp-protocol-version' } })
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('access-control-allow-origin'), '*')
      assert.match(res.headers.get('access-control-allow-headers') ?? '', /Mcp-Protocol-Version/)
    })
    it('serves a home page with the OAuth login on an issuer site', async () => {
      const res = await fetch(`${base}/mcp-server/`, { headers: { ...PROXY, 'accept-language': 'en' } })
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/)
      assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/)
      assert.equal(res.headers.get('vary'), 'X-Forwarded-Host, Accept-Language')
      const html = await res.text()
      assert.match(html, /<html lang="en">/)
      assert.ok(html.includes('https://portal.test/mcp-server/mcp'))
      assert.ok(html.includes('https://portal.test/mcp-server/datasets/mcp'))
      assert.match(html, /<h3>OAuth login/)
      assert.ok(html.includes('claude mcp add --transport http datafair https://portal.test/mcp-server/mcp<'))
    })
    it('serves a home page in french, with an API key only off issuer sites', async () => {
      site.setDiscovery(404)
      try {
        const html = await (await fetch(`${base}/mcp-server/`, { headers: { ...fresh(), 'accept-language': 'fr-FR,fr;q=0.9' } })).text()
        assert.match(html, /<html lang="fr">/)
        assert.match(html, /ne propose pas de connexion OAuth/)
        assert.doesNotMatch(html, /<h3>Connexion OAuth/)
        assert.match(html, /x-apiKey/)
      } finally { site.setDiscovery('default') }
    })
    it('names the servers under the path prefix of a site', async () => {
      const html = await (await fetch(`${base}/portal/mcp-server/`, { headers: PROXY })).text()
      assert.ok(html.includes('https://portal.test/portal/mcp-server/mcp'))
      assert.match(html, /x-apiKey/)
      assert.match(html, /offers no OAuth login/)
      assert.doesNotMatch(html, /<h3>OAuth login/)
    })
    it('follows the platform document in scopes_supported', async () => {
      site.setDoc(doc => {
        const op = Object.values<any>(doc.paths).map(p => p.get).find(get => get?.['x-agent'])
        op.security = [{ oauth2: ['fresh:scope'] }]
      })
      assert.equal(await runtime.platform.refresh(), true)
      const doc: any = await (await fetch(`${base}/mcp-server/.well-known/oauth-protected-resource/mcp`, { headers: fresh() })).json()
      assert.ok(doc.scopes_supported.includes('fresh:scope'))
    })
  })
})
