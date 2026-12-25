// Creates or updates the two login roles. DATABASE_URL must be the database owner; the passwords come from the environment.
// Safe to run again: that is also how to change a password.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { dbConfig } from './db.ts'

/**
 * What Postgres itself would store for this password. Sending this instead of the password keeps the password out of the
 * database's logs, which can contain whole CREATE ROLE and ALTER ROLE statements.
 */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest()
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest('base64')
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey}:${hmac('Server Key').toString('base64')}`
}

const LOGINS = [
  { role: 'api_login', group: 'agentdet_ingest', env: 'INGEST_PASSWORD' },
  { role: 'admin_login', group: 'agentdet_admin', env: 'ADMIN_PASSWORD' }
]

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { DATABASE_URL } = process.env
    if (!DATABASE_URL) throw new Error('DATABASE_URL is not set')
    // Plain letters and digits: no Unicode rules to get wrong, and safe inside a URL.
    for (const l of LOGINS) if (!/^[A-Za-z0-9]{24,128}$/.test(process.env[l.env] ?? '')) throw new Error(`${l.env} must be 24 to 128 letters and digits`)
    if (process.env.INGEST_PASSWORD === process.env.ADMIN_PASSWORD) throw new Error('The two passwords must differ')
    const db = new pg.Client(dbConfig(DATABASE_URL))
    await db.connect()
    try {
      for (const l of LOGINS) {
        const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [l.role])
        // Role statements take no parameters. The names are constants and the verifier is base64, so quoting is safe.
        await db.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE ${l.role} LOGIN PASSWORD '${scramVerifier(process.env[l.env]!)}'`)
        await db.query(`GRANT ${l.group} TO ${l.role}`)
        console.log(`${l.role} ${rowCount ? 'updated' : 'created'}`)
      }
    } finally { await db.end() }
  } catch (err) {
    // A database error may quote the statement, so show only its code.
    const code = (err as { code?: string }).code
    console.error(code ? `Failed: ${code}` : (err as Error).message)
    process.exitCode = 1
  }
}
