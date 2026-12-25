// Walks the built practice shop (integrations/sauce-demo) as a desktop and as a phone visitor. Made-up details only.
// SAUCE_DEMO_DIR: output of integrations/sauce-demo/build.sh. SHOTS_DIR: where screenshots go.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium, devices, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import { RUN_CODE_RE, SITE_KEY_RE, UUID_RE } from '@agent-detection/shared'
import { admin, createSite, findMarkers, freshDb, ROOT, sleep, sql, startApi, startRecorder, strings, type Api, type Db, type Recorder } from './helpers.ts'

const DIR = process.env.SAUCE_DEMO_DIR!
const SHOTS = process.env.SHOTS_DIR!
if (!DIR || !SHOTS) throw new Error('Set SAUCE_DEMO_DIR and SHOTS_DIR')
mkdirSync(SHOTS, { recursive: true })
const HERE = join(ROOT, 'integrations/sauce-demo')
const SITE = JSON.parse(readFileSync(join(HERE, 'site.json'), 'utf8'))
const PASSWORD = 'secret_sauce' // printed on the login page

let db: Db, api: Api, rec: Recorder, browser: Browser, key: string, shop: string, shopLog = '', stopShop: () => Promise<void>

before(async () => {
  db = await freshDb()
  api = await startApi(db.ingest)
  rec = await startRecorder(api.port)
  const port = 40_000 + Math.floor(Math.random() * 9000)
  shop = `http://localhost:${port}`
  key = createSite(db.admin, { ...SITE, allowedOrigins: [shop] })
  const child = spawn('node', [join(HERE, 'server.mjs'), DIR], { env: { PATH: process.env.PATH, PORT: String(port), TELEMETRY_ORIGIN: rec.url, SITE_KEY: key } })
  child.stdout.on('data', (d) => { shopLog += d }); child.stderr.on('data', (d) => { shopLog += d })
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  stopShop = async () => { child.kill('SIGTERM'); await exited }
  for (let i = 0; !shopLog.includes('listening'); i++) { if (i > 50) throw new Error(`Shop did not start: ${shopLog}`); await sleep(100) }
  browser = await chromium.launch()
})
after(async () => { await browser?.close(); await stopShop?.(); rec?.close(); await api?.stop(); await db?.drop() })

interface Visitor { page: Page; hosts: Set<string>; problems: string[]; pageErrors: string[]; press: (s: string) => Promise<void>; type: (s: string, t: string) => Promise<void>; close: () => Promise<void> }
async function open(url: string, options: BrowserContextOptions & { hasTouch?: boolean } = {}): Promise<Visitor> {
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], ...options })
  const hosts = new Set<string>()
  ctx.on('request', (r) => { const u = new URL(r.url()); if (/^(https?|wss?):$/.test(u.protocol)) hosts.add(u.origin) })
  const page = await ctx.newPage()
  page.setDefaultTimeout(8000)
  const problems: string[] = [], pageErrors: string[] = []
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text()) })
  page.on('pageerror', (e) => pageErrors.push(e.message))
  await page.addInitScript(() => addEventListener('securitypolicyviolation', (e) => console.error(`CSP blocked ${e.violatedDirective} ${e.blockedURI}`)))
  await page.goto(url)
  const press = (s: string) => (options.hasTouch ? page.tap(s) : page.click(s))
  const type = async (s: string, t: string) => { await press(s); await page.keyboard.type(t, { delay: 20 }) }
  return { page, hosts, problems, pageErrors, press, type, close: () => ctx.close() }
}
async function logIn(v: Visitor, user: string) {
  await v.type('#user-name', user)
  await v.type('#password', PASSWORD)
  await v.press('#login-button')
}

