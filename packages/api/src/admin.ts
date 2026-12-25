// Operator commands. DATABASE_URL must be a login in the agentdet_admin group.
import { randomBytes, randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { OTHER_ROUTE, SITE_KEY_RE, UUID_RE } from '@agent-detection/shared'
import { dbConfig } from './db.ts'
import { hashRunCode } from './store.ts'

const USAGE = `Usage: pnpm admin <command>
  create-site <file.json> [--origin https://shop.example]
  create-run --site <public key> --visitor human|agent --task <name> [--agent <name>] [--participant P001] [--hours 24]
  report                       counts only: sites, sessions, events by type, labelled runs
  purge                        delete data older than each site's retention_days
  delete-session <session id>  delete one session, its events and its label`

class UserError extends Error {}
const need = (ok: unknown, message: string): void => { if (!ok) throw new UserError(message) }

const isOrigin = (s: string) => { try { return new URL(s).origin === s } catch { return false } }
// Segments are words, :params, or a word ending in .html. No other dots, so no file names and no "..".
const SEGMENT = '([a-z0-9_-]+(\\.html)?|:[A-Za-z]+)'
const ROUTE_RE = new RegExp(`^/(${SEGMENT}(/${SEGMENT})*)?$`)

async function createSite(db: pg.Client, file: string, origin: string | undefined) {
  const s = JSON.parse(readFileSync(file, 'utf8'))
  const origins: string[] = origin ? [origin] : s.allowedOrigins
  need(typeof s.name === 'string' && s.name, 'name is missing')
  need(Array.isArray(origins) && origins.length && origins.every(isOrigin), 'allowedOrigins must look like https://shop.example, with no path')
  need(Array.isArray(s.routes) && s.routes.every((r: unknown) => typeof r === 'string' && r !== OTHER_ROUTE && ROUTE_RE.test(r)),
    'routes must be templates such as /order/:id')
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const key = 'pk_' + Array.from({ length: 24 }, () => abc[randomInt(abc.length)]).join('')
  await db.query(
    `INSERT INTO agentdet.sites (public_key, name, allowed_origins, sample_rate, routing, routes, excluded_selectors, retention_days)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [key, s.name, origins, s.sampleRate ?? 1, s.routing ?? 'path', s.routes, s.excludedSelectors ?? [], s.retentionDays ?? 90])
  console.log(key)
}

async function createRun(db: pg.Client, o: Record<string, string | undefined>) {
  need(o.site && SITE_KEY_RE.test(o.site), '--site must be a public key')
  need(o.visitor === 'human' || o.visitor === 'agent', '--visitor must be human or agent')
  need(o.task, '--task is missing')
  const hours = Number(o.hours ?? 24)
  need(hours > 0 && hours <= 24 * 30, '--hours must be between 0 and 720')
  const site = (await db.query('SELECT id, allowed_origins FROM agentdet.sites WHERE public_key = $1', [o.site])).rows[0]
  need(site, 'No such site')
  const code = randomBytes(16).toString('base64url')
  await db.query(
    `INSERT INTO agentdet.runs (site_id, code_hash, visitor, agent_name, task, participant_code, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))`,
    [site.id, hashRunCode(code), o.visitor, o.agent ?? null, o.task, o.participant ?? null, hours * 3600])
  console.log(`${site.allowed_origins[0]}/?run=${code}`)
}

/** Deleting a run also deletes its session_runs row; deleting a session also deletes its batches, events and label link. */
async function purge(db: pg.Client) {
  await db.query('BEGIN')
  const runs = await db.query(
    // A run whose session is still within the retention period keeps its label.
    `DELETE FROM agentdet.runs r USING agentdet.sites t WHERE t.id = r.site_id AND r.created_at < now() - make_interval(days => t.retention_days)
       AND NOT EXISTS (SELECT FROM agentdet.session_runs l JOIN agentdet.sessions s ON s.id = l.session_id
                       WHERE l.run_id = r.id AND s.first_seen_at >= now() - make_interval(days => t.retention_days))`)
  const sessions = await db.query(
    `DELETE FROM agentdet.sessions s USING agentdet.sites t WHERE t.id = s.site_id AND s.first_seen_at < now() - make_interval(days => t.retention_days)`)
  await db.query('COMMIT')
  console.log(`Deleted ${sessions.rowCount} sessions and ${runs.rowCount} runs`)
}

/** Totals only. No session ids, participant codes or single events. */
async function report(db: pg.Client) {
  const all = async (q: string) => (await db.query(q)).rows
  console.log(JSON.stringify({
    sites: await all(`SELECT t.name, t.enabled, count(s.id)::int AS sessions, max(s.first_seen_at)::date::text AS last_day
                      FROM agentdet.sites t LEFT JOIN agentdet.sessions s ON s.site_id = t.id GROUP BY t.id ORDER BY t.id`),
    events: await all('SELECT kind, count(*)::int AS n FROM agentdet.events GROUP BY kind ORDER BY kind'),
    batches: await all('SELECT count(*)::int AS n, coalesce(sum(dropped), 0)::int AS dropped_events FROM agentdet.batches'),
    runs: await all(`SELECT r.visitor, r.task, count(*)::int AS links, count(l.session_id)::int AS used
                     FROM agentdet.runs r LEFT JOIN agentdet.session_runs l ON l.run_id = r.id GROUP BY 1, 2 ORDER BY 1, 2`)
  }, null, 2))
}

async function deleteSession(db: pg.Client, id: string) {
  need(UUID_RE.test(id), 'That is not a session id')
  await db.query('BEGIN')
  await db.query('DELETE FROM agentdet.runs WHERE id = (SELECT run_id FROM agentdet.session_runs WHERE session_id = $1)', [id])
  const { rowCount } = await db.query('DELETE FROM agentdet.sessions WHERE id = $1', [id])
  await db.query('COMMIT')
  need(rowCount === 1, 'No such session')
  console.log('Deleted 1 session')
}

let db = null as pg.Client | null
try {
  const { positionals: [command, arg], values } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: 'string' }, site: { type: 'string' }, visitor: { type: 'string' }, agent: { type: 'string' },
      task: { type: 'string' }, participant: { type: 'string' }, hours: { type: 'string' }
    }
  })
  need(process.env.DATABASE_URL, 'DATABASE_URL is not set')
  need(command && ['create-site', 'create-run', 'report', 'purge', 'delete-session'].includes(command), USAGE)
  db = new pg.Client(dbConfig(process.env.DATABASE_URL!))
  await db.connect()
  if (command === 'create-site') { need(arg, USAGE); await createSite(db, arg!, values.origin) }
  if (command === 'create-run') await createRun(db, values)
  if (command === 'report') await report(db)
  if (command === 'purge') await purge(db)
  if (command === 'delete-session') { need(arg, USAGE); await deleteSession(db, arg!) }
} catch (err) {
  // A connection failure can name the host and login; show its code instead.
  const code = (err as { code?: string }).code
  console.error(err instanceof UserError || !code ? (err as Error).message : `Failed: ${code}`)
  process.exitCode = 1
} finally {
  await db?.end().catch(() => {})
}
