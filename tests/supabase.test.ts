// What a Supabase project adds: an owner that is not a superuser, web API roles, passwords through a pooler, and its own CA.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createSecureContext, TLSSocket } from 'node:tls'
import pg from 'pg'
import { dbConfig } from '../packages/api/src/db.ts'
import { asSuper, createSite, freshDb, OWNER, ROOT, sql, WEB_ROLES, type Db } from './helpers.ts'

let db: Db
before(async () => {
  db = await freshDb()
  createSite(db.admin, { name: 'one', allowedOrigins: ['https://shop.example'], routing: 'path', routes: ['/'], excludedSelectors: [] })
})
after(async () => { await db.drop() })

/** Runs a query as a role that cannot log in, the way Supabase's web API does. */
async function as(role: string, query: string) {
  const c = new pg.Client({ connectionString: asSuper(db.owner) })
  await c.connect()
  try { await c.query(`SET ROLE ${role}`); return (await c.query(query)).rows } finally { await c.end() }
}

test('the migrations ran as an owner without superuser rights, and put nothing in "public"', async () => {
  const [o] = await sql(db.owner, 'SELECT rolname, rolsuper FROM pg_roles WHERE rolname = current_user')
  assert.deepEqual(o, { rolname: OWNER, rolsuper: false })
  const inPublic = await sql(db.owner, "SELECT relname AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace UNION ALL SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace UNION ALL SELECT typname FROM pg_type WHERE typnamespace = 'public'::regnamespace")
  assert.deepEqual(inPublic, [])
})

test('anon, authenticated and service_role can use nothing, even in a project that gives them everything new', async () => {
  // Control: in this database those roles do get rights on whatever the owner creates.
  await sql(db.owner, 'CREATE SCHEMA control')
  await sql(db.owner, 'CREATE TABLE control.t AS SELECT 1 AS a')
  for (const r of WEB_ROLES) assert.deepEqual(await as(r, 'SELECT * FROM control.t'), [{ a: 1 }], r)

  const relations = (await sql(db.owner, "SELECT relname AS n FROM pg_class WHERE relnamespace = 'agentdet'::regnamespace AND relkind IN ('r','v')")).map((r) => r.n)
  assert.ok(relations.length === 8, relations.join())
  for (const r of WEB_ROLES) {
    for (const t of relations) await assert.rejects(as(r, `SELECT * FROM agentdet.${t}`), { code: '42501' }, `${r} ${t}`)
    await assert.rejects(as(r, "SELECT agentdet.claim_run(1, gen_random_uuid(), '\\x00')"), { code: '42501' })
    const [p] = await sql(db.owner, `SELECT has_schema_privilege($1, 'agentdet', 'USAGE') OR has_schema_privilege($1, 'agentdet', 'CREATE')
      OR has_function_privilege($1, 'agentdet.claim_run(integer,uuid,bytea)', 'EXECUTE')
      OR (SELECT bool_or(has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) FROM pg_class c WHERE relnamespace = 'agentdet'::regnamespace AND relkind IN ('r','v')) AS any`, [r])
    assert.equal(p.any, false, r)
  }
})

test('row security is a second barrier: a mistaken grant still shows no rows', async () => {
  assert.equal((await sql(db.admin, 'SELECT * FROM agentdet.sites')).length, 1)
  const tables = await sql(db.owner, "SELECT relname FROM pg_class WHERE relnamespace = 'agentdet'::regnamespace AND relkind = 'r' AND NOT relrowsecurity")
  assert.deepEqual(tables, [])
  await sql(db.owner, 'GRANT USAGE ON SCHEMA agentdet TO anon, service_role')
  await sql(db.owner, 'GRANT SELECT ON agentdet.sites TO anon, service_role')
  try {
    assert.deepEqual(await as('anon', 'SELECT * FROM agentdet.sites'), [])
    assert.equal((await as('service_role', 'SELECT * FROM agentdet.sites')).length, 1) // BYPASSRLS: only the missing grant protects us
  } finally {
    await sql(db.owner, 'REVOKE ALL ON agentdet.sites FROM anon, service_role')
    await sql(db.owner, 'REVOKE ALL ON SCHEMA agentdet FROM anon, service_role')
  }
})

