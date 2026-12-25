// The wire format, shared by the browser script and the API.
// Rule: every string is one of a fixed list, an id with a fixed format, or a route template the site itself declared.

export const ELEMENTS = ['page', 'button', 'link', 'text_input', 'textarea', 'select', 'checkbox', 'radio', 'editable', 'other'] as const
export const POINTERS = ['mouse', 'pen'] as const
export const SCROLL_TARGETS = ['window', 'element'] as const
export const KEY_CLASSES = ['delete', 'other'] as const
export const INPUT_TYPES = [
  'insertText', 'insertCompositionText', 'insertReplacementText', 'insertLineBreak', 'insertParagraph',
  'insertFromPaste', 'insertFromDrop', 'deleteContentBackward', 'deleteContentForward', 'deleteWordBackward',
  'deleteWordForward', 'deleteByCut', 'historyUndo', 'historyRedo',
  'none', // the browser gave no inputType (a select box, or a scripted event)
  'other' // the browser gave one that is not on this list
] as const
export const CAPS = ['none', 'move', 'all'] as const
export const OTHER_ROUTE = 'other'

export type ElementKind = (typeof ELEMENTS)[number]
export type Cap = (typeof CAPS)[number]

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const SITE_KEY_RE = /^pk_[a-z0-9]{24}$/
export const RUN_CODE_RE = /^[A-Za-z0-9_-]{22}$/

export const WINDOW_MS = 5000
export const MAX_BODY_BYTES = 64 * 1024
export const MAX_EVENTS_PER_BATCH = 100 // the script sends at most BATCH_EVENTS

// Browser limits
export const BATCH_EVENTS = 50
export const BATCH_MS = 2000
export const MAX_MOVES_PER_SESSION = 30_000 // mouse move + touch move + scroll
export const MAX_EVENTS_PER_SESSION = 50_000
export const IDLE_MS = 30 * 60_000

export interface TelemetryEvent {
  k: string // kind
  t: number // ms since this page started, one decimal
  tr?: boolean // event.isTrusted. Left out only for page views that no browser event caused
  el: ElementKind
  x?: number // viewport position, or scroll position
  y?: number
  pt?: string // mouse or pen
  b?: number // mouse button
  sc?: string // what scrolled
  fb?: boolean // scroll end came from our timer, not from the browser
  kc?: string // key class
  rp?: boolean // key auto-repeat
  pn?: number // press number, pairs a key down with its key up
  it?: string // input type
  tc?: number // fingers on the screen
  rx?: number // touch radius
  ry?: number
  fc?: number // touch force
  rt?: string // route template
}

export interface Batch {
  v: 1
  k: string // site key
  s: string // session id
  p: string // page id
  q: number // batch number within the page, from 0
  o: number // when this page started on the session clock, ms
  c: Cap // which volume cap has been reached
  d: number // events dropped since the last batch because the queue was full
  e: TelemetryEvent[]
}

export interface RunClaim { v: 1; k: string; s: string; c: string }

export interface SiteConfig {
  v: 1
  sampleRate: number
  routing: 'path' | 'hash'
  routes: string[]
  excludedSelectors: string[]
}
