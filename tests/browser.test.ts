// Runs the real script in Chromium against the real API and Postgres. The host page is a FIXTURE (tests/fixtures/page.ts).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { chromium, devices, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright'
import { CAPS, ELEMENTS, INPUT_TYPES, KEY_CLASSES, POINTERS, RUN_CODE_RE, SCROLL_TARGETS, SITE_KEY_RE, UUID_RE } from '@agent-detection/shared'
import { fixture } from './fixtures/page.ts'
import { admin, createSite, findMarkers, freshDb, serve, sleep, sql, startApi, startRecorder, strings, type Api, type Db, type Recorder } from './helpers.ts'

let db: Db, api: Api, rec: Recorder, shop: { url: string; close: () => void }, browser: Browser, key: string
const ROUTES = ['/', '/item/:id', '/cart']

before(async () => {
  db = await freshDb()
  api = await startApi(db.ingest)
  rec = await startRecorder(api.port)
  // ?site=KEY serves the same page with another site's key
  shop = await serve((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(
    fixture(`<script async src="${rec.url}/v1/t.js" data-site-key="${new URL(req.url!, 'http://x').searchParams.get('site') ?? key}"></script>`)))
  key = createSite(db.admin, { name: 'fixture', allowedOrigins: [shop.url], routing: 'path', routes: ROUTES, excludedSelectors: ['.site-excluded'] })
  browser = await chromium.launch()
})
after(async () => { await browser.close(); shop.close(); rec.close(); await api.stop(); await db.drop() })

interface Visit { ctx: BrowserContext; page: Page; id: () => Promise<string>; events: (kinds?: string[]) => Promise<any[]>; end: () => Promise<void> }
async function visit(path = '/', opts: BrowserContextOptions = {}, init?: () => void): Promise<Visit> {
  const ctx = await browser.newContext(opts)
  if (init) await ctx.addInitScript(init)
  const page = await ctx.newPage()
  const noise: string[] = []
  page.on('console', (m) => noise.push(m.text()))
  page.on('pageerror', (e) => noise.push(String(e)))
  await page.goto(shop.url + path)
  await page.waitForFunction(() => sessionStorage.getItem('_agentdet'))
  const id = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('_agentdet')!).id as string)
  const first = await id()
  return {
    ctx, page, id,
    events: async (kinds) => {
      await sleep(2300) // longer than the 2 second batch timer
      const rows = await sql(db.owner, 'SELECT * FROM agentdet.events WHERE session_id = $1 ORDER BY t_session_ms, seq, i', [first])
      return kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows
    },
    end: async () => { assert.deepEqual(noise, [], 'the page saw errors or console output'); await ctx.close() }
  }
}
const TYPING = ['keydown', 'keyup', 'input', 'change', 'paste']
const pasteInto = (page: Page, selector: string, text: string) => page.locator(selector).evaluate((el, t) => {
  // A real clipboard paste: put the text on the clipboard with a copy, then let the browser paste it (Ctrl+V below).
  const ta = document.createElement('textarea'); ta.setAttribute('data-telemetry', 'off'); ta.value = t; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove()
  ;(el as HTMLElement).focus()
}, text).then(() => page.keyboard.press('Control+V'))

/** Every string the browser sent must be a listed word, an id, or a declared route. */
function assertOnlyKnownStrings(bodies: string[]) {
  const words = new Set<string>([...ELEMENTS, ...POINTERS, ...SCROLL_TARGETS, ...KEY_CLASSES, ...INPUT_TYPES, ...CAPS, ...ROUTES, 'other',
    'move', 'down', 'up', 'click', 'scroll', 'scrollend', 'keydown', 'keyup', 'input', 'change', 'paste', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'visible', 'hidden', 'view'])
  let n = 0
  for (const body of bodies) {
    for (const [under, s] of strings(JSON.parse(body))) {
      n++
      assert.ok(words.has(s) || (under === 'k' && SITE_KEY_RE.test(s)) || (['s', 'p'].includes(under) && UUID_RE.test(s)) || (under === 'c' && RUN_CODE_RE.test(s)), `unexpected string "${s}" under "${under}"`)
    }
  }
  return n
}

