// Records when and where things happen on a page, never what was typed, pasted or shown.
// Passive capture listeners only. Host functions are not patched, and every callback swallows its own errors.
import {
  BATCH_EVENTS, BATCH_MS, IDLE_MS, INPUT_TYPES, MAX_EVENTS_PER_SESSION, MAX_MOVES_PER_SESSION, RUN_CODE_RE, SITE_KEY_RE,
  type Batch, type RunClaim, type SiteConfig, type TelemetryEvent
} from '@agent-detection/shared'
import { currentPath, routeFor } from './route.ts'
import { beacon, canKeepAlive, deliver, isFull, resendNow } from './send.ts'
import { elementKind, isFocusSecret, isSensitivePath, isTypingAllowed, setup } from './sensitive.ts'
import { newSession, readSession, saveSession, uuid, type Session } from './session.ts'

const one = (n: number) => Math.round(n * 10) / 10

/** Takes ?run=CODE out of the address bar, keeping history state so the site's router does not notice. */
function takeRunCode(): string | undefined {
  const url = new URL(location.href)
  const code = url.searchParams.get('run')
  if (!code || !RUN_CODE_RE.test(code)) return undefined
  // Cut the text out by hand: URLSearchParams would re-encode the site's other parameters.
  const rest = url.search.slice(1).split('&').filter((p) => p !== `run=${code}`).join('&')
  history.replaceState(history.state, '', url.pathname + (rest && `?${rest}`) + url.hash)
  return code
}

async function getConfig(api: string, key: string): Promise<SiteConfig | null> {
  for (let tries = 0; tries < 3; tries++) {
    try {
      const res = await fetch(`${api}/v1/config/${key}`, { credentials: 'omit', referrerPolicy: 'no-referrer' })
      if (res.ok) return await res.json() as SiteConfig
      if (res.status < 500 && res.status !== 429) return null
    } catch { /* network problem: try again */ }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** tries))
  }
  return null
}