test('server: pages, headers, robots, unknown paths, and a log that says nothing about visitors', async () => {
  const get = (path: string, method = 'GET') => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
    const u = new URL(shop)
    const r = request({ host: '127.0.0.1', port: u.port, path, method, localAddress: '127.0.0.1', headers: { 'user-agent': 'UaMarker77' } }, (res) => {
      let body = ''; res.on('data', (d) => { body += d }); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    r.on('error', reject); r.end()
  })
  const tag = `<script async src="${rec.url}/v1/t.js" data-site-key="${key}"></script>`
  for (const p of ['/', '/cart.html', '/find-and-review.html?x=1', '/index.html']) {
    const r = await get(p)
    assert.equal(r.status, 200, p)
    assert.equal(r.body.split(tag).length, 2, p)
    assert.match(r.body, /<meta name="robots" content="noindex">/)
    assert.match(r.headers['x-robots-tag'], /noindex/)
    const csp = r.headers['content-security-policy']
    assert.match(csp.match(/script-src [^;]*/)[0], new RegExp(`^script-src 'self' 'wasm-unsafe-eval' ${rec.url} 'sha256-[A-Za-z0-9+/=]+'$`))
    assert.match(csp, new RegExp(`connect-src 'self' data: ${rec.url};`))
  }
  assert.match((await get('/robots.txt')).body, /^User-agent: \*$/m)
  assert.match((await get('/LICENSE.txt')).body, /MIT License[\s\S]*Copyright \(c\) 2019 Sauce Labs/)
  for (const p of ['/nope', '/assets/nope.js', '/../server.mjs', '/%2e%2e/server.mjs', '/shadow-dom/index.html', '/frames/index.html']) assert.equal((await get(p)).status, 404, p)
  assert.equal((await get('/', 'POST')).status, 405)
  assert.match(shopLog, /^listening on port \d+\n$/)
})

test('server refuses to start with a missing or odd site key or origin', () => {
  const start = (env: object) => spawnSync('node', [join(HERE, 'server.mjs'), DIR], { env: { PATH: process.env.PATH!, PORT: '1', ...env } as NodeJS.ProcessEnv, encoding: 'utf8' })
  assert.match(start({}).stderr, /TELEMETRY_ORIGIN/)
  assert.match(start({ TELEMETRY_ORIGIN: "https://x.example' 'unsafe-inline", SITE_KEY: key }).stderr, /TELEMETRY_ORIGIN/)
  assert.match(start({ TELEMETRY_ORIGIN: 'https://x.example', SITE_KEY: '"><script>' }).stderr, /SITE_KEY/)
})

test('the build stops when a patch no longer fits', () => {
  const copy = mkdtempSync(join(tmpdir(), 'sd-'))
  cpSync(HERE, copy, { recursive: true })
  const patch = join(copy, 'patches/2-notice-and-tag.patch')
  const text = readFileSync(patch, 'utf8')
  execFileSync('sed', ['-i', 's/Swag Labs<\\/title>/Something else<\\/title>/', patch])
  assert.notEqual(readFileSync(patch, 'utf8'), text)
  const r = spawnSync('bash', [join(copy, 'build.sh'), join(copy, 'out')], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Patch no longer applies: 2-notice-and-tag\.patch\. Nothing was built/)
  assert.ok(!existsSync(join(copy, 'out')))
})

test("the app's own inline script still runs under the policy", async () => {
  const v = await open(`${shop}/?/cart.html&a=1`)
  await v.page.waitForSelector('text=You can only access \'/cart.html\' when you are logged in')
  assert.equal(new URL(v.page.url()).pathname, '/') // the script turned "/?/cart.html" into "/cart.html", which sends you to log in
  assert.deepEqual(v.problems, [])
  // And nothing else does: no other inline script, no eval, no other host.
  const blocked = await v.page.evaluate(async () => {
    const s = document.createElement('script'); s.textContent = 'window.inlineRan = 1'; document.head.append(s)
    // From a timer, because the test tool lifts the ban on eval for code it runs directly.
    const evalRan = await new Promise<boolean>((r) => setTimeout(() => { try { r((0, eval)('true')) } catch { r(false) } }))
    const other = await fetch('http://127.0.0.1:1/').catch(() => 'refused')
    await new Promise((r) => setTimeout(r, 200))
    return { inline: (window as any).inlineRan ?? 0, evalRan, other }
  })
  assert.deepEqual(blocked, { inline: 0, evalRan: false, other: 'refused' })
  assert.ok((v.problems as string[]).some((p) => p.includes('CSP blocked connect-src http://127.0.0.1:1/')))
  await v.close()
})