test('a+b. nothing typed, pasted or searched leaves the browser; secret fields leave no trace at all', async () => {
  const mk = (n: string) => `${n}${randomBytes(5).toString('hex')}`
  const M = {
    text: mk('zqtext'), area: mk('zqarea'), pw: mk('zqpass'), toggled: mk('zqtogg'), card: '4929' + Array.from(randomBytes(12), (b) => b % 10).join(''),
    cvv: '8461', ac: '5386' + Array.from(randomBytes(12), (b) => b % 10).join(''), label: mk('zqlabl'), off: mk('zqoffx'), excl: mk('zqexcl'),
    paste: mk('zqpast'), pwpaste: mk('zqpwpa'), query: mk('zqquer'), hash: mk('zqhash'), shadow: mk('zqshad'), shadowpw: mk('zqshpw'), closed: mk('zqclos'),
    // single characters that appear nowhere in the format, to catch one-key leaks
    ch1: 'Ж', ch2: 'ゐ', ch3: '¤'
  }
  const from = rec.seen.length
  const v = await visit(`/item/77?q=${M.query}#frag-${M.hash}`, { permissions: ['clipboard-read', 'clipboard-write'] })
  const { page } = v
  await page.click('#normal'); await page.keyboard.type(M.text + M.ch1, { delay: 5 })
  await page.click('#area'); await page.keyboard.type(M.area + M.ch2, { delay: 5 })
  await pasteInto(page, '#normal', M.paste)
  assert.ok((await page.inputValue('#normal')).includes(M.paste), 'the paste really happened')
  await page.evaluate((q) => history.pushState({}, '', `/cart?again=${q}`), M.query)
  await page.click('#btn') // leave the normal field first: leaving it fires its own, legitimate "change"
  const normal = await v.events(TYPING)
  assert.deepEqual([normal.at(-1).kind, normal.at(-1).element], ['change', 'text_input'])
  assert.ok(normal.length > 100)

  const secret: [string, string][] = [['#pw', M.pw + M.ch3], ['#card', M.card], ['#cvv', M.cvv], ['#ac', M.ac], ['#bylabel', M.label], ['#off', M.off], ['#excl', M.excl]]
  for (const [sel, value] of secret) {
    await page.click(sel); await page.keyboard.type(value, { delay: 2 })
    assert.equal(await page.inputValue(sel), value)
  }
  await page.click('#toggle'); await page.keyboard.type('abc')
  await page.click('#show')
  assert.equal(await page.getAttribute('#toggle', 'type'), 'text')
  await page.click('#toggle'); await page.keyboard.type(M.toggled); await page.keyboard.press('Backspace')
  await pasteInto(page, '#pw', M.pwpaste)
  await page.keyboard.press('Tab')
  await page.locator('#sp').click(); await page.keyboard.type('x')
  await page.locator('#sb').click()
  await page.locator('#sp').click(); await page.keyboard.type(M.shadowpw)
  for (const id of ['closed', 'closedbox']) { await page.evaluate((i) => (window as any)[`focus_${i}`](), id); await page.keyboard.type(M.closed) }
  const extra = (await v.events(TYPING)).slice(normal.length)
  assert.deepEqual(extra.map((r) => [r.kind, r.element]), [], 'secret fields added typing events')
  // The pointer is dropped on those fields too: a click on an on-screen key would give the digit away.
  const before = (await v.events(['down', 'up', 'click'])).length
  await page.click('#offbtn')
  assert.equal((await v.events(['down', 'up', 'click'])).length, before)

  // Show-password pressed before the field was ever touched.
  const w = await visit()
  await w.page.click('#show'); await w.page.click('#toggle'); await w.page.keyboard.type(M.toggled)
  assert.equal((await w.events(TYPING)).length, 0)
  await w.end()

  // An ordinary field in an open shadow root is recorded.
  await page.locator('#sn').click(); await page.keyboard.type(M.shadow)
  assert.ok((await v.events(TYPING)).length > normal.length)
  await v.end()

  const sent = rec.seen.slice(from)
  const bodies = sent.filter((r) => r.method === 'POST').map((r) => r.body)
  const places = { bodies: bodies.join('\n'), urls: sent.map((r) => r.url).join('\n'), headers: sent.map((r) => r.headers).join('\n'), db: db.dump(), logs: api.logs() }
  assert.ok(places.bodies.length > 10_000 && places.db.includes('INSERT INTO agentdet.events'), 'there is something to search')

  // Control: plant every marker in each place and require the search to find all of them.
  const markers = Object.values(M)
  for (const place of Object.keys(places) as (keyof typeof places)[]) {
    const planted = { [place]: places[place] + markers.map((m) => JSON.stringify({ v: m })).join() }
    assert.equal(findMarkers(planted, markers).length, markers.length, `control failed for ${place}`)
  }
  for (const m of markers.filter((m) => m.length >= 6)) { // and in disguise
    assert.equal(findMarkers({ x: Buffer.from(m).toString('base64') }, [m]).length, 1)
    assert.equal(findMarkers({ x: Buffer.from(m).toString('hex') }, [m]).length, 1)
  }
  // Four digits can turn up by chance inside ids, so the short CVV is looked for as a whole JSON or SQL value.
  const long = markers.filter((m) => m !== M.cvv)
  assert.deepEqual(findMarkers(places, long), [])
  assert.doesNotMatch(places.bodies, new RegExp(`[":,]${M.cvv}[",}]`))
  assert.doesNotMatch(places.db, new RegExp(`[(', ]${M.cvv}[', )]`))

  // Control for the string check, then the check itself.
  const poisoned = JSON.parse(bodies.find((b) => b.includes('"keydown"'))!)
  poisoned.e[0].kc = 'q'
  assert.throws(() => assertOnlyKnownStrings([JSON.stringify(poisoned)]), /unexpected string "q"/)
  assert.ok(assertOnlyKnownStrings(bodies) > 500)
})

