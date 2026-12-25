// Runs db/migrations/*.sql in name order, each in its own transaction.
// An applied file is frozen: if its content changed, or it disappeared, nothing runs.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { dbConfig } from './db.ts'

export async function migrate(databaseUrl: string, dir: string): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => {
      const sql = readFileSync(join(dir, name), 'utf8')
      return { name, sql, sha256: createHash('sha256').update(sql).digest('hex') }
    })
  const db = new pg.Client(dbConfig(databaseUrl))
  await db.connect()
  try {
    await db.query("SELECT pg_advisory_lock(hashtext('agent-detection migrations'))")
    await db.query('CREATE SCHEMA IF NOT EXISTS agentdet')
    await db.query('CREATE TABLE IF NOT EXISTS agentdet.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())')
    const applied = (await db.query<{ name: string; sha256: string }>('SELECT name, sha256 FROM agentdet.schema_migrations ORDER BY name')).rows
    for (const a of applied) {
      const file = files.find((f) => f.name === a.name)
      if (!file) throw new Error(`Refusing to run: applied migration ${a.name} is missing`)
      if (file.sha256 !== a.sha256) throw new Error(`Refusing to run: applied migration ${a.name} was changed. Add a new file instead`)
    }
    const last = applied.at(-1)?.name ?? ''
    const pending = files.filter((f) => !applied.some((a) => a.name === f.name))
    for (const f of pending) {
      if (f.name < last) throw new Error(`Refusing to run: ${f.name} sorts before ${last}, which is already applied`)
    }
    for (const f of pending) {
      await db.query('BEGIN')
      try {
        await db.query(f.sql)
        await db.query('INSERT INTO agentdet.schema_migrations (name, sha256) VALUES ($1, $2)', [f.name, f.sha256])
        await db.query('COMMIT')
      } catch (err) {
        await db.query('ROLLBACK')
        throw new Error(`Migration ${f.name} failed: ${(err as Error).message}`)
      }
    }
    return pending.map((f) => f.name)
  } finally {
    await db.end()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL
  if (!url) { console.error('DATABASE_URL is not set'); process.exit(1) }
  try {
    const done = await migrate(url, fileURLToPath(new URL('../../../db/migrations', import.meta.url)))
    console.log(done.length ? `Applied: ${done.join(', ')}` : 'Nothing to do')
  } catch (err) {
    console.error((err as Error).message)
    process.exit(1)
  }
}
