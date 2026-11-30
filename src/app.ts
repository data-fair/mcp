import express, { type Request, type Response, type NextFunction } from 'express'
import { readFileSync } from 'node:fs'
import { createSiteMiddleware, errorHandler, assertReqInternal, reqSitePathSafe, session, markScopeChecked, createPingHandler, createStatusHandler } from '@data-fair/lib-express'
import { createMcpHttpHandler } from '@data-fair/openapi-mcp/adapters/mcp'
import type { ToolSet } from '@data-fair/openapi-mcp'
import { toNodeHandler } from '@modelcontextprotocol/node'
import config from '#config'
import { requestContext, siteOriginOf } from './context.ts'
import { linksOnSite } from './site-links.ts'
import { aiCatalogDocument } from './ai-catalog.ts'
import { homePage, homePageCsp, negotiateLocale } from './home-page.ts'
import { composeSkills } from './compose-skills.ts'
import type { RegistrySkills } from './registry.ts'
import { accountOf, credentials, MCP_PATH, scopesOf } from './scopes.ts'
import { protectedResourceMetadata, resourceMetadataRoute, resourceMetadataUrl, scopesSupported } from './oauth-discovery.ts'
import type { Platform } from './platform.ts'
import type { SiteDispatcher } from './site-fetch.ts'

const version: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
// written by CI in the image's last layer (a staging build lists its pull requests); data-fair's services page reads it
let buildInfo: Record<string, unknown> = { version: process.env.NODE_ENV ?? 'development' }
if (process.env.NODE_ENV === 'production') {
  try {
    buildInfo = JSON.parse(readFileSync(new URL('../BUILD.json', import.meta.url), 'utf8'))
  } catch {
    buildInfo = { version: 'unknown (built without CI)' }
  }
}
const cacheable = (res: Response) => res.set({ 'Cache-Control': 'public, max-age=300', Vary: 'X-Forwarded-Host' })
const headersOf = (req: Request) => new Headers(Object.entries(req.headers).flatMap(([k, v]) => v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : v] as [string, string]]))
const siteOf = (req: Request) => siteOriginOf(headersOf(req), config.mainSiteUrl!)

/**
 * issuerOf: the SD issuer of a site, undefined when it offers no OAuth (src/oauth-discovery.ts).
 * registry: the skills of the registry, served on the platform server only.
 */
export function createApp (platform: Platform, dispatcher: SiteDispatcher, issuerOf: (siteOrigin: string) => Promise<string | undefined>, registry?: RegistrySkills) {
  const app = express()
  app.set('query parser', 'simple')
  app.set('json spaces', 2)

  app.use(createSiteMiddleware('mcp-server'))

  // Published servers (parity: our agents reach them like any other client), with no rate limiting
  // of its own: nginx limits callers on the way in and data-fair every tool call it serves, by user or
  // by the IP forwarded here; only the geocoder, which calls IGN, is limited (data-fair
  // docs/architecture/agent-rate-limiting.md).

  // CORS for browser-based MCP clients, on the MCP routes only.
  const cors = (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, x-apiKey, Authorization, Mcp-Session-Id')
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type, WWW-Authenticate')
    if (req.method === 'OPTIONS') { res.status(204).end(); return }
    next()
  }

  const context = requestContext({ config, dispatcher })
  const options = { context }
  // file links follow the requesting site, like every upstream call (src/site-links.ts)
  // the MCP handler passes the fetch Request (globalThis.Request), not Express's `Request` imported above
  const onSite = (request: globalThis.Request | undefined) => (toolSet: ToolSet) => linksOnSite(toolSet, siteOriginOf(request, config.mainSiteUrl!), config.mainSiteUrl!)
  // the scopes the credentials middleware verified: scopesOf is only read behind credentials(...)
  const main = createMcpHttpHandler(async (request) => onSite(request)(composeSkills(platform.platform(scopesOf(request)), registry ? await registry.skillsFor(accountOf(request)) : [])), { name: 'datafair-mcp-server', version }, options)
  const datasets = createMcpHttpHandler((request) => onSite(request)(platform.datasets(scopesOf(request))), { name: 'datafair-datasets-mcp-server', version }, options)
  platform.onChange(() => { for (const h of [main, datasets]) { h.notify.toolsChanged(); h.notify.resourcesChanged() } })

  // OAuth discovery for the platform server, on issuer sites; a site with a path prefix is not
  // one the server can name (its URLs are origins), so it offers none
  const issuerOfReq = async (req: Request) => reqSitePathSafe(req) ? undefined : await issuerOf(siteOf(req))
  const resourceMetadata = async (req: Request) => (await issuerOfReq(req)) ? resourceMetadataUrl(siteOf(req)) : undefined
  let scopes: string[] | undefined
  platform.onChange(() => { scopes = undefined })
  app.options(resourceMetadataRoute, cors)
  app.get(resourceMetadataRoute, cors, async (req, res) => {
    const issuer = await issuerOfReq(req)
    if (!issuer) { res.status(404).type('text').send('no OAuth access on this site'); return }
    scopes ??= scopesSupported(platform.platform(undefined))
    cacheable(res)
    res.json(protectedResourceMetadata({ siteOrigin: siteOf(req), issuer, scopes }))
  })

  const mainSiteUrl = config.mainSiteUrl!
  app.all('/mcp', cors, credentials({ required: true, mainSiteUrl, resourceMetadata }), toNodeHandler(main))
  app.all('/datasets/mcp', cors, credentials({ required: false, mainSiteUrl }), toNodeHandler(datasets))

  app.get('/ai-catalog.json', (req, res) => {
    cacheable(res)
    res.set('Access-Control-Allow-Origin', '*')
    res.type('application/ai-catalog+json')
    res.send(JSON.stringify(aiCatalogDocument({ siteOrigin: siteOf(req), version }), null, 2))
  })
  // the home page: the servers' URLs on this site and how to connect, OAuth or API key
  app.get('/', async (req, res) => {
    const oauth = !!(await issuerOfReq(req))
    const locale = negotiateLocale(req.headers['accept-language'], config.locale)
    res.set({ 'Cache-Control': 'public, max-age=300', Vary: 'X-Forwarded-Host, Accept-Language', 'Content-Security-Policy': homePageCsp, 'X-Content-Type-Options': 'nosniff' })
    res.type('html').send(homePage({ serverUrl: siteOf(req) + reqSitePathSafe(req) + MCP_PATH, oauth, locale, version }))
  })
  app.get('/api/admin/info', async (req, res) => {
    // a super admin's cookie session; no tool scope applies to this route
    markScopeChecked(req)
    await session.reqAdminMode(req)
    res.json(buildInfo)
  })
  // no dependency of its own: the platform and the registry it relays are other services (see /status)
  app.get('/api/ping', createPingHandler(() => []))
  app.get('/api/admin/status', async (req, res, next) => {
    markScopeChecked(req)
    await session.reqAdminMode(req)
    next()
  }, createStatusHandler(() => []))
  app.get('/status', (req, res) => {
    assertReqInternal(req)
    res.json({ mainSiteUrl: config.mainSiteUrl, ...platform.status(), extraTools: config.extraTools, ...(registry && { registry: registry.status() }) })
  })

  app.use(errorHandler)
  return app
}
