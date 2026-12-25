// In-memory limits. Nothing here is written to disk or to the database.
import { createHmac, randomBytes } from 'node:crypto'

export interface Limits {
  perIpPerMinute: number
  perSitePerMinute: number
  perSessionPerMinute: number
  eventsPerSession: number
}
export const DEFAULT_LIMITS: Limits = {
  perIpPerMinute: 1200, // offices and phone networks share addresses
  perSitePerMinute: 30_000,
  perSessionPerMinute: 240,
  eventsPerSession: 60_000 // a little above the script's own cap
}

const MAX_KEYS = 100_000

export class Limiter {
  private salt = randomBytes(32) // new for every process, so the hashes mean nothing afterwards
  private minute = 0
  private hits = new Map<string, number>()
  private sessionEvents = new Map<string, number>()
  private limits: Limits
  constructor(limits: Limits) { this.limits = limits }

  private hit(key: string, max: number): boolean {
    const minute = Math.floor(Date.now() / 60_000)
    if (minute !== this.minute || this.hits.size >= MAX_KEYS) { this.minute = minute; this.hits.clear() }
    const n = (this.hits.get(key) ?? 0) + 1
    this.hits.set(key, n)
    return n <= max
  }

  ip(ip: string): boolean {
    const hash = createHmac('sha256', this.salt).update(ip).digest('base64url').slice(0, 22)
    return this.hit(`i${hash}`, this.limits.perIpPerMinute)
  }
  site(id: number): boolean { return this.hit(`t${id}`, this.limits.perSitePerMinute) }
  session(id: string): boolean { return this.hit(`s${id}`, this.limits.perSessionPerMinute) }

  /** Counts events towards the session's total. Forgets the oldest session when the table is full. */
  events(session: string, count: number): boolean {
    const total = (this.sessionEvents.get(session) ?? 0) + count
    if (total > this.limits.eventsPerSession) return false
    if (!this.sessionEvents.has(session) && this.sessionEvents.size >= MAX_KEYS) {
      this.sessionEvents.delete(this.sessionEvents.keys().next().value!)
    }
    this.sessionEvents.set(session, total)
    return true
  }
}
