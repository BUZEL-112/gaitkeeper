import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import type pg from 'pg'
import { MAX_BODY_BYTES, SITE_KEY_RE, type SiteConfig } from '@agent-detection/shared'
import { DEFAULT_LIMITS, Limiter, type Limits } from './limits.ts'
import { Store, type Site } from './store.ts'
import { isBatch, isRunClaim, siteKeyOf } from './validate.ts'

export interface AppOptions {
  pool: pg.Pool
  script: string
  /** Addresses or ranges of your own reverse proxies. Off by default: X-Forwarded-For is ignored. */
  trustedProxies?: string[]
  limits?: Partial<Limits>
  siteCacheMs?: number
  /** Receives fixed codes only. Never give it a request, a body or an error message. */
  log?: (code: string) => void
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const log = opts.log ?? (() => {})
  const store = new Store(opts.pool, opts.siteCacheMs)
  const limiter = new Limiter({ ...DEFAULT_LIMITS, ...opts.limits })

  const fail = (reply: FastifyReply, status: number, error: string) => reply.code(status).send({ error })

  // logger: false because Fastify's request log contains the visitor's address and the full URL.
  const app = Fastify({
    logger: false, bodyLimit: MAX_BODY_BYTES, trustProxy: opts.trustedProxies ?? false,
    // The default reply to an undecodable URL repeats the URL.
    frameworkErrors: (_err, _req, reply: FastifyReply) => { void fail(reply, 400, 'bad_request') }
  })

  // Bodies arrive as text/plain so the browser does not need a CORS preflight. Everything else is refused (415).
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => done(null, body))

  app.setNotFoundHandler((_req, reply) => fail(reply, 404, 'not_found'))
  app.setErrorHandler((err: { statusCode?: number; code?: string }, _req, reply) => {
    const status = err.statusCode
    if (status !== undefined && status >= 400 && status < 500) {
      return fail(reply, status, status === 413 ? 'too_large' : status === 415 ? 'unsupported_media_type' : 'bad_request')
    }
    if (err.code === '23503') return fail(reply, 409, 'conflict') // session id already belongs to another site
    log(`error ${/^[0-9A-Z_]{1,40}$/.test(err.code ?? '') ? err.code : 'unknown'}`)
    return fail(reply, 503, 'unavailable')
  })

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin')
    if (req.routeOptions.url !== '/healthz' && !limiter.ip(req.ip)) return fail(reply, 429, 'rate_limited')
  })

  /** Origin must be on the site's list. This keeps other web pages out; it does not stop a program that fakes the header. */
  const allowOrigin = (req: FastifyRequest, reply: FastifyReply, site: Site): boolean => {
    const origin = req.headers.origin
    reply.header('Vary', 'Origin')
    if (origin === undefined || !site.origins.has(origin)) return false
    reply.header('Access-Control-Allow-Origin', origin)
    return true
  }

  /** Shared first half of both POST routes: parse, find the site, check Origin. Replies itself and returns null on failure. */
  const open = async (req: FastifyRequest, reply: FastifyReply): Promise<{ body: unknown; site: Site } | null> => {
    let body: unknown
    try { body = JSON.parse(req.body as string) } catch { fail(reply, 400, 'bad_request'); return null }
    const key = siteKeyOf(body)
    if (!key) { fail(reply, 400, 'bad_request'); return null }
    const site = await store.site(key)
    if (!site) { fail(reply, 403, 'forbidden'); return null }
    if (!allowOrigin(req, reply, site)) { fail(reply, 403, 'forbidden'); return null }
    if (!limiter.site(site.id)) { fail(reply, 429, 'rate_limited'); return null }
    return { body, site }
  }

  app.get('/healthz', async (_req, reply) => {
    await store.ping()
    return reply.send({ ok: true })
  })

  app.get('/v1/t.js', async (_req, reply) =>
    reply.header('Content-Type', 'text/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').send(opts.script))

  app.get<{ Params: { key: string } }>('/v1/config/:key', async (req, reply) => {
    const site = SITE_KEY_RE.test(req.params.key) ? await store.site(req.params.key) : null
    if (!site) return fail(reply, 404, 'not_found')
    // Same-origin GETs carry no Origin header. The settings are public, so that is fine here.
    if (!allowOrigin(req, reply, site) && req.headers.origin !== undefined) return fail(reply, 403, 'forbidden')
    const config: SiteConfig = {
      v: 1, sampleRate: site.sampleRate, routing: site.routing, routes: [...site.routes], excludedSelectors: site.excludedSelectors
    }
    return reply.header('Cache-Control', 'public, max-age=60').send(config)
  })

  app.post('/v1/events', async (req, reply) => {
    const opened = await open(req, reply)
    if (!opened) return reply
    const { body, site } = opened
    if (!isBatch(body, site.routes)) return fail(reply, 400, 'bad_request')
    if (!limiter.session(body.s)) return fail(reply, 429, 'rate_limited')
    if (!limiter.events(body.s, body.e.length)) return fail(reply, 403, 'session_full')
    await store.addBatch(site, body)
    return reply.code(204).send()
  })

  // Always 204 for a well-formed claim, whatever the code turns out to be.
  app.post('/v1/run', async (req, reply) => {
    const opened = await open(req, reply)
    if (!opened) return reply
    if (!isRunClaim(opened.body)) return fail(reply, 400, 'bad_request')
    if (!limiter.session(opened.body.s)) return fail(reply, 429, 'rate_limited')
    await store.claimRun(opened.site, opened.body)
    return reply.code(204).send()
  })

  return app
}
