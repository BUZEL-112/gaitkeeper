import { readFileSync } from 'node:fs'
import pg from 'pg'
import { buildApp } from './app.ts'
import { dbConfig } from './db.ts'

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`)

// A crash report may quote data, so print only the error's code.
const die = (err: unknown) => {
  log(`fatal ${(err as { code?: string } | null)?.code ?? 'unknown'}`)
  process.exit(1)
}
process.on('uncaughtException', die)
process.on('unhandledRejection', die)

const { DATABASE_URL, PORT = '8080', HOST = '127.0.0.1', TRUSTED_PROXIES, IP_LIMIT_PER_MINUTE } = process.env
if (!DATABASE_URL) { log('DATABASE_URL is not set'); process.exit(1) }
if (IP_LIMIT_PER_MINUTE && !(Number(IP_LIMIT_PER_MINUTE) > 0)) { log('IP_LIMIT_PER_MINUTE must be a number above 0'); process.exit(1) }

const script = readFileSync(new URL('../../browser/dist/t.js', import.meta.url), 'utf8')
let database
try { database = dbConfig(DATABASE_URL) } catch { log('The database settings are not usable: check DATABASE_URL and DATABASE_CA_FILE'); process.exit(1) }
const pool = new pg.Pool({ ...database, max: 5, connectionTimeoutMillis: 5000 })
pool.on('error', () => log('error database_connection'))

const app = buildApp({
  pool, script, log,
  ...(IP_LIMIT_PER_MINUTE ? { limits: { perIpPerMinute: Number(IP_LIMIT_PER_MINUTE) } } : {}), ...(TRUSTED_PROXIES ? { trustedProxies: TRUSTED_PROXIES.split(',') } : {})
})
await app.listen({ port: Number(PORT), host: HOST })
log(`listening on port ${PORT}`)

const stop = async () => { await app.close(); await pool.end(); process.exit(0) }
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