test('b. normal typing gives the expected counts, pairs and timings', async () => {
  const v = await visit()
  await v.page.click('#normal')
  await v.page.keyboard.type('hello', { delay: 60 })
  await v.page.keyboard.press('Backspace', { delay: 60 })
  await v.page.keyboard.down('a'); await v.page.keyboard.down('a'); await v.page.keyboard.up('a') // held key repeats
  await v.page.keyboard.press('Tab')
  const e = await v.events(TYPING)
  const of = (k: string) => e.filter((r) => r.kind === k)
  assert.equal(of('keydown').length, 9)
  assert.equal(of('keyup').length, 8) // one fewer than keydown: the auto-repeat has no release of its own
  assert.equal(of('input').length, 8)
  assert.equal(of('change').length, 1)
  assert.deepEqual(of('input').map((r) => r.input_type), [...Array(5).fill('insertText'), 'deleteContentBackward', 'insertText', 'insertText'])
  assert.deepEqual(of('keydown').map((r) => r.key_class), [...Array(5).fill('other'), 'delete', 'other', 'other', 'other'])
  assert.deepEqual(of('keydown').map((r) => r.key_repeat), [...Array(7).fill(false), true, false])
  assert.deepEqual(of('keydown').map((r) => r.press_no), [1, 2, 3, 4, 5, 6, 7, 7, 8])
  assert.ok(e.every((r) => r.trusted === true))
  const down = new Map(of('keydown').map((r) => [r.press_no, r.t_page_ms]))
  for (const up of of('keyup').slice(0, 6)) {
    const held = up.t_page_ms - down.get(up.press_no)
    assert.ok(held >= 55 && held < 400, `key held ${held} ms, asked for 60`)
  }
  await v.end()
})

