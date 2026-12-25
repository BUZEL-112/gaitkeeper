import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { after, before, test } from 'node:test'
import Fastify from 'fastify'
import pg from 'pg'
import { buildApp } from '../packages/api/src/app.ts'
import { admin, createSite, findMarkers, freshDb, sleep, sql, startApi, type Api, type Db } from './helpers.ts'

const ORIGIN = 'https://shop.example'
let db: Db, api: Api, key: string, otherKey: string

before(async () => {
  db = await freshDb()
  key = createSite(db.admin, { name: 'one', allowedOrigins: [ORIGIN], routing: 'path', routes: ['/', '/item/:id'], excludedSelectors: ['.x'] })
  otherKey = createSite(db.admin, { name: 'two', allowedOrigins: ['https://two.example'], routing: 'path', routes: ['/'], excludedSelectors: [] })
  api = await startApi(db.ingest)
})
after(async () => { await api.stop(); await db.drop() })

const move = (over: object = {}) => ({ k: 'move', t: 12.3, tr: true, el: 'other', x: 1, y: 2.5, pt: 'mouse', ...over })
const batch = (over: object = {}) => ({ v: 1, k: key, s: randomUUID(), p: randomUUID(), q: 0, o: 0, c: 'none', d: 0, e: [move()], ...over })

async function post(body: unknown, headers: Record<string, string> = {}, path = '/v1/events') {
  const res = await fetch(api.url + path, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'text/plain', origin: ORIGIN, ...headers }
  })
  return { status: res.status, text: await res.text(), headers: res.headers }
}
const counts = async () => (await sql(db.owner, 'SELECT (SELECT count(*) FROM agentdet.events)::int e, (SELECT count(*) FROM agentdet.batches)::int b, (SELECT count(*) FROM agentdet.sessions)::int s'))[0]

test('health, script and config', async () => {
  assert.deepEqual(await (await fetch(`${api.url}/healthz`)).json(), { ok: true })
  const js = await fetch(`${api.url}/v1/t.js`)
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type')!, /javascript/)
  const cfg = await fetch(`${api.url}/v1/config/${key}`, { headers: { origin: ORIGIN } })
  assert.deepEqual(await cfg.json(), { v: 1, sampleRate: 1, routing: 'path', routes: ['/', '/item/:id'], excludedSelectors: ['.x'] })
  assert.equal(cfg.headers.get('access-control-allow-origin'), ORIGIN)
  assert.equal((await fetch(`${api.url}/v1/config/${key}`, { headers: { origin: 'https://evil.example' } })).status, 403)
  assert.equal((await fetch(`${api.url}/v1/config/pk_${'a'.repeat(24)}`)).status, 404)
})

test('a good batch of every event type is stored in typed columns', async () => {
  const touch = { tr: true, el: 'button', x: 5, y: 6, tc: 1 }
  const e = [
    move(), { ...move({ k: 'down' }), b: 0 }, { ...move({ k: 'up', pt: 'pen' }), b: 2 },
    { k: 'scroll', t: 20, tr: true, el: 'page', x: 0, y: 100.5, sc: 'window' }, { k: 'scrollend', t: 21, tr: true, el: 'page', x: 0, y: 100, sc: 'element', fb: true },
    { k: 'keydown', t: 22, tr: true, el: 'text_input', kc: 'delete', rp: false, pn: 1 }, { k: 'keyup', t: 23, tr: false, el: 'text_input', kc: 'other', pn: 1 },
    { k: 'input', t: 24, tr: true, el: 'textarea', it: 'insertText' }, { k: 'change', t: 25, tr: true, el: 'select' }, { k: 'paste', t: 26, tr: true, el: 'editable' },
    { k: 'touchstart', t: 27, ...touch, rx: 11.5, ry: 12, fc: 0.123 }, { k: 'touchmove', t: 28, ...touch }, { k: 'touchend', t: 29, ...touch, tc: 0 }, { k: 'touchcancel', t: 30, ...touch },
    { k: 'visible', t: 31, tr: true, el: 'page' }, { k: 'click', t: 31.5, tr: false, el: 'link' }, { k: 'hidden', t: 32, tr: true, el: 'page' },
    { k: 'view', t: 33, el: 'page', rt: '/item/:id' }, { k: 'view', t: 34, tr: true, el: 'page', rt: 'other' }
  ]
  const b = batch({ e, o: 7000 })
  const res = await post(b)
  assert.equal(res.status, 204, res.text)
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN)
  assert.equal(res.headers.get('access-control-allow-credentials'), null)
  const rows = await sql(db.owner, 'SELECT * FROM agentdet.events WHERE session_id = $1 ORDER BY i', [b.s])
  assert.equal(rows.length, e.length)
  assert.deepEqual(new Set(rows.map((r) => r.kind)).size, 18)
  assert.equal(rows[0].t_session_ms, 7012.3)
  assert.equal(rows[0].window_5s, 1)
  const plain = rows[11] // touchmove without size or force
  assert.deepEqual([plain.touch_rx, plain.touch_ry, plain.touch_force, plain.button, plain.key_class], [null, null, null, null, null])
  for (const r of rows) for (const v of Object.values(r)) assert.notEqual(v, -1)
})

