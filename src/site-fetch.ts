/**
 * The one place upstream calls are shaped. Portals' 01-local-fetch.ts recipe: the site's
 * public origin (so the reverse proxy's metrics count the call), DNS resolved once, short
 * timeouts, the trusted-forwarder secret, and the caller's cookies and IP forwarded — plus, when
 * upstreamProxyHost is set, a direct hop to the in-cluster L2 nginx that skips public DNS
 * and the L1 proxy while looking, to that nginx, exactly like a proxied request. The site's calls
 * never connect anywhere else than that proxy, or the main site without one.
 */
import dns from 'node:dns'
import { Agent, ProxyAgent, buildConnector, interceptors, type Dispatcher } from 'undici'

export interface SiteFetchOptions {
  /** origin the composed tools carry in their URLs */
  mainSiteUrl: string
  /** proves to the ingress that X-Forwarded-For (or its absence) is ours to set (data-fair docs/architecture/agent-rate-limiting.md) */
  trustedForwarder?: string
}

/**
 * The dispatchers together with the options they were built with, so the proxy rewrite in
 * siteFetch is always derived from the same dispatcher a call actually uses — never from a
 * separately passed option that could drift out of sync with it.
 */
export interface SiteDispatcher {
  /**
   * The platform's own calls (the main site's origin, swapped for the requesting site): every
   * connection goes to the upstream proxy, else to the main site, whatever the URL's host. That
   * host comes from a forwarded header the client chooses, and these calls carry the forwarder
   * secret and the caller's credentials: they must never reach another address.
   */
  dispatcher: Dispatcher
  /** calls to another origin, at its own address */
  foreign: Dispatcher
  /** `host` or `host:port` (or a bracketed IPv6 literal, `[::1]:port`) every site host resolves to */
  upstreamProxyHost?: string
}

export const proxyTarget = (spec: string): { host: string, port: number } => {
  const bracketed = spec.match(/^\[(.+)\](?::(\d+))?$/)
  if (bracketed) return { host: bracketed[1], port: bracketed[2] ? Number(bracketed[2]) : 80 }
  const i = spec.lastIndexOf(':')
  if (i === -1) return { host: spec, port: 80 }
  return { host: spec.slice(0, i), port: Number(spec.slice(i + 1)) }
}

/**
 * forwardProxy: an HTTP(S) forward proxy every call tunnels through (a local stdio server
 * behind nhi-proxy, for instance). The proxy resolves names itself, so no DNS interceptor:
 * pinning an address here would make the tunnel target an IP the proxy cannot match to a host.
 */
export function createDispatcher (options: { mainSiteUrl: string, upstreamProxyHost?: string, forwardProxy?: string, timeoutMs?: number }): SiteDispatcher {
  const timeout = options.timeoutMs ?? 30_000
  if (options.forwardProxy) {
    if (options.upstreamProxyHost) throw new Error('forwardProxy and upstreamProxyHost are exclusive')
    // stdio only: one site, the main one, never swapped for a forwarded host
    const dispatcher = new ProxyAgent({ uri: options.forwardProxy, connections: 8, headersTimeout: timeout, bodyTimeout: timeout })
    return { dispatcher, foreign: dispatcher }
  }
  const proxy = options.upstreamProxyHost ? proxyTarget(options.upstreamProxyHost) : undefined
  const main = new URL(options.mainSiteUrl)
  const target = proxy ?? { host: main.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(main.port) || (main.protocol === 'https:' ? 443 : 80) }

  // The pin is in the connector, not in a DNS interceptor: undici's dns interceptor lets an
  // IP-literal host through untouched, and a forwarded host may be one. The connector replaces
  // the address and port of every connection; the URL's host still names the site in the Host
  // header and the TLS server name, which the ingress routes on.
  // TODO: the target's addresses are resolved once for the process lifetime, as the dns interceptor
  // did before (maxTTL: Infinity); a changed address of the main site or proxy needs a restart.
  const connectToTarget = buildConnector({ timeout, allowH2: !proxy, lookup: onceLookup() } as buildConnector.BuildOptions)
  const dispatcher = new Agent({
    connections: 8,
    allowH2: !proxy,
    headersTimeout: timeout,
    bodyTimeout: timeout,
    connect: (opts, cb) => connectToTarget({ ...opts, hostname: target.host, port: String(target.port) }, cb)
  })
  const foreign = new Agent({ connections: 8, allowH2: true, headersTimeout: timeout, bodyTimeout: timeout })
    .compose(interceptors.dns({ maxTTL: Infinity }))
  return { dispatcher, foreign, upstreamProxyHost: options.upstreamProxyHost }
}