function record(api: string, key: string, config: SiteConfig, runCode: string | undefined): void {
  setup(config.excludedSelectors)

  let base = 0 // performance.now() at which this page (or this session, after an idle break) started
  let page = uuid()
  let seq = 0
  // A test link always starts a new session, even in a tab that already had one, and is never sampled out.
  let session: Session = runCode
    ? { ...newSession(performance.timeOrigin, true), run: runCode }
    : readSession() ?? newSession(performance.timeOrigin, Math.random() < config.sampleRate)
  saveSession(session)
  if (!session.on) return

  const claimRun = () => {
    if (!session.run) return
    const s = session
    const claim: RunClaim = { v: 1, k: key, s: s.id, c: s.run! }
    void deliver(api, '/v1/run', JSON.stringify(claim), () => { delete s.run; if (s === session) saveSession(s) })
  }

  let queue: TelemetryEvent[] = []
  let dropped = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function flush(leaving = false): void {
    clearTimeout(timer)
    timer = undefined
    if (queue.length) {
      const batch: Batch = {
        v: 1, k: key, s: session.id, p: page, q: seq++,
        o: one(Math.max(0, performance.timeOrigin + base - session.start)),
        c: session.total >= MAX_EVENTS_PER_SESSION ? 'all' : session.moves >= MAX_MOVES_PER_SESSION ? 'move' : 'none',
        d: dropped, e: queue
      }
      queue = []
      dropped = 0
      const body = JSON.stringify(batch)
      if (leaving && !canKeepAlive) beacon(api, '/v1/events', body)
      else void deliver(api, '/v1/events', body)
    }
    saveSession(session)
    if (leaving) resendNow(api)
  }

  const restart = (s: Session) => { session = s; base = performance.now(); page = uuid(); seq = 0; presses = 0; held.clear() }

  const MOVES = new Set(['move', 'touchmove', 'scroll'])

  function add(k: string, e: Event | null, path: EventTarget[], fields: Partial<TelemetryEvent> = {}): void {
    const wall = Date.now()
    if (wall - session.last >= IDLE_MS) {
      flush()
      restart(newSession(performance.timeOrigin + performance.now(), true))
      if (k !== 'view') addView(null)
    }
    session.last = wall
    if (session.total >= MAX_EVENTS_PER_SESSION) return
    if (MOVES.has(k) && session.moves >= MAX_MOVES_PER_SESSION) return
    if (isFull()) { dropped++; return }
    session.total++
    if (MOVES.has(k)) session.moves++
    // timeStamp is on the performance.now() clock and marks when the input happened, not when we got round to it.
    const now = performance.now()
    const at = e && e.timeStamp > 0 && e.timeStamp <= now ? e.timeStamp : now
    queue.push({ k, t: one(Math.max(0, at - base)), ...(e ? { tr: e.isTrusted } : {}), el: elementKind(path), ...fields })
    if (queue.length >= BATCH_EVENTS) flush()
    else timer ??= setTimeout(() => { try { flush() } catch { /* never disturb the page */ } }, BATCH_MS)
  }

  const on = (target: EventTarget, type: string, fn: (e: any, path: EventTarget[]) => void) =>
    target.addEventListener(type, (e) => { try { fn(e, e.composedPath()) } catch { /* drop the event */ } }, { capture: true, passive: true })

  // --- Mouse and pen come from pointer events; touch comes from touch events. The browser also fires pointer events for
  // touch and imitation mouse events after a tap: the first are skipped below and the second are never listened to.
  const pointer = (k: string) => (e: PointerEvent, path: EventTarget[]) => {
    if (e.pointerType === 'touch' || isSensitivePath(path)) return
    add(k, e, path, {
      x: one(e.clientX), y: one(e.clientY), pt: e.pointerType === 'pen' ? 'pen' : 'mouse', ...(k === 'move' ? {} : { b: Math.max(0, e.button) })
    })
  }
  on(window, 'pointermove', pointer('move'))
  on(window, 'pointerdown', pointer('down'))
  on(window, 'pointerup', pointer('up'))

  // The time of a click and nothing else: element.click() in a script leaves no pointer events, only this.
  // Pressing Enter in a form makes the browser click the submit button. If that Enter was pressed in a secret field, the
  // click would give its time away, so it is dropped. Such clicks have detail 0; scripted ones are kept (isTrusted is false).
  on(window, 'click', (e: MouseEvent, path) => {
    if (isSensitivePath(path) || (e.isTrusted && e.detail === 0 && isFocusSecret())) return
    add('click', e, path)
  })

  // One row per browser event, plus how many fingers are down. With fingers on two elements the browser fires one event per
  // element and lists every finger in both, so take the finger that belongs to this element. Taking the first one would count
  // it twice, and could report a finger that is on a secret field.
  for (const k of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    on(window, k, (e: TouchEvent, path) => {
      const f = Array.from(e.changedTouches).find((t) => t.target === e.target)
      if (!f || isSensitivePath(path)) return
      // Browsers report 0 when the hardware does not measure size or force. Leave those out: unknown is not zero.
      add(k, e, path, {
        x: one(f.clientX), y: one(f.clientY), tc: e.touches.length,
        ...(f.radiusX > 0 ? { rx: one(f.radiusX) } : {}), ...(f.radiusY > 0 ? { ry: one(f.radiusY) } : {}),
        ...(f.force > 0 ? { fc: Math.round(Math.min(1, f.force) * 1000) / 1000 } : {})
      })
    })
  }

  // --- Scroll. A one-line text box scrolls as it fills up, which would give away how much was typed, so it is skipped.
  const nativeScrollEnd = 'onscrollend' in window
  const endTimers = new Map<EventTarget, ReturnType<typeof setTimeout>>()
  const scrolled = (k: string, e: Event, path: EventTarget[], fb?: boolean) => {
    const t = path[0]
    if (isSensitivePath(path) || (t instanceof Element && t.localName === 'input')) return
    const inner = t instanceof Element && t !== document.scrollingElement ? t : null
    const [x, y] = inner ? [inner.scrollLeft, inner.scrollTop] : [scrollX, scrollY]
    const ended = fb ? { timeStamp: performance.now(), isTrusted: e.isTrusted } as Event : e
    add(k, ended, path, { x: one(x), y: one(y), sc: inner ? 'element' : 'window', ...(fb === undefined ? {} : { fb }) })
  }
  on(window, 'scroll', (e: Event, path) => {
    scrolled('scroll', e, path)
    if (nativeScrollEnd) return
    clearTimeout(endTimers.get(path[0]!))
    endTimers.set(path[0]!, setTimeout(() => {
      endTimers.delete(path[0]!)
      try { scrolled('scrollend', e, path, true) } catch { /* drop */ }
    }, 150))
  })
  if (nativeScrollEnd) on(window, 'scrollend', (e: Event, path) => scrolled('scrollend', e, path, false))

  // --- Keys. `held` maps a physical key to its press number while it is down. It stays in this page's memory.
  const held = new Map<string, number>()
  let presses = 0
  on(window, 'keydown', (e: KeyboardEvent, path) => {
    if (!isTypingAllowed(path)) return
    const pn = e.repeat ? held.get(e.code) ?? ++presses : ++presses
    held.set(e.code, pn)
    add('keydown', e, path, { kc: keyClass(e), rp: e.repeat === true, pn })
  })
  on(window, 'keyup', (e: KeyboardEvent, path) => {
    const pn = held.get(e.code)
    held.delete(e.code)
    // No press number: the key went down in a secret field, so even its release is not recorded.
    if (pn === undefined || !isTypingAllowed(path)) return
    add('keyup', e, path, { kc: keyClass(e), pn })
  })
  const keyClass = (e: KeyboardEvent) => (e.key === 'Backspace' || e.key === 'Delete' ? 'delete' : 'other')
  on(window, 'blur', (e: Event) => { if (e.target === window) held.clear() })

  on(window, 'input', (e: InputEvent, path) => {
    if (!isTypingAllowed(path)) return
    const it = e.inputType || 'none'
    add('input', e, path, { it: (INPUT_TYPES as readonly string[]).includes(it) ? it : 'other' })
  })
  on(window, 'change', (e: Event, path) => { if (isTypingAllowed(path)) add('change', e, path) })
  on(window, 'paste', (e: Event, path) => { if (isTypingAllowed(path)) add('paste', e, path) })

  // --- Page views. Routers call history.pushState, which fires no event, and we do not patch it. The Navigation API
  // reports it; where that is missing we look at the address four times a second. Query-only changes are not views.
  let path = ''
  const addView = (e: Event | null) => add('view', e, [], { rt: routeFor(path, config.routes) })
  const checkRoute = (e: Event | null) => {
    const next = currentPath(config.routing)
    if (next === path) return
    path = next
    addView(e)
  }
  const navigation = (window as unknown as { navigation?: EventTarget }).navigation
  if (navigation) on(navigation, 'currententrychange', checkRoute)
  else setInterval(() => { try { checkRoute(null) } catch { /* drop */ } }, 250)
  on(window, 'popstate', checkRoute)
  on(window, 'hashchange', checkRoute)

  // --- Leaving. Browsers differ in which of these fires last, so both flush; an empty queue sends nothing.
  on(document, 'visibilitychange', (e: Event) => {
    const hidden = document.visibilityState === 'hidden'
    add(hidden ? 'hidden' : 'visible', e, [])
    if (hidden) { held.clear(); flush(true) }
  })
  on(window, 'pagehide', () => flush(true))
  on(window, 'pageshow', (e: PageTransitionEvent) => {
    if (!e.persisted) return
    // Back from the browser's page cache. Another page may have moved the session on, or it may have expired.
    const stored = readSession()
    if (stored?.id === session.id) session = stored
    else restart(stored ?? newSession(performance.timeOrigin + performance.now(), true))
    addView(e)
  })

  claimRun()
  checkRoute(null)
}

function start(): void {
  const script = document.currentScript as HTMLScriptElement | null
  const key = script?.dataset.siteKey
  if (!script?.src || !key || !SITE_KEY_RE.test(key)) return
  const loaded = Symbol.for('agent-detection')
  if (loaded in window) return
  Object.defineProperty(window, loaded, { value: true })

  const api = new URL(script.src).origin
  const runCode = takeRunCode()
  const begin = async () => {
    // Nothing is recorded until the site's exclusions are known. No settings, no recording.
    const config = await getConfig(api, key)
    if (config) record(api, key, config, runCode)
  }
  const go = () => { begin().catch(() => {}) }
  if ((document as unknown as { prerendering?: boolean }).prerendering) document.addEventListener('prerenderingchange', go, { once: true })
  else go()
}

try { start() } catch { /* never disturb the page */ }