test('b. a key pressed in a normal field and released in a password field, and the reverse, leaves no unpaired trace', async () => {
  const v = await visit()
  await v.page.focus('#area'); await v.page.keyboard.press('Tab') // down in the text area, up in the password field
  await v.page.focus('#show'); await v.page.keyboard.press('Shift+Tab') // moves back into the toggled password field
  await v.page.keyboard.press('Shift+Tab') // password to password
  await v.page.keyboard.press('Shift+Tab') // down in a password field, Tab released in the text area
  const e = await v.events(['keydown', 'keyup'])
  const downs = new Set(e.filter((r) => r.kind === 'keydown').map((r) => r.press_no))
  assert.ok(downs.size > 0)
  for (const r of e.filter((x) => x.kind === 'keyup')) assert.ok(downs.has(r.press_no))
  assert.equal(e.length, 3, JSON.stringify(e.map((r) => [r.kind, r.element]))) // Tab down on the text area; Shift and Tab down on the button
  await v.end()
})

test('c. mouse: positions, buttons, element kinds, scripted events marked, no double counting', async () => {
  const v = await visit()
  const box = (await v.page.locator('#btnicon').boundingBox())!
  await v.page.mouse.move(10, 10)
  await v.page.mouse.move(box.x + 4, box.y + 4, { steps: 10 })
  await v.page.mouse.down(); await v.page.mouse.up()
  await v.page.mouse.click(box.x + 4, box.y + 4, { button: 'right' })
  await v.page.evaluate(() => document.getElementById('btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 3, clientY: 4 })))
  const e = await v.events()
  const down = e.filter((r) => r.kind === 'down')
  assert.deepEqual(down.map((r) => [r.button, r.element, r.pointer, r.trusted]), [[0, 'button', 'mouse', true], [2, 'button', 'mouse', true], [0, 'button', 'mouse', false]])
  assert.ok(Math.abs(down[0].x - box.x - 4) < 0.1 && Math.abs(down[0].y - box.y - 4) < 0.1)
  assert.equal(e.filter((r) => r.kind === 'up').length, 2)
  const moves = e.filter((r) => r.kind === 'move')
  assert.ok(moves.length >= 8 && moves.length <= 12, `${moves.length} moves for 11 or 12 real ones`)
  assert.ok(moves.every((r) => r.button === null))
  assert.equal(e.filter((r) => r.kind.startsWith('touch')).length, 0)
  await v.end()
})

test('click: real, scripted and keyboard clicks are a time only; secret places give nothing', async () => {
  const v = await visit()
  const clicks = async () => (await v.events(['click'])).map((r) => [r.element, r.trusted])
  await v.page.click('#btnicon')
  await v.page.evaluate(() => document.getElementById('btn')!.click())
  await v.page.focus('#btn'); await v.page.keyboard.press('Enter')
  const e = await v.events(['click'])
  assert.deepEqual(e.map((r) => [r.element, r.trusted]), [['button', true], ['button', false], ['button', true]])
  for (const r of e) for (const f of ['x', 'y', 'pointer', 'button', 'press_no', 'input_type', 'touch_count', 'route']) assert.equal(r[f], null, f)
  assert.equal((await v.events(['down'])).length, 1, 'element.click() leaves no pointer event, which is why click exists')

  await v.page.click('#pw'); await v.page.click('#card'); await v.page.click('#offbtn'); await v.page.click('#excl')
  await v.page.evaluate(() => { for (const id of ['pw', 'offbtn']) document.getElementById(id)!.click() })
  assert.equal((await clicks()).length, 3)

  // Enter in a form makes the browser click the submit button. From a password field that would time a key press in it.
  await v.page.evaluate(() => {
    document.body.insertAdjacentHTML('afterbegin', '<form id="f" onsubmit="event.preventDefault();window.sent=(window.sent||0)+1"><input id="fu"><input id="fp" type="password"><button>Log in</button></form>')
  })
  await v.page.focus('#fp'); await v.page.keyboard.press('Enter')
  assert.equal((await clicks()).length, 3)
  await v.page.focus('#fu'); await v.page.keyboard.press('Enter')
  assert.equal(await v.page.evaluate(() => (window as any).sent), 2, 'both Enters did submit')
  assert.equal((await clicks()).length, 4)
  // A script clicking while the cursor is in the password field is still seen.
  await v.page.focus('#fp'); await v.page.evaluate(() => document.getElementById('btn')!.click())
  assert.equal((await clicks()).length, 5)

  // Documented: the browser reports a click on a label twice, once for the label and once for its field.
  const box = (await v.page.locator('label:has(#chk)').boundingBox())!, tick = (await v.page.locator('#chk').boundingBox())!
  await v.page.mouse.click((tick.x + tick.width + box.x + box.width) / 2, box.y + box.height / 2)
  assert.deepEqual((await clicks()).slice(5), [['other', true], ['checkbox', true]])
  await v.end()
})

test('c. touch on a phone: touch rows only, two fingers, no imitation mouse', async () => {
  const v = await visit('/', devices['Pixel 7'])
  const box = (await v.page.locator('#btn').boundingBox())!
  await v.page.tap('#btn')
  const cdp = await v.ctx.newCDPSession(v.page)
  const area = (await v.page.locator('#area').boundingBox())! // an ordinary field; the page also has excluded ones
  const [ax, ay] = [area.x + 20, area.y + 10]
  const p = (x: number, y: number, id: number) => ({ x, y, id, radiusX: 9, radiusY: 11, force: 0.5 })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p(box.x + 2, box.y + 2, 1)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p(box.x + 2, box.y + 2, 1), p(ax, ay, 2)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p(box.x + 12, box.y + 2, 1), p(ax + 20, ay, 2)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p(ax, ay, 3)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
  const e = await v.events()
  const kinds = e.map((r) => r.kind)
  assert.equal(kinds.filter((k) => ['move', 'down', 'up'].includes(k)).length, 0, kinds.join())
  const near = (n: number, m: number) => Math.abs(n - m) < 0.2
  const moves = e.filter((r) => r.kind === 'touchmove') // one action, two fingers on two elements: one row each
  assert.equal(moves.length, 2)
  assert.ok(near(moves[0].x, box.x + 12) && near(moves[1].x, ax + 20), JSON.stringify(moves.map((r) => [r.x, r.y])))
  assert.equal(kinds.filter((k) => k === 'touchcancel').length, 1)
  assert.equal(Math.max(...e.map((r) => r.touch_count ?? 0)), 2)
  const sized = e.find((r) => r.touch_rx === 9)
  assert.deepEqual([sized.touch_ry, sized.touch_force], [11, 0.5])

  // One finger on an ordinary field and one on a password field: the second finger's position must not appear.
  const n = e.length
  const pw = (await v.page.locator('#pw').boundingBox())!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p(pw.x + 30, pw.y + 5, 4)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p(pw.x + 30, pw.y + 5, 4), p(ax, ay, 5)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p(pw.x + 40, pw.y + 5, 4), p(ax + 9, ay, 5)] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  const later = (await v.events()).slice(n)
  assert.equal(later.length, 3)
  assert.ok(later.every((r) => near(r.y, ay)), JSON.stringify(later.map((r) => [r.kind, r.x, r.y])))
  await v.end()
})

test('c. scroll: window and inner box, native end once each; timer end where the browser has none', async () => {
  const run = async (v: Visit) => {
    await v.page.mouse.move(400, 500)
    await v.page.mouse.wheel(0, 400); await sleep(500)
    await v.page.evaluate(() => scrollTo(0, 0)); await sleep(500)
    await v.page.evaluate(() => { document.getElementById('box')!.scrollTop = 50 }); await sleep(500)
    return v.events(['scroll', 'scrollend'])
  }
  const native = await visit()
  const a = await run(native)
  const ends = a.filter((r) => r.kind === 'scrollend')
  assert.deepEqual(ends.map((r) => [r.scroll_on, r.y, r.fallback]), [['window', 400, false], ['window', 0, false], ['element', 50, false]])
  assert.ok(a.filter((r) => r.kind === 'scroll').length >= 3)
  await native.end()

  const old = await visit('/', {}, () => { delete (window as any).onscrollend })
  assert.equal(await old.page.evaluate(() => 'onscrollend' in window), false)
  const b = (await run(old)).filter((r) => r.kind === 'scrollend')
  assert.deepEqual(b.map((r) => [r.scroll_on, r.y, r.fallback]), [['window', 400, true], ['window', 0, true], ['element', 50, true]])
  await old.end()
})

test('c. a one-line box that scrolls as it fills does not give away its length', async () => {
  const v = await visit()
  await v.page.click('#normal'); await v.page.keyboard.type('x'.repeat(80))
  assert.ok(await v.page.locator('#normal').evaluate((el) => el.scrollLeft) > 0, 'the box did scroll')
  assert.equal((await v.events(['scroll', 'scrollend'])).length, 0)
  await v.end()
})

test('c. paste is a time only; scripted input is marked', async () => {
  const v = await visit('/', { permissions: ['clipboard-read', 'clipboard-write'] })
  await pasteInto(v.page, '#area', 'anything')
  await v.page.locator('#normal').evaluate((el: HTMLInputElement) => { el.value = 'set by script'; el.dispatchEvent(new Event('input', { bubbles: true })) })
  await v.page.selectOption('#sel', 'blue')
  const e = await v.events()
  const [paste] = e.filter((r) => r.kind === 'paste')
  assert.equal(e.filter((r) => r.kind === 'paste').length, 1)
  assert.deepEqual([paste.element, paste.trusted, paste.input_type, paste.x], ['textarea', true, null, null])
  assert.deepEqual(e.filter((r) => r.kind === 'input').map((r) => [r.element, r.input_type, r.trusted]).slice(0, 2), [['textarea', 'insertFromPaste', true], ['text_input', 'none', false]])
  assert.ok(e.some((r) => r.kind === 'change' && r.element === 'select'))
  await v.end()
})

test('c. visibility and leaving: hidden and visible are recorded and the queue is sent at once', async () => {
  const v = await visit()
  await sleep(2300)
  const count = async () => (await sql(db.owner, 'SELECT count(*)::int n FROM agentdet.events WHERE session_id = $1', [id]))[0].n
  const id = await v.id()
  // Headless Chromium never hides a tab by itself, so the state is set and the event sent by hand.
  await v.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) })
  await sleep(400) // well under the 2 second timer
  assert.ok((await v.events(['hidden'])).length === 1)
  await v.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')) })
  assert.equal((await v.events(['visible'])).length, 1)

  // A real departure: type, then close the page straight away.
  const n = await count()
  await v.page.click('#normal'); await v.page.keyboard.type('abc')
  await v.page.goto('about:blank')
  await sleep(500)
  const after = await count()
  assert.ok(after - n >= 9, `only ${after - n} events arrived after leaving`)
  await v.end()
})

