import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { migrate } from '../packages/api/src/migrate.ts'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const MIGRATIONS = join(ROOT, 'db/migrations')
export const PG_DUMP = existsSync('/usr/lib/postgresql/16/bin/pg_dump') ? '/usr/lib/postgresql/16/bin/pg_dump' : 'pg_dump'

const SUPER = process.env.TEST_DATABASE_URL
if (!SUPER) throw new Error('TEST_DATABASE_URL is not set. Run: eval "$(scripts/test-pg.sh start /some/dir)"')

export async function sql(url: string, text: string, params: unknown[] = []): Promise<any[]> {
  const c = new pg.Client({ connectionString: url })
  await c.connect()
  try { return (await c.query(text, params)).rows } finally { await c.end() }
}

/** The roles a Supabase project has: an owner that is not a superuser, and three that its web API uses. */
export const OWNER = 'like_supabase_postgres'
export const WEB_ROLES = ['anon', 'authenticated', 'service_role']
async function likeSupabase() {
  const roles = [[OWNER, "LOGIN PASSWORD 'test-only' NOSUPERUSER CREATEROLE CREATEDB BYPASSRLS"], ['anon', 'NOLOGIN'], ['authenticated', 'NOLOGIN'], ['service_role', 'NOLOGIN BYPASSRLS']]
  for (const [name, options] of roles) {
    if (!(await sql(SUPER!, 'SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).length) await sql(SUPER!, `CREATE ROLE ${name} ${options}`)
  }
}
export const asSuper = (url: string) => { const u = new URL(SUPER!); u.pathname = new URL(url).pathname; return u.href }

export async function emptyDb(): Promise<{ owner: string; name: string; drop: () => Promise<void> }> {
  const name = `t_${randomBytes(5).toString('hex')}`
  await likeSupabase()
  await sql(SUPER!, `CREATE DATABASE ${name} OWNER ${OWNER}`)
  const u = new URL(SUPER!)
  u.pathname = `/${name}`
  // The worst case: a project that gives the web API roles rights on everything new.
  for (const what of ['SCHEMAS', 'TABLES', 'SEQUENCES', 'FUNCTIONS', 'TYPES']) {
    await sql(u.href, `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT ALL ON ${what} TO ${WEB_ROLES.join(', ')}`)
  }
  u.username = OWNER; u.password = 'test-only'
  return { owner: u.href, name, drop: async () => { await sql(SUPER!, `DROP DATABASE ${name} WITH (FORCE)`) } }
}

export interface Db { owner: string; ingest: string; admin: string; drop: () => Promise<void>; dump: () => string }

/** A fresh migrated database with one real login per role. */
export async function freshDb(): Promise<Db> {
  const db = await emptyDb()
  await migrate(db.owner, MIGRATIONS)
  const login = async (group: string) => {
    const user = `${db.name}_${group}`
    const password = randomBytes(12).toString('hex')
    await sql(db.owner, `CREATE ROLE ${user} LOGIN PASSWORD '${password}' IN ROLE ${group}`)
    const u = new URL(db.owner)
    u.username = user; u.password = password
    return u.href
  }
  const ingest = await login('agentdet_ingest')
  const admin = await login('agentdet_admin')
  return {
    owner: db.owner, ingest, admin,
    drop: async () => { await db.drop(); await sql(SUPER!, `DROP ROLE ${db.name}_agentdet_ingest, ${db.name}_agentdet_admin`) },
    dump: () => execFileSync(PG_DUMP, ['--inserts', '-d', asSuper(db.owner)], { encoding: 'utf8', maxBuffer: 1 << 30 })
  }
}

export function admin(url: string, ...args: string[]): string {
  return execFileSync('node', [join(ROOT, 'packages/api/src/admin.ts'), ...args], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' }).trim()
}

export interface SiteFile { name: string; allowedOrigins: string[]; routing: string; routes: string[]; excludedSelectors: string[]; sampleRate?: number; retentionDays?: number }
export function createSite(url: string, site: SiteFile): string {
  const file = join(mkdtempSync(join(tmpdir(), 'site-')), 'site.json')
  writeFileSync(file, JSON.stringify(site))
  return admin(url, 'create-site', file)
}

export interface Api { url: string; port: number; logs: () => string; stop: () => Promise<void> }

/** Runs the real server as its own process and keeps everything it prints. */
export async function startApi(databaseUrl: string): Promise<Api> {
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  let out = ''
  const child: ChildProcess = spawn('node', [join(ROOT, 'packages/api/src/server.ts')], {
    env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, PORT: String(port), HOST: '0.0.0.0' }
  })
  child.stdout!.on('data', (d) => { out += d })
  child.stderr!.on('data', (d) => { out += d })
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  for (let i = 0; !out.includes('listening'); i++) {
    if (i > 100 || child.exitCode !== null) throw new Error(`API did not start: ${out}`)
    await sleep(100)
  }
  return { url: `http://127.0.0.1:${port}`, port, logs: () => out, stop: async () => { child.kill('SIGTERM'); await exited } }
}

export interface Seen { method: string; url: string; headers: string; body: string; status: number }
export interface Recorder {
  url: string
  seen: Seen[]
  /** Return a status to answer instead of the API. "lose-reply" passes the request on, then cuts the connection. */
  fault: (req: { url: string; body: string }) => number | 'lose-reply' | undefined
  close: () => void
}

/** Sits between the browser and the API and keeps every byte the browser sends. */
export async function startRecorder(apiPort: number): Promise<Recorder> {
  const rec: Recorder = { url: '', seen: [], fault: () => undefined, close: () => { server.closeAllConnections(); server.close() } }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const entry: Seen = { method: req.method!, url: req.url!, headers: JSON.stringify(req.rawHeaders), body: body.toString('utf8'), status: 0 }
      rec.seen.push(entry)
      const fault = rec.fault({ url: req.url!, body: entry.body })
      if (typeof fault === 'number') {
        entry.status = fault
        res.writeHead(fault, { 'Access-Control-Allow-Origin': req.headers.origin ?? '*' }).end()
        return
      }
      const up = request({ port: apiPort, host: '127.0.0.1', method: req.method, path: req.url, headers: req.headers }, (r) => {
        entry.status = r.statusCode!
        if (fault === 'lose-reply') { r.resume(); req.socket.destroy(); return }
        res.writeHead(r.statusCode!, r.headers)
        r.pipe(res)
      })
      up.on('error', () => res.destroy())
      up.end(body)
    })
  })
  rec.url = await listen(server)
  return rec
}

