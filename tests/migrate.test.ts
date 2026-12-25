import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { migrate } from '../packages/api/src/migrate.ts'
import { emptyDb, MIGRATIONS, ROOT, sql } from './helpers.ts'

test('pnpm db:migrate runs from an empty database and is a no-op the second time', async () => {
  const db = await emptyDb()
  const run = () => execFileSync('pnpm', ['-s', 'db:migrate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: db.owner }, encoding: 'utf8' }).trim()
  try {
    assert.equal(run(), `Applied: ${readdirSync(MIGRATIONS).sort().join(', ')}`)
    assert.equal(run(), 'Nothing to do')
  } finally { await db.drop() }
})

test('a changed, missing or out-of-order migration is refused', async () => {
  const db = await emptyDb()
  const dir = mkdtempSync(join(tmpdir(), 'mig-'))
  cpSync(MIGRATIONS, dir, { recursive: true })
  try {
    await migrate(db.owner, dir)
    const file = join(dir, '0002_window_view.sql')
    const original = readFileSync(file, 'utf8')
    writeFileSync(file, original + '\n-- edited')
    writeFileSync(join(dir, '0006_new.sql'), 'CREATE TABLE should_not_exist ()')
    await assert.rejects(migrate(db.owner, dir), /0002_window_view\.sql was changed/)
    assert.equal((await sql(db.owner, "SELECT to_regclass('should_not_exist') AS t"))[0].t, null)
    rmSync(file)
    await assert.rejects(migrate(db.owner, dir), /0002_window_view\.sql is missing/)
    writeFileSync(file, original)
    writeFileSync(join(dir, '0001_a.sql'), 'SELECT 1')
    await assert.rejects(migrate(db.owner, dir), /0001_a\.sql sorts before/)
    rmSync(join(dir, '0001_a.sql'))
    assert.deepEqual(await migrate(db.owner, dir), ['0006_new.sql'])
  } finally { await db.drop() }
})

test('a failing migration leaves nothing behind', async () => {
  const db = await emptyDb()
  const dir = mkdtempSync(join(tmpdir(), 'mig-'))
  writeFileSync(join(dir, '0001_bad.sql'), 'CREATE TABLE half (); SELECT 1/0;')
  try {
    await assert.rejects(migrate(db.owner, dir), /0001_bad\.sql failed/)
    assert.equal((await sql(db.owner, "SELECT to_regclass('half') AS t"))[0].t, null)
    assert.equal((await sql(db.owner, 'SELECT count(*)::int AS n FROM agentdet.schema_migrations'))[0].n, 0)
  } finally { await db.drop() }
})

test('grants and restrictions are never in the same migration', () => {
  for (const f of readdirSync(MIGRATIONS)) {
    const text = readFileSync(join(MIGRATIONS, f), 'utf8').replace(/--.*$/gm, '')
    assert.ok(!(/\bGRANT\b/i.test(text) && /\bREVOKE\b/i.test(text)), f)
  }
})