test('c. SPA navigation: templates only, history not patched, query-only changes ignored', async () => {
  for (const withNavigationApi of [true, false]) {
    const v = await visit('/?utm=secret', {}, withNavigationApi ? undefined : () => { Object.defineProperty(window, 'navigation', { value: undefined }) })
    await v.page.click('#nav') // pushState to /item/42?ref=x
    await sleep(400)
    await v.page.evaluate(() => history.replaceState({}, '', '/item/42?ref=y')); await sleep(400)
    await v.page.evaluate(() => history.pushState({}, '', '/private/ada@example.com')); await sleep(400)
    await v.page.goBack(); await sleep(400)
    const views = await v.events(['view'])
    assert.deepEqual(views.map((r) => r.route), ['/', '/item/:id', 'other', '/item/:id'], `Navigation API: ${withNavigationApi}`)
    assert.ok(await v.page.evaluate(() => /native code/.test(String(history.pushState)) && /native code/.test(String(history.replaceState)) && /native code/.test(String(fetch)) && /native code/.test(String(EventTarget.prototype.addEventListener))))
    await v.end()
  }
})

test('c. retries: server errors, lost replies and duplicates end up stored once; gives up after a few tries', async () => {
  const v = await visit()
  await sleep(2300)
  const id = await v.id()
  const tries = new Map<string, number>()
  const count = (body: string) => { const b = JSON.parse(body); const k = `${b.p}/${b.q}`; tries.set(k, (tries.get(k) ?? 0) + 1); return tries.get(k)! }
  rec.fault = ({ url, body }) => (url === '/v1/events' && body.includes(id) ? ([503, 'lose-reply'] as const)[count(body) - 1] : undefined)
  try {
    await v.page.click('#normal'); await v.page.keyboard.type('retry')
    await sleep(6500)
    assert.deepEqual([...tries.values()], [3])
    const e = await v.events(['keydown'])
    assert.equal(e.length, 5)
    const dup = rec.seen.filter((r) => r.url === '/v1/events' && r.body.includes(id) && r.body.includes('keydown'))
    assert.deepEqual(dup.map((r) => r.status), [503, 204, 204])
    assert.equal(new Set(dup.map((r) => r.body)).size, 1, 'a retry must be the same batch')

    tries.clear()
    rec.fault = ({ url, body }) => { if (url === '/v1/events' && body.includes(id)) { count(body); return 503 } return undefined }
    await v.page.keyboard.type('x')
    await sleep(10_500)
    assert.deepEqual([...tries.values()], [4]) // first try and three retries
    rec.fault = () => undefined
    await v.page.keyboard.type('y')
    await v.events()
    const seqs = (await sql(db.owner, 'SELECT seq FROM agentdet.batches WHERE session_id = $1 ORDER BY seq', [id])).map((r) => r.seq)
    assert.deepEqual(seqs, [0, 1, 3], 'the lost batch shows as a gap')
  } finally { rec.fault = () => undefined }
  assert.ok(await v.page.evaluate(() => (window as any).pageErrors.length === 0))
  await v.ctx.close() // the browser itself logs failed requests to the console, so v.end() would object
})

