import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { createDispatcher, siteFetch, proxyTarget } from './site-fetch.ts'

/** Echoes what reached it: host, path, and the headers the server is expected to set. */
const echo = () => createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ host: req.headers.host, url: req.url, headers: req.headers }))
})
const listen = async (s: Server) => { await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve)); return (s.address() as any).port as number }

describe('proxyTarget', () => {
  it('parses host, host:port, and a bracketed IPv6 literal with or without a port', () => {
    assert.deepEqual(proxyTarget('nginx'), { host: 'nginx', port: 80 })
    assert.deepEqual(proxyTarget('nginx:8080'), { host: 'nginx', port: 8080 })
    assert.deepEqual(proxyTarget('[::1]:8080'), { host: '::1', port: 8080 })
    assert.deepEqual(proxyTarget('[::1]'), { host: '::1', port: 80 })
    assert.deepEqual(proxyTarget('[2001:db8::1]:9090'), { host: '2001:db8::1', port: 9090 })
  })
})

describe('siteFetch', () => {
  let upstream: Server, port: number
  before(async () => { upstream = echo(); port = await listen(upstream) })
  after(() => upstream.close())

  it('swaps the main site origin for the requesting site and sets the server headers', async () => {
    const main = `http://127.0.0.1:${port}`
    const dispatcher = createDispatcher({ mainSiteUrl: main })
    const f = siteFetch(`http://localhost:${port}`, { mainSiteUrl: main, dispatcher, trustedForwarder: 'secret' })
    const body: any = await (await f(new Request(`${main}/data-fair/api/v1/datasets?size=1`, { headers: { cookie: 'id_token=abc' } }))).json()
    assert.equal(body.host, `localhost:${port}`)
    assert.equal(body.url, '/data-fair/api/v1/datasets?size=1')
    assert.equal(body.headers.cookie, 'id_token=abc')
    assert.equal(body.headers['x-trusted-forwarder'], 'secret')
    assert.equal(body.headers['x-ignore-rate-limiting'], undefined)
    assert.equal(body.headers.referer, `http://localhost:${port}/mcp`)
    assert.equal(body.headers['user-agent'], '@data-fair/mcp')
  })

  // every data-fair write route checks the storage quota against Content-Length and answers a
  // chunked body with a 411: the JSON body of a tool call must keep its length on the way through
  it('sends a request body with its length, never chunked', async () => {
    const main = `http://127.0.0.1:${port}`
    const dispatcher = createDispatcher({ mainSiteUrl: main })
    const f = siteFetch(main, { mainSiteUrl: main, dispatcher })
    const payload = JSON.stringify({ nom: 'Gymnase' })
    const body: any = await (await f(new Request(`${main}/data-fair/api/v1/datasets/d/lines`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }))).json()
    assert.equal(body.headers['content-length'], String(Buffer.byteLength(payload)))
    assert.equal(body.headers['transfer-encoding'], undefined)
  })

  it('leaves a foreign origin alone, and strips the caller\'s credentials for it', async () => {
    const main = 'https://main.test'
    const dispatcher = createDispatcher({ mainSiteUrl: main })
    const f = siteFetch('https://site.test', { mainSiteUrl: main, dispatcher, trustedForwarder: 'secret' })
    const body: any = await (await f(new Request(`http://127.0.0.1:${port}/elsewhere`, { headers: { cookie: 'id_token=abc', 'x-apikey': 'k', 'x-forwarded-for': '203.0.113.7', authorization: 'Bearer nhi-token', 'proxy-authorization': 'Basic cHJveHk=' } }))).json()
    assert.equal(body.url, '/elsewhere')
    assert.equal(body.host, `127.0.0.1:${port}`)
    assert.equal(body.headers.cookie, undefined)
    assert.equal(body.headers['x-apikey'], undefined)
    assert.equal(body.headers.authorization, undefined)
    assert.equal(body.headers['proxy-authorization'], undefined)
    assert.equal(body.headers['x-trusted-forwarder'], undefined)
    assert.equal(body.headers['x-forwarded-for'], undefined)
    assert.equal(body.headers.referer, undefined)
  })

  it('dispatches every site host to the upstream proxy, keeping Host and adding X-Forwarded-*', async () => {
    const main = 'https://main.test'
    const dispatcher = createDispatcher({ mainSiteUrl: main, upstreamProxyHost: `127.0.0.1:${port}` })
    const f = siteFetch('https://portal.test', { mainSiteUrl: main, dispatcher })
    const body: any = await (await f(`${main}/data-fair/api/v1/ping`)).json()
    assert.equal(body.host, `portal.test:${port}`)
    assert.equal(body.headers['x-forwarded-host'], 'portal.test')
    assert.equal(body.headers['x-forwarded-proto'], 'https')
    assert.equal(body.url, '/data-fair/api/v1/ping')
  })

  it('keeps the site origin\'s own port in X-Forwarded-Host on the proxy hop', async () => {
    const main = 'https://main.test'
    const dispatcher = createDispatcher({ mainSiteUrl: main, upstreamProxyHost: `127.0.0.1:${port}` })
    const f = siteFetch('https://portal.test:9443', { mainSiteUrl: main, dispatcher })
    const body: any = await (await f(`${main}/data-fair/api/v1/ping`)).json()
    assert.equal(body.host, `portal.test:${port}`)
    assert.equal(body.headers['x-forwarded-host'], 'portal.test:9443')
    assert.equal(body.headers['x-forwarded-proto'], 'https')
    assert.equal(body.url, '/data-fair/api/v1/ping')
  })

  it('never lets a mainSiteUrl port leak into a portless site host on the proxy hop', async () => {
    const main = `http://127.0.0.1:${port}`
    const dispatcher = createDispatcher({ mainSiteUrl: main, upstreamProxyHost: `127.0.0.1:${port}` })
    const f = siteFetch('https://portal.test', { mainSiteUrl: main, dispatcher })
    const body: any = await (await f(`${main}/data-fair/api/v1/ping`)).json()
    assert.equal(body.headers['x-forwarded-host'], 'portal.test')
    assert.equal(body.host, `portal.test:${port}`)
  })

  // the site comes from a forwarded host the client chooses: its calls carry the forwarder secret and
  // the caller's credentials, so they may only ever reach the platform's own ingress
  describe('a requesting site is pinned to the platform', () => {
    let elsewhere: Server, elsewherePort: number
    const reachedElsewhere: string[] = []
    before(async () => {
      elsewhere = createServer((req, res) => { reachedElsewhere.push(req.url!); res.end('{}') })
      await new Promise<void>(resolve => elsewhere.listen(0, '127.0.0.2', resolve))
      elsewherePort = (elsewhere.address() as any).port
    })
    after(() => elsewhere.close())

    it('without an upstream proxy, connects to the main site whatever the site host resolves to', async () => {
      const main = `http://127.0.0.1:${port}`
      const dispatcher = createDispatcher({ mainSiteUrl: main })
      const f = siteFetch('http://attacker.invalid', { mainSiteUrl: main, dispatcher, trustedForwarder: 'secret' })
      const body: any = await (await f(`${main}/simple-directory/.well-known/oauth-authorization-server`)).json()
      assert.equal(body.host, 'attacker.invalid')
      assert.equal(body.headers['x-trusted-forwarder'], 'secret')
    })

    it('without an upstream proxy, never connects to an IP-literal site host', async () => {
      const main = `http://127.0.0.1:${port}`
      const dispatcher = createDispatcher({ mainSiteUrl: main })
      const f = siteFetch(`http://127.0.0.2:${elsewherePort}`, { mainSiteUrl: main, dispatcher, trustedForwarder: 'secret' })
      const body: any = await (await f(`${main}/data-fair/api/v1/ping`)).json()
      assert.equal(body.host, `127.0.0.2:${elsewherePort}`)
      assert.deepEqual(reachedElsewhere, [])
    })

    it('with an upstream proxy, never connects to an IP-literal site host', async () => {
      const main = 'https://main.test'
      const dispatcher = createDispatcher({ mainSiteUrl: main, upstreamProxyHost: `127.0.0.1:${port}` })
      const f = siteFetch(`https://127.0.0.2:${elsewherePort}`, { mainSiteUrl: main, dispatcher, trustedForwarder: 'secret' })
      const body: any = await (await f(`${main}/data-fair/api/v1/ping`)).json()
      assert.equal(body.headers['x-forwarded-host'], `127.0.0.2:${elsewherePort}`)
      assert.deepEqual(reachedElsewhere, [])
    })

    it('still reaches a foreign origin at its own address', async () => {
      const dispatcher = createDispatcher({ mainSiteUrl: `http://127.0.0.1:${port}` })
      const f = siteFetch('http://portal.invalid', { mainSiteUrl: `http://127.0.0.1:${port}`, dispatcher })
      await (await f(`http://127.0.0.2:${elsewherePort}/foreign`)).text()
      assert.deepEqual(reachedElsewhere, ['/foreign'])
    })
  })

  it('tunnels every call through a forward proxy, the site host kept as the CONNECT target', async () => {
    const connects: string[] = []
    const proxy = createServer()
    proxy.on('connect', (req, client, head) => {
      connects.push(req.url!)
      const upstreamSocket = connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstreamSocket.write(head)
        upstreamSocket.pipe(client)
        client.pipe(upstreamSocket)
      })
    })
    const proxyPort = await listen(proxy)
    try {
      const main = `http://main.test:${port}`
      const dispatcher = createDispatcher({ mainSiteUrl: main, forwardProxy: `http://127.0.0.1:${proxyPort}` })
      const f = siteFetch(main, { mainSiteUrl: main, dispatcher })
      const body: any = await (await f(new Request(`${main}/data-fair/api/v1/ping`, { headers: { 'x-apikey': 'k' } }))).json()
      assert.deepEqual(connects, [`main.test:${port}`])
      assert.equal(body.host, `main.test:${port}`)
      assert.equal(body.headers['x-apikey'], 'k')
      await dispatcher.dispatcher.close()
    } finally {
      proxy.close()
    }
  })

  it('refuses a forward proxy together with an upstream proxy host', () => {
    assert.throws(() => createDispatcher({ mainSiteUrl: 'https://main.test', upstreamProxyHost: 'nginx', forwardProxy: 'http://127.0.0.1:1' }))
  })
})
