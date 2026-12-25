// Strict allowlist check. Anything not listed here rejects the whole batch.
// Failures carry a fixed code only, never the submitted value.
import {
  CAPS, ELEMENTS, INPUT_TYPES, KEY_CLASSES, MAX_EVENTS_PER_BATCH, OTHER_ROUTE, POINTERS, RUN_CODE_RE,
  SCROLL_TARGETS, SITE_KEY_RE, UUID_RE, type Batch, type RunClaim
} from '@agent-detection/shared'

type Check = (value: unknown, routes: ReadonlySet<string>) => boolean
interface Field { check: Check; optional?: boolean }
type Shape = Record<string, Field>

const num = (min: number, max: number, decimals = 0): Check => (v) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return false
  const scaled = v * 10 ** decimals
  return Math.abs(scaled - Math.round(scaled)) < 1e-4
}
const oneOf = (list: readonly string[]): Check => (v) => typeof v === 'string' && list.includes(v)
const matches = (re: RegExp): Check => (v) => typeof v === 'string' && re.test(v)
const bool: Check = (v) => typeof v === 'boolean'
const req = (check: Check): Field => ({ check })
const opt = (check: Check): Field => ({ check, optional: true })

const DAY = 86_400_000
const xy = { x: req(num(-1e6, 1e6, 1)), y: req(num(-1e6, 1e6, 1)) }
const pointer = { ...xy, pt: req(oneOf(POINTERS)) }
const press = { ...pointer, b: req(num(0, 31)) }
const scroll = { ...xy, sc: req(oneOf(SCROLL_TARGETS)) }
const key = { kc: req(oneOf(KEY_CLASSES)), pn: req(num(1, 1e7)) }
const touch = { ...xy, tc: req(num(0, 20)), rx: opt(num(0, 1e4, 1)), ry: opt(num(0, 1e4, 1)), fc: opt(num(0, 1, 3)) }

const EVENT_SHAPES: Record<string, Shape> = {
  move: pointer, down: press, up: press, click: {},
  scroll, scrollend: { ...scroll, fb: req(bool) },
  keydown: { ...key, rp: req(bool) }, keyup: key,
  input: { it: req(oneOf(INPUT_TYPES)) }, change: {}, paste: {},
  touchstart: touch, touchmove: touch, touchend: touch, touchcancel: touch,
  visible: {}, hidden: {},
  view: { tr: opt(bool), rt: req((v, routes) => typeof v === 'string' && (v === OTHER_ROUTE || routes.has(v))) }
}
for (const [kind, shape] of Object.entries(EVENT_SHAPES)) {
  EVENT_SHAPES[kind] = {
    k: req(oneOf([kind])), t: req(num(0, 30 * DAY, 1)), tr: req(bool), el: req(oneOf(ELEMENTS)), ...shape
  }
}

const BATCH_SHAPE: Shape = {
  v: req((v) => v === 1), k: req(matches(SITE_KEY_RE)), s: req(matches(UUID_RE)), p: req(matches(UUID_RE)),
  q: req(num(0, 1e6)), o: req(num(0, 30 * DAY, 1)), c: req(oneOf(CAPS)), d: req(num(0, 1e6)),
  e: req((v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_EVENTS_PER_BATCH)
}
const RUN_SHAPE: Shape = {
  v: BATCH_SHAPE.v!, k: BATCH_SHAPE.k!, s: BATCH_SHAPE.s!, c: req(matches(RUN_CODE_RE))
}

const NO_ROUTES: ReadonlySet<string> = new Set()

function fits(value: unknown, shape: Shape, routes: ReadonlySet<string>): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  for (const name of Object.keys(obj)) if (!Object.hasOwn(shape, name)) return false
  for (const [name, field] of Object.entries(shape)) {
    if (!Object.hasOwn(obj, name)) { if (field.optional) continue; return false }
    if (!field.check(obj[name], routes)) return false
  }
  return true
}

export function siteKeyOf(value: unknown): string | null {
  const k = typeof value === 'object' && value !== null ? (value as Record<string, unknown>).k : undefined
  return typeof k === 'string' && SITE_KEY_RE.test(k) ? k : null
}

export function isBatch(value: unknown, routes: ReadonlySet<string>): value is Batch {
  if (!fits(value, BATCH_SHAPE, NO_ROUTES)) return false
  return (value as Batch).e.every((event: unknown) => {
    const kind = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).k : undefined
    return typeof kind === 'string' && Object.hasOwn(EVENT_SHAPES, kind) && fits(event, EVENT_SHAPES[kind]!, routes)
  })
}

export const isRunClaim = (value: unknown): value is RunClaim => fits(value, RUN_SHAPE, NO_ROUTES)
