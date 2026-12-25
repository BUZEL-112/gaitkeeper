import { IDLE_MS, UUID_RE } from '@agent-detection/shared'

// Kept in sessionStorage only: no cookie, gone when the tab closes.
export interface Session {
  id: string
  start: number // epoch ms at which the session clock reads 0
  last: number // epoch ms of the last recorded event
  moves: number
  total: number
  on: boolean // sampled in
  run?: string // test-run code not yet delivered
}
const KEY = '_agentdet'

export function uuid(): string {
  // Not crypto.randomUUID(): that needs HTTPS, and test sites may not have it.
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function newSession(start: number, on: boolean): Session {
  return { id: uuid(), start, last: Date.now(), moves: 0, total: 0, on }
}

export function readSession(): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY)!) as Session
    const ok = UUID_RE.test(s.id) && [s.start, s.last, s.moves, s.total].every(Number.isFinite) && typeof s.on === 'boolean'
    return ok && Date.now() - s.last < IDLE_MS ? s : null
  } catch { return null }
}

/** Throws if storage is blocked. The script then records nothing. */
export const saveSession = (s: Session): void => sessionStorage.setItem(KEY, JSON.stringify(s))