/** A front door that keeps what clients send, and can speak TLS, as a pooler does. Passes everything on to the real Postgres. */
async function frontDoor(tls?: { key: string; cert: string }) {
  const target = new URL(db.owner)
  let sent = ''
  const sockets = new Set<Socket>()
  const pipe = (client: Socket) => {
    const up = connect(Number(target.port), target.hostname)
    client.on('data', (d) => { sent += d.toString('latin1') })
    client.pipe(up); up.pipe(client)
    for (const s of [client, up]) { sockets.add(s); s.on('error', () => { client.destroy(); up.destroy() }) }
  }
  const server = createServer((raw) => {
    sockets.add(raw)
    raw.on('error', () => {})
    if (!tls) return pipe(raw)
    raw.once('data', () => { // the client's "may I use TLS?"
      raw.write('S')
      pipe(new TLSSocket(raw, { isServer: true, secureContext: createSecureContext(tls) }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = (from: string, host = 'localhost') => { const u = new URL(from); u.hostname = host; u.port = String((server.address() as { port: number }).port); return u.href }
  return { url, sent: () => sent, close: () => { for (const s of sockets) s.destroy(); server.close() } }
}

const run = (script: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync('node', [join(ROOT, 'packages/api/src', script), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH!, ...env } })
const newPassword = () => randomBytes(16).toString('hex')

/** The command runs in its own process and the front door in this one, so wait without blocking. */
async function runAsync(script: string, env: Record<string, string>, ...args: string[]) {
  const { execFile } = await import('node:child_process')
  return new Promise<{ code: number; out: string }>((done) => execFile('node', [join(ROOT, 'packages/api/src', script), ...args],
    { env: { PATH: process.env.PATH!, ...env } }, (err, stdout, stderr) => done({ code: err ? 1 : 0, out: stdout + stderr })))
}

test('db:logins creates and updates both logins; the passwords are neither printed nor sent', async () => {
  const door = await frontDoor()
  const loginUrl = (user: string, password: string) => { const u = new URL(db.owner); u.username = user; u.password = password; return u.href }
  const first = { INGEST_PASSWORD: newPassword(), ADMIN_PASSWORD: newPassword() }
  const second = { INGEST_PASSWORD: newPassword(), ADMIN_PASSWORD: newPassword() }
  try {
    const a = await runAsync('logins.ts', { DATABASE_URL: door.url(db.owner), ...first })
    assert.deepEqual(a, { code: 0, out: 'api_login created\nadmin_login created\n' })
    assert.equal((await sql(loginUrl('api_login', first.INGEST_PASSWORD), 'SELECT 1 AS ok FROM agentdet.sites')).length, 1)
    await assert.rejects(sql(loginUrl('api_login', first.INGEST_PASSWORD), 'SELECT * FROM agentdet.runs'), { code: '42501' })
    await sql(loginUrl('admin_login', first.ADMIN_PASSWORD), 'SELECT * FROM agentdet.runs')

    const b = await runAsync('logins.ts', { DATABASE_URL: door.url(db.owner), ...second })
    assert.deepEqual(b, { code: 0, out: 'api_login updated\nadmin_login updated\n' })
    await assert.rejects(sql(loginUrl('api_login', first.INGEST_PASSWORD), 'SELECT 1'), { code: '28P01' })
    await sql(loginUrl('api_login', second.INGEST_PASSWORD), 'SELECT 1')
    await sql(loginUrl('admin_login', second.ADMIN_PASSWORD), 'SELECT 1')

    assert.match(door.sent(), /ALTER ROLE api_login LOGIN PASSWORD 'SCRAM-SHA-256\$/) // we did see the statements
    for (const p of [...Object.values(first), ...Object.values(second)]) assert.ok(!door.sent().includes(p))
  } finally {
    door.close()
    await sql(asSuper(db.owner), 'DROP ROLE IF EXISTS api_login, admin_login')
  }
})

test('db:logins refuses weak or equal passwords and shows no detail on failure', () => {
  const good = newPassword()
  const url = db.owner
  assert.match(run('logins.ts', { DATABASE_URL: url, INGEST_PASSWORD: 'short', ADMIN_PASSWORD: good }).stderr, /INGEST_PASSWORD must be/)
  assert.match(run('logins.ts', { DATABASE_URL: url, INGEST_PASSWORD: good, ADMIN_PASSWORD: good }).stderr, /must differ/)
  const wrong = new URL(url); wrong.password = 'not-it'
  const r = run('logins.ts', { DATABASE_URL: wrong.href, INGEST_PASSWORD: good, ADMIN_PASSWORD: newPassword() })
  assert.deepEqual([r.status, r.stdout + r.stderr], [1, 'Failed: 28P01\n'])
})

test('TLS: the right CA connects; a wrong CA, a wrong host name and no TLS are refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-'))
  const openssl = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' })
  for (const ca of ['right', 'wrong']) openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${ca} test CA`, '-keyout', `${ca}.key`, '-out', `${ca}.pem`)
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', 'server.key', '-out', 'server.csr')
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'right.pem', '-CAkey', 'right.key', '-CAcreateserial', '-days', '2', '-copy_extensions', 'copy', '-out', 'server.pem')
  const door = await frontDoor({ key: readFileSync(join(dir, 'server.key'), 'utf8'), cert: readFileSync(join(dir, 'server.pem'), 'utf8') })
  const [right, wrong] = [join(dir, 'right.pem'), join(dir, 'wrong.pem')]
  const query = async (url: string, ca?: string) => {
    const c = new pg.Client(dbConfig(url, ca))
    await c.connect()
    try { return (await c.query('SELECT 1 AS ok')).rows[0].ok } finally { await c.end() }
  }
  try {
    assert.equal(await query(door.url(db.admin), right), 1)
    await assert.rejects(query(door.url(db.admin), wrong), /certificate/)
    await assert.rejects(query(door.url(db.admin, '127.0.0.1'), right), /altnames|IP/i)
    // sslmode in the URL must not switch the check off
    for (const mode of ['no-verify', 'disable', 'require']) await assert.rejects(query(`${door.url(db.admin)}?sslmode=${mode}`, wrong), /certificate/, mode)
    // A CA is set but the server has no TLS
    await assert.rejects(query(db.admin, right), /does not support SSL/)

    // The same through every command
    const env = (url: string, ca: string) => ({ DATABASE_URL: door.url(url), DATABASE_CA_FILE: ca, INGEST_PASSWORD: newPassword(), ADMIN_PASSWORD: newPassword(), PORT: '1', HOST: '127.0.0.1' })
    assert.deepEqual(await runAsync('migrate.ts', env(db.owner, right)), { code: 0, out: 'Nothing to do\n' })
    assert.equal((await runAsync('admin.ts', env(db.admin, right), 'report')).code, 0)
    assert.equal((await runAsync('logins.ts', env(db.owner, right))).code, 0)
    for (const [script, ...args] of [['migrate.ts'], ['admin.ts', 'report'], ['logins.ts']] as [string, ...string[]][]) {
      const r = await runAsync(script, env(db.owner, wrong), ...args)
      assert.equal(r.code, 1, script)
      assert.match(r.out, /certificate|CERT|SELF_SIGNED|UNABLE_TO/, script)
    }
  } finally {
    door.close()
    await sql(asSuper(db.owner), 'DROP ROLE IF EXISTS api_login, admin_login')
  }
})

test('a database on another machine is never reached without a certificate check', () => {
  const url = 'postgres://u:p@db.example.com:5432/x'
  for (const extra of ['', '?sslmode=require', '?sslmode=no-verify', '?sslmode=disable']) assert.throws(() => dbConfig(url + extra, undefined), /DATABASE_CA_FILE/)
  assert.ok(dbConfig(`${url}?sslmode=verify-full`, undefined))
})
