import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import pg from 'pg'
import { Store } from '../packages/api/src/store.ts'
import { admin, createSite, freshDb, sql, type Db } from './helpers.ts'
import type { Batch, TelemetryEvent } from '@agent-detection/shared'

let db: Db, key: string, pool: pg.Pool, store: Store
before(async () => {
  db = await freshDb()
  key = createSite(db.admin, { name: 'one', allowedOrigins: ['https://shop.example'], routing: 'path', routes: ['/'], excludedSelectors: [], retentionDays: 30 })
  pool = new pg.Pool({ connectionString: db.ingest })
  store = new Store(pool, 0)
})
after(async () => { await pool.end(); await db.drop() })

async function add(s: string, times: number[], over: Partial<Batch> = {}) {
  const e: TelemetryEvent[] = times.map((t) => ({ k: 'paste', t, tr: true, el: 'other' }))
  await store.addBatch((await store.site(key))!, { v: 1, k: key, s, p: randomUUID(), q: 0, o: 0, c: 'none', d: 0, e, ...over })
}

test('the ingest login can write events and read sites, and nothing else', async () => {
  await add(randomUUID(), [1])
  assert.equal((await sql(db.ingest, 'SELECT id FROM agentdet.sites')).length, 1)
  const denied = [
    'SELECT * FROM agentdet.events', 'SELECT count(*) FROM agentdet.events', 'SELECT * FROM agentdet.sessions', 'SELECT * FROM agentdet.batches', 'SELECT * FROM agentdet.window_event_counts',
    'SELECT * FROM agentdet.runs', 'SELECT visitor FROM agentdet.runs', 'SELECT * FROM agentdet.session_runs', 'SELECT * FROM agentdet.schema_migrations',
    'DELETE FROM agentdet.events', "UPDATE agentdet.events SET kind = 'paste'", 'UPDATE agentdet.sites SET enabled = false', "INSERT INTO agentdet.session_runs VALUES (gen_random_uuid(), 1)",
    'INSERT INTO agentdet.sessions (id, site_id) VALUES (gen_random_uuid(), 1) RETURNING id', 'CREATE TABLE agentdet.sneaky ()', 'CREATE TABLE public.sneaky ()', 'SET ROLE agentdet_admin'
  ]
  for (const q of denied) await assert.rejects(sql(db.ingest, q), (e: { code?: string }) => e.code === '42501', q)
})

test('the admin login can read labels and events', async () => {
  for (const t of ['events', 'runs', 'session_runs', 'window_event_counts']) await sql(db.admin, `SELECT * FROM agentdet.${t}`)
})

test('claim_run is not open to everyone', async () => {
  const [r] = await sql(db.owner, "SELECT has_function_privilege('public', 'agentdet.claim_run(integer,uuid,bytea)', 'EXECUTE') AS p")
  assert.equal(r.p, false)
  await assert.rejects(sql(db.admin, "SELECT agentdet.claim_run(1, gen_random_uuid(), '\\x00')"), { code: '42501' })
})

test('5, 15 and 30 second windows add up from the same 5 second blocks', async () => {
  const s = randomUUID()
  await add(s, [0, 4999.9, 5000, 14999.9])
  await add(s, [100], { o: 14900 }) // second page: session time 15000
  await add(s, [0], { o: 31000 })
  const rows = await sql(db.admin, 'SELECT window_seconds AS w, window_index AS i, event_count::int AS n FROM agentdet.window_event_counts WHERE session_id = $1 ORDER BY 1, 2', [s])
  assert.deepEqual(rows.map((r) => [r.w, r.i, r.n]), [[5, 0, 2], [5, 1, 1], [5, 2, 1], [5, 3, 1], [5, 6, 1], [15, 0, 4], [15, 1, 1], [15, 2, 1], [30, 0, 5], [30, 1, 1]])
})

test('labels are refused if they are not in the agreed form', async () => {
  const run = (...a: string[]) => () => admin(db.admin, 'create-run', '--site', key, '--task', 'buy-backpack', ...a)
  assert.throws(run('--visitor', 'robot'))
  assert.throws(run('--visitor', 'agent')) // no agent name
  assert.throws(run('--visitor', 'human', '--agent', 'x'))
  assert.throws(run('--visitor', 'human', '--participant', 'Ada Obi'))
  assert.throws(run('--visitor', 'human', '--task', 'free text here'))
})

test('no label column or value is reachable from the event tables', async () => {
  const cols = (await sql(db.owner, "SELECT column_name AS c FROM information_schema.columns WHERE table_name IN ('sessions','batches','events')")).map((r) => r.c)
  for (const c of cols) assert.doesNotMatch(c, /run|visitor|agent|task|participant|label|ip|user_agent/, c)
})

test('purge deletes only what is older than retention_days; delete-session deletes one', async () => {
  const [old, edge, gone] = [randomUUID(), randomUUID(), randomUUID()]
  for (const s of [old, edge, gone]) await add(s, [1, 2])
  const label = async (s: string) => {
    const code = admin(db.admin, 'create-run', '--site', key, '--visitor', 'human', '--task', 'buy-backpack').split('=')[1]!
    await sql(db.ingest, 'SELECT agentdet.claim_run(1, $1, $2)', [s, createHash('sha256').update(code).digest()])
  }
  for (const s of [old, edge, gone]) await label(s)
  await sql(db.owner, "UPDATE agentdet.sessions SET first_seen_at = now() - interval '31 days' WHERE id = $1", [old])
  await sql(db.owner, "UPDATE agentdet.sessions SET first_seen_at = now() - interval '29 days' WHERE id = $1", [edge])
  await sql(db.owner, "UPDATE agentdet.runs SET created_at = now() - interval '31 days' WHERE id IN (SELECT run_id FROM agentdet.session_runs WHERE session_id = ANY($1))", [[old, edge]])

  assert.equal(admin(db.admin, 'purge'), 'Deleted 1 sessions and 1 runs')
  const left = async (s: string) => (await sql(db.admin, 'SELECT (SELECT count(*) FROM agentdet.events WHERE session_id = $1)::int e, (SELECT count(*) FROM agentdet.session_runs WHERE session_id = $1)::int l', [s]))[0]
  assert.deepEqual(await left(old), { e: 0, l: 0 })
  assert.deepEqual(await left(edge), { e: 2, l: 1 })
  assert.equal(admin(db.admin, 'delete-session', gone), 'Deleted 1 session')
  assert.deepEqual(await left(gone), { e: 0, l: 0 })
  assert.throws(() => admin(db.admin, 'delete-session', gone), /No such session/)
})