test('c. one session clock across page loads; windows and page ids follow it', async () => {
  const v = await visit()
  const id = await v.id()
  await v.page.click('#btn')
  await sleep(5500)
  await v.page.goto(`${shop.url}/cart`)
  await v.page.waitForFunction(() => performance.now() > 500)
  assert.equal(await v.id(), id)
  await v.page.click('#btn')
  await sleep(2300)
  const e = await v.events(['down'])
  assert.equal(e.length, 2)
  assert.notEqual(e[0].page_id, e[1].page_id)
  assert.ok(e[1].t_page_ms < 3000 && e[1].t_session_ms > 5500, JSON.stringify([e[1].t_page_ms, e[1].t_session_ms]))
  assert.equal(e[0].window_5s, 0)
  for (const r of e) assert.equal(r.window_5s, Math.floor(r.t_session_ms / 5000))
  assert.ok(e[1].window_5s >= 1)
  assert.equal((await sql(db.owner, 'SELECT count(*)::int n FROM agentdet.sessions WHERE id = $1', [id]))[0].n, 1)
  await v.end()
})

test('c. 30 minutes idle starts a new session', async () => {
  const v = await visit()
  const id = await v.id()
  await v.page.click('#btn')
  await sleep(2300)
  await v.page.evaluate(() => { const real = Date.now; Date.now = () => real() + 31 * 60_000 })
  await v.page.click('#btn')
  await sleep(2300)
  const next = await v.id()
  assert.notEqual(next, id)
  const e = await sql(db.owner, 'SELECT kind, t_page_ms, route FROM agentdet.events WHERE session_id = $1 ORDER BY seq, i', [next])
  assert.ok(e.some((r) => r.kind === 'view' && r.route === '/') && e.some((r) => r.kind === 'down'))
  assert.ok(e.every((r) => r.t_page_ms < 3000))
  await v.ctx.close()
})