/** A `lookup` for net/tls.connect that asks the resolver once, then answers from that result. */
function onceLookup () {
  let addresses: Promise<dns.LookupAddress[]> | undefined
  return (hostname: string, opts: dns.LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => {
    // a failure is not kept: the next connection asks again
    addresses ??= dns.promises.lookup(hostname, { all: true }).catch(err => { addresses = undefined; throw err })
    addresses.then(list => {
      const matching = opts.family ? list.filter(a => a.family === opts.family) : list
      if (opts.all) cb(null, matching)
      else if (matching.length) cb(null, matching[0].address, matching[0].family)
      else cb(Object.assign(new Error(`no address of family ${opts.family} for ${hostname}`), { code: 'ENOTFOUND' }), '', 0)
    }, err => cb(err, '', 0))
  }
}

export function siteFetch (siteOrigin: string, options: SiteFetchOptions & { dispatcher: SiteDispatcher }): typeof fetch {
  const main = new URL(options.mainSiteUrl)
  const site = new URL(siteOrigin)
  const proxy = options.dispatcher.upstreamProxyHost ? proxyTarget(options.dispatcher.upstreamProxyHost) : undefined
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init)
    const url = new URL(req.url)
    const ours = url.origin === main.origin
    if (ours) {
      url.protocol = site.protocol
      // hostname/port explicitly, not `url.host = site.host`: the WHATWG URL host setter
      // leaves an existing port untouched when the new value carries none, so a portless
      // site.host would otherwise let the original (mainSiteUrl's) port leak through.
      url.hostname = site.hostname
      url.port = site.port
    }
    const headers = new Headers(req.headers)
    headers.set('user-agent', '@data-fair/mcp')
    if (ours) {
      headers.set('referer', `${siteOrigin}/mcp`)
      // the ingress keys its limits on the caller's forwarded IP, or on nothing for a caller acting for no address
      if (options.trustedForwarder) headers.set('x-trusted-forwarder', options.trustedForwarder)
      if (proxy) {
        // capture the site's host (with its port, if any) and scheme before the proxy hop
        // rewrites both, so X-Forwarded-Host/-Proto reflect what the caller actually reached
        const forwardedHost = url.host
        const forwardedProto = url.protocol.replace(':', '')
        url.protocol = 'http:'
        url.port = String(proxy.port)
        headers.set('x-forwarded-host', forwardedHost)
        headers.set('x-forwarded-proto', forwardedProto)
      }
    } else {
      // a foreign origin never sees the caller's credentials, IP or the forwarder secret:
      // the library merges the caller's headers into every tool call before siteFetch runs,
      // so a service document pointing a tool at some other host must not receive them.
      headers.delete('cookie')
      headers.delete('authorization')
      headers.delete('proxy-authorization')
      headers.delete('x-apikey')
      headers.delete('x-forwarded-for')
    }
    // A body goes on as a stream only with its length declared (a file upload, which openapi-mcp
    // sizes): a bare stream is sent chunked, and data-fair answers every write route with a 411.
    // Anything else (a tool's JSON body) is read whole, so it keeps its length.
    let body: ReadableStream | ArrayBuffer | undefined
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) body = headers.has('content-length') ? req.body : await req.arrayBuffer()
    return fetch(url, { method: req.method, headers, body, signal: req.signal, dispatcher: ours ? options.dispatcher.dispatcher : options.dispatcher.foreign, duplex: body instanceof ReadableStream ? 'half' : undefined } as RequestInit)
  }) as typeof fetch
}