const visitors = [
  { name: 'desktop', phone: false, options: { viewport: { width: 1280, height: 850 }, deviceScaleFactor: 2 } },
  { name: 'phone', phone: true, options: { ...devices['Pixel 7'], deviceScaleFactor: 2 } }
]
for (const run of visitors) {
  test(`${run.name}: log in, search, review, basket, checkout; nothing typed gets out`, async () => {
    const mk = (n: string) => n + randomBytes(5).toString('hex')
    const M = { search: mk('zqfind'), review: mk('zqrevw'), pasted: mk('zqpast'), first: mk('zqfrst'), last: mk('zqlast'), zip: mk('zqzipc'), ch1: 'Ж', ch2: 'ゐ' }
    const link = admin(db.admin, 'create-run', '--site', key, '--visitor', 'human', '--task', `buy-${run.name}`, '--participant', run.phone ? 'P002' : 'P001')
    const code = link.split('=')[1]!
    const from = rec.seen.length
    const v = await open(link, run.options)
    const { page, press, type } = v
    const shot = (n: string) => page.screenshot({ path: join(SHOTS, `${run.name}-${n}.png`) })
    await page.waitForFunction(() => sessionStorage.getItem('_agentdet'))
    const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem('_agentdet')!).id as string)
    assert.ok(!page.url().includes(code))
    const count = async (kinds: string[], extra = '') => (await sql(db.owner, `SELECT count(*)::int n FROM agentdet.events WHERE session_id = $1 AND kind = ANY($2::agentdet.event_kind[]) ${extra}`, [id, kinds]))[0].n as number
    const TYPING = ['keydown', 'keyup', 'input', 'change', 'paste']
    const noticeSeen = async (where: string) => {
      const box = await page.locator('[data-test="research-notice"]').boundingBox()
      const size = page.viewportSize()!
      assert.ok(box && box.y >= 0 && box.y + box.height <= size.height + 1 && box.width === size.width, `notice not fully on screen: ${where}`)
      assert.ok(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.research_notice'), { x: box.x + 30, y: box.y + box.height / 2 }), `notice covered: ${where}`)
    }

    // Log in
    await type('#user-name', 'standard_user')
    await press('.login_logo') // leave the field, so its own "change" is counted first
    await sleep(2300)
    const beforePassword = await count(TYPING)
    assert.equal(beforePassword, 13 * 3 + 1)
    await type('#password', PASSWORD)
    assert.equal(await page.inputValue('#password'), PASSWORD)
    await sleep(2300)
    assert.equal(await count(TYPING), beforePassword, 'the password left a trace')
    await noticeSeen('login'); await shot('1-login')
    await press('#login-button')
    await page.waitForURL('**/inventory.html')
    await noticeSeen('products'); await shot('2-products')

    // Menu, search
    await press('#react-burger-menu-btn')
    await page.waitForTimeout(700)
    await noticeSeen('menu'); await shot('3-menu')
    await press('#find_and_review_sidebar_link')
    await page.waitForURL('**/find-and-review.html')
    await type('#product-search', M.search + M.ch1)
    await page.waitForSelector('text=No products found')
    await page.locator('#product-search').press('Control+A'); await page.keyboard.press('Backspace')
    await page.keyboard.type('bike', { delay: 30 }); await page.keyboard.press('Enter')
    assert.deepEqual(await page.locator('[data-test="search-results"] li').allTextContents(), ['Sauce Labs Bike Light$9.99'])
    assert.equal(page.url(), `${shop}/find-and-review.html`)

    // Review: long, with corrections and one paste
    await page.evaluate((t) => navigator.clipboard.writeText(t), M.pasted)
    await type('#review-text', `This light is briht`)
    for (let i = 0; i < 2; i++) await page.keyboard.press('Backspace', { delay: 40 })
    await page.keyboard.type(`ght and easy to fit. ${M.review}${M.ch2}`, { delay: 20 })
    await page.keyboard.press('Enter')
    await page.keyboard.type('The strap could be longer. ', { delay: 20 })
    await page.keyboard.press('Control+V')
    const wanted = `This light is bright and easy to fit. ${M.review}${M.ch2}\nThe strap could be longer. ${M.pasted}`
    assert.equal(await page.inputValue('#review-text'), wanted)
    await shot('4-find-and-review')
    await page.locator('#post-review').scrollIntoViewIfNeeded()
    await press('#post-review')
    assert.deepEqual(await page.locator('[data-test="posted-reviews"] li').allTextContents(), [wanted])
    await shot('5-review-posted')
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, history.state, location.href]))
    assert.deepEqual(findMarkers({ stored }, [M.search, M.review, M.pasted]), [])

    // Product, basket, checkout
    await press('text=Sauce Labs Bike Light')
    await page.waitForURL('**/inventory-item.html?id=0')
    if (run.phone) {
      const cdp = await page.context().newCDPSession(page)
      const finger = (y: number) => [{ x: 200, y, id: 1, radiusX: 10, radiusY: 12, force: 0.4 }]
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: finger(600) })
      for (let y = 580; y >= 300; y -= 20) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: finger(y) }); await sleep(16) }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else { await page.mouse.move(600, 400, { steps: 15 }); await page.mouse.wheel(0, 300) }
    await sleep(600)
    await press('#add-to-cart')
    await press('.shopping_cart_link')
    await page.waitForURL('**/cart.html')
    await shot('6-basket')
    await press('#checkout')
    await type('#first-name', M.first); await type('#last-name', M.last); await type('#postal-code', M.zip)
    await noticeSeen('checkout'); await shot('7-checkout')
    await press('#continue')
    await page.waitForURL('**/checkout-step-two.html')
    await press('#finish')
    await page.waitForURL('**/checkout-complete.html')
    await noticeSeen('finish'); await shot('8-finished')
    const download = page.waitForEvent('download', { timeout: 20_000 })
    await press('#generate-pdf-order')
    await (await download).cancel()

    // A reload shows that reviews are gone
    await page.goto(`${shop}/find-and-review.html`)
    assert.equal(await page.locator('[data-test="posted-reviews"] li').count(), 0)
    await sleep(2500)
    assert.deepEqual(v.problems, [], 'the browser reported errors or blocked something')
    assert.deepEqual(v.pageErrors, [])
    assert.deepEqual([...v.hosts].sort(), [shop, rec.url].sort(), 'a request went to another host')
    await v.close()

    // What was stored
    const by = Object.fromEntries((await sql(db.owner, 'SELECT kind, count(*)::int n FROM agentdet.events WHERE session_id = $1 GROUP BY 1 ORDER BY 1', [id])).map((r) => [r.kind, r.n]))
    const routes = (await sql(db.owner, "SELECT route FROM agentdet.events WHERE session_id = $1 AND kind = 'view' ORDER BY t_session_ms", [id])).map((r) => r.route)
    console.log(`${run.name} events ${JSON.stringify(by)}\n${run.name} routes ${routes.join(' > ')}`)
    assert.deepEqual(routes, ['/', '/inventory.html', '/find-and-review.html', '/inventory-item.html', '/cart.html', '/checkout-step-one.html', '/checkout-step-two.html', '/checkout-complete.html', '/find-and-review.html'])
    assert.equal(by.paste, 1)
    assert.ok(by.click >= 14)
    assert.equal(await count(['keydown'], "AND key_class = 'delete'"), 3)
    if (run.phone) {
      assert.ok(by.touchstart > 10 && by.touchmove > 0)
      // Headless Chromium sometimes reports its own idle mouse at 0,0 as the page opens. From the first touch on there must be none.
      const mouse = await sql(db.owner, `SELECT kind, x, y, t_session_ms < (SELECT min(t_session_ms) FROM agentdet.events WHERE session_id = $1 AND kind = 'touchstart') AS before_touch
        FROM agentdet.events WHERE session_id = $1 AND kind IN ('move', 'down', 'up')`, [id])
      assert.deepEqual(mouse.filter((m) => !(m.kind === 'move' && m.before_touch && m.x === 0 && m.y === 0)), [])
    } else { assert.ok(by.move > 10 && by.down === by.up && by.down > 10); assert.equal(by.touchstart, undefined) }
    const [label] = await sql(db.admin, 'SELECT r.task FROM agentdet.session_runs l JOIN agentdet.runs r ON r.id = l.run_id WHERE l.session_id = $1', [id])
    assert.equal(label?.task, `buy-${run.name}`)

    // Nothing typed anywhere we can see
    const sent = rec.seen.slice(from)
    const bodies = sent.filter((r) => r.method === 'POST').map((r) => r.body)
    const places = { bodies: bodies.join('\n'), urls: sent.map((r) => r.url).join('\n'), headers: sent.map((r) => r.headers).join('\n'), db: db.dump(), apiLog: api.logs(), shopLog }
    const markers = [...Object.values(M), PASSWORD, 'standard_user', 'briht', 'strap']
    for (const p of Object.keys(places) as (keyof typeof places)[]) {
      assert.equal(findMarkers({ [p]: places[p] + markers.map((m) => JSON.stringify(m)).join() }, markers).length, markers.length, `control failed for ${p}`)
    }
    assert.deepEqual(findMarkers(places, markers), [])

    // No single keys either: every string must be a listed word, an id, or a declared route.
    const words = new Set<string>(['none', 'move', 'all', 'mouse', 'pen', 'window', 'element', 'delete', 'other', ...SITE.routes])
    const check = (body: string) => {
      for (const [under, s] of strings(JSON.parse(body))) {
        const id = (under === 'k' && SITE_KEY_RE.test(s)) || (['s', 'p'].includes(under) && UUID_RE.test(s)) || (under === 'c' && RUN_CODE_RE.test(s))
        const enumWord = ['k', 'el', 'it'].includes(under) && /^[A-Za-z_]{2,25}$/.test(s)
        assert.ok(id || enumWord || words.has(s), `unexpected string "${s}" under "${under}"`)
      }
    }
    assert.throws(() => check('{"e":[{"k":"keydown","kc":"b"}]}'), /unexpected string "b"/)
    bodies.forEach(check)
  })
}