test('c. the volume cap keeps the quieter events and is recorded', async () => {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto(shop.url); await page.waitForFunction(() => sessionStorage.getItem('_agentdet'))
  await page.evaluate(() => { const s = JSON.parse(sessionStorage.getItem('_agentdet')!); s.moves = 29_998; sessionStorage.setItem('_agentdet', JSON.stringify(s)) })
  // Leaving saves the page's own numbers, so change them again before the next page's script reads them.
  await ctx.addInitScript(() => { const s = JSON.parse(sessionStorage.getItem('_agentdet') ?? 'null'); if (s) { s.moves = 29_998; sessionStorage.setItem('_agentdet', JSON.stringify(s)) } })
  await page.goto(shop.url); await sleep(500)
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem('_agentdet')!).id)
  await page.mouse.move(5, 5); await page.mouse.move(100, 5, { steps: 20 }); await page.click('#btn')
  await sleep(2300)
  const e = await sql(db.owner, 'SELECT kind FROM agentdet.events WHERE session_id = $1', [id])
  assert.equal(e.filter((r) => r.kind === 'move').length, 2)
  assert.equal(e.filter((r) => r.kind === 'down').length, 1)
  assert.ok((await sql(db.owner, "SELECT 1 FROM agentdet.batches WHERE session_id = $1 AND cap = 'move'", [id])).length >= 1)
  await ctx.close()
})