test('the same batch sent again, even at the same moment, is stored once', async () => {
  const b = batch({ e: [move(), move()] })
  const before = await counts()
  const all = await Promise.all(Array.from({ length: 8 }, () => post(b)))
  assert.ok(all.every((r) => r.status === 204))
  assert.equal((await post({ ...b, e: [move({ x: 99 })] })).status, 204) // same number, different content: ignored
  const now = await counts()
  assert.deepEqual([now.e - before.e, now.b - before.b, now.s - before.s], [2, 1, 1])
})

test('anything not on the allowlist rejects the whole batch, stores nothing and is not repeated back', async () => {
  const M = 'mk' + randomBytes(8).toString('hex')
  const input = { k: 'input', t: 1, tr: true, el: 'text_input', it: 'insertText' }
  const bad: Record<string, unknown> = {
    'unknown event field': batch({ e: [move(), move({ value: M })] }),
    'unknown batch field': batch({ note: M }),
    'field of another event type': batch({ e: [move({ kc: 'other' })] }),
    'prototype field': JSON.stringify(batch()).replace('"v":1', `"v":1,"__proto__":{"a":"${M}"}`),
    'click with a position': batch({ e: [{ k: 'click', t: 1, tr: true, el: 'button', x: 1, y: 2 }] }),
    'click with a button number': batch({ e: [{ k: 'click', t: 1, tr: true, el: 'button', b: 0 }] }),
    'click with text': batch({ e: [{ k: 'click', t: 1, tr: true, el: 'button', text: M }] }),
    'click without trusted': batch({ e: [{ k: 'click', t: 1, el: 'button' }] }),
    'bad event type': batch({ e: [move({ k: M })] }),
    'inherited name as event type': batch({ e: [{ k: 'constructor', t: 1, tr: true, el: 'other' }] }),
    'bad element': batch({ e: [move({ el: M })] }),
    'bad input type': batch({ e: [{ ...input, it: M }] }),
    'typed text field': batch({ e: [{ ...input, data: M }] }),
    'key field': batch({ e: [{ k: 'keydown', t: 1, tr: true, el: 'text_input', kc: 'a', rp: false, pn: 1 }] }),
    'route not on the list': batch({ e: [{ k: 'view', t: 1, el: 'page', rt: `/item/${M}` }] }),
    'number sent as text': batch({ e: [move({ x: M })] }),
    'missing field': batch({ e: [{ k: 'move', t: 1, tr: true, el: 'other', x: 1, y: 1 }] }),
    'null instead of left out': batch({ e: [move({ x: null })] }),
    'too precise time': batch({ e: [move({ t: 1.23456 })] }),
    'negative time': batch({ e: [move({ t: -1 })] }),
    'huge number': batch({ e: [move({ x: 1e300 })] }),
    'session is not a UUID': batch({ s: M }),
    'no events': batch({ e: [] }),
    'events not a list': batch({ e: { 0: move() } }),
    'too many events': batch({ e: Array.from({ length: 101 }, () => ({ k: 'paste', t: 1, tr: true, el: 'other' })) }),
    'wrong version': batch({ v: 2 }),
    'not JSON': `{"k":"${key}", ${M}`,
    'JSON list': [batch()],
    'JSON null': 'null'
  }
  const before = await counts()
  for (const [name, body] of Object.entries(bad)) {
    const res = await post(body)
    assert.equal(res.status, 400, name)
    assert.equal(res.text, '{"error":"bad_request"}', name)
  }
  assert.deepEqual(await counts(), before)
  assert.deepEqual(findMarkers({ logs: api.logs(), db: db.dump() }, [M]), [])
})