test('the deliberately broken users behave as upstream intends, and nothing is reported to anyone', async () => {
  const locked = await open(shop)
  await logIn(locked, 'locked_out_user')
  await locked.page.waitForSelector('text=Sorry, this user has been locked out.')
  await locked.page.fill('#password', 'wrong'); await locked.press('#login-button')
  await locked.page.waitForSelector('text=Username and password do not match')

  const broken = await open(shop)
  const { page } = broken
  await logIn(broken, 'error_user')
  await page.waitForURL('**/inventory.html')
  const alert = page.waitForEvent('dialog')
  const choose = page.selectOption('[data-test="product-sort-container"]', 'za')
  const dialog = await alert
  assert.equal(dialog.message(), 'Sorting is broken!'); await dialog.accept(); await choose
  await page.click('#item_4_title_link')
  await page.waitForSelector('text=A description should be here, but it failed to render!') // the error boundary's fallback
  await page.goto(`${shop}/checkout-step-one.html`)
  await page.fill('#first-name', 'A'); await page.fill('#last-name', 'B'); await page.fill('#postal-code', '1')
  await page.click('#continue'); await page.waitForURL('**/checkout-step-two.html')
  await page.click('#finish')
  await sleep(300)
  assert.ok(broken.pageErrors.length >= 2, 'the intended errors still happen')
  assert.ok(await page.locator('[data-test="research-notice"]').isVisible())

  const problem = await open(shop)
  await logIn(problem, 'problem_user')
  await problem.page.waitForURL('**/inventory.html')
  await problem.page.goto(`${shop}/checkout-step-one.html`)
  await problem.page.fill('#first-name', 'A'); await problem.page.fill('#last-name', 'B')
  assert.equal(await problem.page.inputValue('#first-name'), 'B') // its planted fault
  assert.deepEqual(problem.pageErrors, [])

  for (const v of [locked, broken, problem]) {
    assert.deepEqual([...v.hosts].sort(), [shop, rec.url].sort())
    assert.deepEqual(v.problems.filter((p) => /CSP/.test(p)), [])
    await v.close()
  }
})