test('test-run link: sent apart from events, removed from the address bar, label stored', async () => {
  const link = admin(db.admin, 'create-run', '--site', key, '--visitor', 'human', '--task', 'buy-backpack', '--participant', 'P042')
  const code = link.split('=')[1]!
  const v = await visit(`/?a=1%2B1&run=${code}&b=x#top`)
  assert.equal(v.page.url(), `${shop.url}/?a=1%2B1&b=x#top`)
  const id = await v.id()
  await v.page.click('#btn')
  const events = await v.events()
  const [row] = await sql(db.admin, 'SELECT r.participant_code AS p FROM agentdet.session_runs l JOIN agentdet.runs r ON r.id = l.run_id WHERE l.session_id = $1', [id])
  assert.equal(row.p, 'P042')
  const withCode = rec.seen.filter((r) => (r.url + r.body + r.headers).includes(code))
  assert.deepEqual(withCode.map((r) => r.url), ['/v1/run'])
  assert.ok(!JSON.stringify(events).includes('P042'))
  assert.equal(await v.page.evaluate(() => JSON.parse(sessionStorage.getItem('_agentdet')!).run), undefined)
  // Somebody else opening the same link is recorded but not labelled.
  const w = await visit(`/?run=${code}`)
  const other = await w.id()
  assert.notEqual(other, id)
  assert.ok((await w.events()).length > 0)
  assert.equal((await sql(db.admin, 'SELECT 1 FROM agentdet.session_runs WHERE session_id = $1', [other])).length, 0)
  await v.end(); await w.end()
})

test('fails closed and quietly: bad selector, unknown key, API down, storage blocked, sample rate 0', async () => {
  const bad = createSite(db.admin, { name: 'bad', allowedOrigins: [shop.url], routing: 'path', routes: ['/'], excludedSelectors: ['###'] })
  const none = createSite(db.admin, { name: 'none', allowedOrigins: [shop.url], routing: 'path', routes: ['/'], excludedSelectors: [], sampleRate: 0 })
  const tagged = async (k: string, init?: () => void, fault?: number) => {
    const ctx = await browser.newContext()
    if (init) await ctx.addInitScript(init)
    const page = await ctx.newPage()
    const from = rec.seen.length
    if (fault) rec.fault = () => fault
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(`${shop.url}/?site=${k}`); await sleep(500)
    await page.click('#normal'); await page.keyboard.type('hi'); await sleep(2300)
    rec.fault = () => undefined
    const seen = rec.seen.slice(from)
    assert.ok(seen.some((r) => r.url.startsWith('/v1/')), 'the script or its settings were asked for')
    assert.equal(seen.filter((r) => r.url === '/v1/events').length, 0)
    assert.deepEqual(errors, [])
    assert.equal(await page.inputValue('#normal'), 'hi')
    await ctx.close()
  }
  await tagged(bad)
  await tagged(none)
  await tagged(`pk_${'q'.repeat(24)}`)
  await tagged(key, undefined, 503)
  await tagged(key, () => { Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('blocked') } }) })
})