test('too large, wrong type, wrong origin, wrong key', async () => {
  const before = await counts()
  const big = await post(JSON.stringify(batch()) + ' '.repeat(64 * 1024))
  assert.deepEqual([big.status, big.text], [413, '{"error":"too_large"}'])
  assert.equal((await post(batch(), { 'content-type': 'application/json' })).status, 415)
  assert.equal((await post(batch(), { origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(batch(), { origin: 'null' })).status, 403)
  assert.equal((await post(batch(), { origin: `${ORIGIN}.evil.example` })).status, 403)
  const noOrigin = await fetch(`${api.url}/v1/events`, { method: 'POST', body: JSON.stringify(batch()), headers: { 'content-type': 'text/plain' } })
  assert.equal(noOrigin.status, 403)
  assert.equal((await post(batch({ k: `pk_${'z'.repeat(24)}` }))).status, 403)
  assert.equal((await post(batch({ k: 'free text' }))).status, 400)
  assert.equal((await post(batch({ k: otherKey }))).status, 403) // real key, but another site's origin
  assert.deepEqual(await counts(), before)
})

test('a session cannot be written to from another site', async () => {
  const b = batch()
  assert.equal((await post(b)).status, 204)
  const res = await post({ ...b, k: otherKey, p: randomUUID() }, { origin: 'https://two.example' })
  assert.deepEqual([res.status, res.text], [409, '{"error":"conflict"}'])
})

test('unknown and malformed addresses are not repeated back', async () => {
  for (const [path, status] of [['/nope-MARKER', 404], ['/v1/config/MARKER', 404], ['/v1/config/%zzMARKER', 400]] as const) {
    const res = await fetch(api.url + path)
    assert.equal(res.status, status)
    assert.ok(!(await res.text()).includes('MARKER'), path)
  }
})

test('address, user agent and headers are in neither the logs nor the database', async () => {
  // Every 127.x.y.z address is this machine, so the visitor can have a recognisable one.
  const MARKS = { ip: '127.83.91.77', forwarded: '203.0.113.77', ua: 'UaMarker' + randomBytes(6).toString('hex'), header: 'HdrMarker' + randomBytes(6).toString('hex') }
  const from = (port: number, method: string, path: string, body?: string) => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, localAddress: MARKS.ip,
      headers: { origin: ORIGIN, 'content-type': 'text/plain', 'user-agent': MARKS.ua, 'x-forwarded-for': MARKS.forwarded, cookie: `c=${MARKS.header}`, referer: `${ORIGIN}/${MARKS.header}` } },
    (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)) })
    req.on('error', reject)
    req.end(body)
  })
  const all = Object.values(MARKS)

  // Control: the same requests against Fastify's normal logging. The search must find the address there.
  let noisy = ''
  const control = Fastify({ logger: { stream: { write: (l: string) => { noisy += l } } } })
  control.get('/', async () => 'ok')
  await control.listen({ port: 0, host: '127.0.0.1' })
  await from((control.server.address() as { port: number }).port, 'GET', '/')
  await control.close()
  assert.ok(findMarkers({ noisy }, [MARKS.ip]).length === 1, 'control: default logging should contain the address')

  assert.equal(await from(api.port, 'POST', '/v1/events', JSON.stringify(batch())), 204)
  assert.equal(await from(api.port, 'POST', '/v1/events', '{'), 400)
  assert.equal(await from(api.port, 'GET', `/v1/config/${key}`), 200)
  assert.equal(await from(api.port, 'GET', '/missing'), 404)
  await sleep(100)
  assert.deepEqual(findMarkers({ logs: api.logs(), db: db.dump() }, all), [])
  assert.match(api.logs(), /^\S+ listening on port \d+\n$/) // the whole log
})

test('a database failure is logged as a code only', async () => {
  await sql(db.owner, 'ALTER TABLE agentdet.events RENAME TO events_gone')
  try {
    const res = await post(batch())
    assert.deepEqual([res.status, res.text], [503, '{"error":"unavailable"}'])
    assert.match(api.logs().trim().split('\n').at(-1)!, /^\S+ error 42P01$/)
  } finally { await sql(db.owner, 'ALTER TABLE agentdet.events_gone RENAME TO events') }
})

