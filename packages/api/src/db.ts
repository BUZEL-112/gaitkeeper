import { readFileSync } from 'node:fs'
import type { ClientConfig } from 'pg'

/**
 * Connection settings for a database URL. With DATABASE_CA_FILE (a PEM file) the server's certificate and host name must check
 * out against that CA. There is no setting that skips the check, and a remote database is never reached without encryption.
 */
export function dbConfig(url: string, caFile = process.env.DATABASE_CA_FILE): ClientConfig {
  const u = new URL(url)
  const mode = u.searchParams.get('sslmode')
  if (caFile) {
    // These would override the "ssl" object below.
    for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl', 'uselibpqcompat']) u.searchParams.delete(p)
    return { connectionString: u.href, ssl: { ca: readFileSync(caFile, 'utf8'), rejectUnauthorized: true } }
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  if (!local && mode !== 'verify-full') throw new Error('Set DATABASE_CA_FILE, or use sslmode=verify-full, for a database on another machine')
  return { connectionString: url }
}