export async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => void }> {
  const server = createServer(handler)
  return { url: await listen(server), close: () => { server.closeAllConnections(); server.close() } }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return `http://localhost:${(server.address() as AddressInfo).port}`
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Looks for each marker as plain text, URL-encoded, JSON-escaped, base64 and hex. Returns "place: marker (form)". */
export function findMarkers(places: Record<string, string>, markers: string[]): string[] {
  const hits: string[] = []
  for (const m of markers) {
    const forms: Record<string, string> = {
      plain: m, url: encodeURIComponent(m), json: JSON.stringify(m).slice(1, -1),
      escaped: m.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
      hex: Buffer.from(m).toString('hex')
    }
    if (m.length >= 6) forms.base64 = Buffer.from(m).toString('base64').replace(/=+$/, '').slice(0, -1)
    for (const [place, text] of Object.entries(places)) {
      for (const [form, value] of Object.entries(forms)) if (text.includes(value)) { hits.push(`${place}: ${m} (${form})`); break }
    }
  }
  return hits
}

/** Every string anywhere inside a JSON value, with the property it sits under. */
export function strings(value: unknown, under = ''): [string, string][] {
  if (typeof value === 'string') return [[under, value]]
  if (Array.isArray(value)) return value.flatMap((v) => strings(v, under))
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => strings(v, k))
  return []
}
