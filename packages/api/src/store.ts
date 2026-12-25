import { createHash } from 'node:crypto'
import type { Batch, RunClaim } from '@agent-detection/shared'
import type pg from 'pg'

export interface Site {
  id: number
  origins: Set<string>
  sampleRate: number
  routing: 'path' | 'hash'
  routes: Set<string>
  excludedSelectors: string[]
}

export class Store {
  private cache = new Map<string, { until: number; site: Site | null }>()
  private pool: pg.Pool
  private cacheMs: number
  constructor(pool: pg.Pool, cacheMs = 30_000) { this.pool = pool; this.cacheMs = cacheMs }

  async site(key: string): Promise<Site | null> {
    const hit = this.cache.get(key)
    if (hit && hit.until > Date.now()) return hit.site
    const { rows } = await this.pool.query(
      'SELECT id, allowed_origins, sample_rate, routing, routes, excluded_selectors FROM agentdet.sites WHERE public_key = $1 AND enabled', [key])
    const r = rows[0]
    const site: Site | null = r
      ? { id: r.id, origins: new Set(r.allowed_origins), sampleRate: r.sample_rate, routing: r.routing, routes: new Set(r.routes), excludedSelectors: r.excluded_selectors }
      : null
    if (this.cache.size >= 1000) this.cache.clear()
    this.cache.set(key, { until: Date.now() + this.cacheMs, site })
    return site
  }

  async ping(): Promise<void> { await this.pool.query('SELECT 1') }

  /** Writes a batch once. Sending the same (session, page, seq) again changes nothing. */
  async addBatch(site: Site, b: Batch): Promise<void> {
    const client = await this.pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await client.query('INSERT INTO agentdet.sessions (id, site_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [b.s, site.id])
      const added = await client.query(
        'INSERT INTO agentdet.batches (session_id, page_id, seq, site_id, page_offset_ms, cap, dropped) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        [b.s, b.p, b.q, site.id, b.o, b.c, b.d])
      if (added.rowCount === 1) {
        // The JSON only carries the already checked rows to Postgres; each field lands in its own typed column.
        await client.query(
          `INSERT INTO agentdet.events (session_id, page_id, seq, i, kind, t_page_ms, t_session_ms, trusted, element, x, y, pointer, button,
             scroll_on, fallback, key_class, key_repeat, press_no, input_type, touch_count, touch_rx, touch_ry, touch_force, route)
           SELECT $1, $2, $3, i, k, t, ts, tr, el, x, y, pt, b, sc, fb, kc, rp, pn, it, tc, rx, ry, fc, rt
           FROM jsonb_to_recordset($4::jsonb) AS r(i smallint, k agentdet.event_kind, t float8, ts float8, tr boolean, el agentdet.element_kind, x real, y real,
             pt agentdet.pointer_kind, b smallint, sc agentdet.scroll_target, fb boolean, kc agentdet.key_class, rp boolean, pn integer, it agentdet.input_kind,
             tc smallint, rx real, ry real, fc real, rt text)`,
          [b.s, b.p, b.q, JSON.stringify(b.e.map((e, i) => ({ ...e, i, ts: Math.round((b.o + e.t) * 10) / 10 })))])
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { broken = true })
      throw err
    } finally {
      client.release(broken)
    }
  }

  async claimRun(site: Site, c: RunClaim): Promise<void> {
    await this.pool.query('SELECT agentdet.claim_run($1, $2, $3)', [site.id, c.s, hashRunCode(c.c)])
  }
}

export const hashRunCode = (code: string): Buffer => createHash('sha256').update(code).digest()