test('rate limits, volume cap, switched-off site and trusted proxies', async () => {
  const pool = new pg.Pool({ connectionString: db.ingest })
  const send = (app: ReturnType<typeof buildApp>, body: object, ip = '198.51.100.1', extra = {}) =>
    app.inject({ method: 'POST', url: '/v1/events', remoteAddress: ip, headers: { origin: ORIGIN, 'content-type': 'text/plain', ...extra }, payload: JSON.stringify(body) }).then((r) => r.statusCode)
  const make = (limits: object, more = {}) => buildApp({ pool, script: '', siteCacheMs: 0, limits, ...more })
  try {
    const perIp = make({ perIpPerMinute: 2 })
    assert.deepEqual([await send(perIp, batch()), await send(perIp, batch()), await send(perIp, batch()), await send(perIp, batch(), '198.51.100.2')], [204, 204, 429, 204])

    const xff = (n: number) => ({ 'x-forwarded-for': `203.0.113.${n}` })
    const direct = make({ perIpPerMinute: 1 }) // default: header ignored, so changing it does not help
    assert.deepEqual([await send(direct, batch(), undefined, xff(1)), await send(direct, batch(), undefined, xff(2))], [204, 429])
    const proxied = make({ perIpPerMinute: 1 }, { trustedProxies: ['198.51.100.1'] })
    assert.deepEqual([await send(proxied, batch(), undefined, xff(1)), await send(proxied, batch(), undefined, xff(2)), await send(proxied, batch(), undefined, xff(1))], [204, 204, 429])

    const perSite = make({ perSitePerMinute: 1 })
    assert.deepEqual([await send(perSite, batch(), '198.51.100.3'), await send(perSite, batch(), '198.51.100.4')], [204, 429])
    const s = randomUUID()
    const perSession = make({ perSessionPerMinute: 1 })
    assert.deepEqual([await send(perSession, batch({ s })), await send(perSession, batch({ s })), await send(perSession, batch())], [204, 429, 204])
    const volume = make({ eventsPerSession: 3 })
    const two = { s: randomUUID(), e: [move(), move()] }
    assert.deepEqual([await send(volume, batch(two)), await send(volume, batch(two))], [204, 403])

    await sql(db.admin, 'UPDATE agentdet.sites SET enabled = false WHERE public_key = $1', [key])
    assert.equal(await send(make({}), batch()), 403)
  } finally {
    await sql(db.admin, 'UPDATE agentdet.sites SET enabled = true WHERE public_key = $1', [key])
    await pool.end()
  }
})

test('test-run links: one session each, no hint in any answer, expiry', async () => {
  const link = (...a: string[]) => admin(db.admin, 'create-run', '--site', key, ...a)
  const code = (url: string) => { assert.match(url, /^https:\/\/shop\.example\/\?run=[A-Za-z0-9_-]{22}$/); return url.split('=')[1]! }
  const human = code(link('--visitor', 'human', '--task', 'buy-backpack', '--participant', 'P001'))
  const agent = code(link('--visitor', 'agent', '--agent', 'example-agent', '--task', 'buy-backpack'))
  const expired = code(link('--visitor', 'human', '--task', 'buy-backpack'))
  await sql(db.admin, "UPDATE agentdet.runs SET expires_at = now() - interval '1 second' WHERE participant_code IS NULL AND visitor = 'human'")

  const [s1, s2, s3, s4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const claim = (s: string, c: string) => post({ v: 1, k: key, s, c }, {}, '/v1/run')
  const answers = [await claim(s1, human), await claim(s2, agent), await claim(s3, expired), await claim(s4, randomBytes(16).toString('base64url')), await claim(s4, human)]
  const shape = (r: Awaited<ReturnType<typeof post>>) => { const h = Object.fromEntries(r.headers); delete h.date; return JSON.stringify([r.status, r.text, h]) }
  assert.equal(new Set(answers.map(shape)).size, 1)
  assert.equal(answers[0]!.status, 204)
  assert.equal((await claim(s1, 'free text')).status, 400)

  const rows = await sql(db.admin, 'SELECT l.session_id AS s, r.visitor, r.agent_name AS a FROM agentdet.session_runs l JOIN agentdet.runs r ON r.id = l.run_id ORDER BY r.id')
  assert.deepEqual(rows, [{ s: s1, visitor: 'human', a: null }, { s: s2, visitor: 'agent', a: 'example-agent' }])
  // Codes are kept only as hashes.
  assert.deepEqual(findMarkers({ db: db.dump(), logs: api.logs() }, [human, agent, expired]), [])
})
