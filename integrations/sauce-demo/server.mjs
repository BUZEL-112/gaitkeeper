// Serves the built shop. No access log, no addresses kept, no dependencies.
// Usage: TELEMETRY_ORIGIN=https://... SITE_KEY=pk_... PORT=3000 node server.mjs BUILD_DIR
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, relative, sep } from 'node:path'
import { gzipSync } from 'node:zlib'

const stop = (why) => { console.error(why); process.exit(1) }
const { TELEMETRY_ORIGIN = '', SITE_KEY = '', PORT = '3000', HOST = '127.0.0.1' } = process.env
const root = process.argv[2] ?? stop('Which build directory?')
if (!URL.canParse(TELEMETRY_ORIGIN) || new URL(TELEMETRY_ORIGIN).origin !== TELEMETRY_ORIGIN) stop('TELEMETRY_ORIGIN must look like https://telemetry.example, with no path')
if (!/^pk_[a-z0-9]{24}$/.test(SITE_KEY)) stop('SITE_KEY must look like pk_ followed by 24 letters or digits')

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon'
}

let html = readFileSync(join(root, 'index.html'), 'utf8')
if (html.split('<!-- telemetry-tag -->').length !== 2) stop('index.html has no single place for the telemetry tag')
html = html.replace('<!-- telemetry-tag -->', `<script async src="${TELEMETRY_ORIGIN}/v1/t.js" data-site-key="${SITE_KEY}"></script>`)

// The app has one small inline script. Allow exactly that text, by its hash, and no other inline script.
const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64')}'`)

const HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'", 
    // The "Generate PDF order" button runs WebAssembly stored inside the app's own files: allow that, but still no eval().
    `script-src 'self' 'wasm-unsafe-eval' ${TELEMETRY_ORIGIN} ${inline.join(' ')}`, `connect-src 'self' data: ${TELEMETRY_ORIGIN}`,
    "style-src 'self' 'unsafe-inline'", // the icon library adds a <style> element
    "img-src 'self' data:", "font-src 'self'", "manifest-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"
  ].join('; '),
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000'
}

// Everything is read once at the start, so a request can only ever get one of these files.
const files = new Map()
const add = (path, body, cache) => {
  const type = TYPES[extname(path)] ?? 'application/octet-stream'
  files.set(path, { type, cache, body, gzip: /^text|json|svg/.test(type) ? gzipSync(body) : null })
}
for (const f of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!f.isFile()) continue
  const path = '/' + relative(root, join(f.parentPath, f.name)).split(sep).join('/')
  add(path, readFileSync(join(f.parentPath, f.name)), path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600')
}
add('/index.html', Buffer.from(html), 'no-cache')
add('/robots.txt', readFileSync(new URL('robots.txt', import.meta.url)), 'public, max-age=3600')

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { ...HEADERS, Allow: 'GET, HEAD' }).end()
  const path = req.url.split('?', 1)[0]
  // Pages such as /cart.html exist only inside the app, so they all get index.html.
  const file = files.get(path) ?? (/^\/([a-z0-9-]+\.html)?$/.test(path) ? files.get('/index.html') : undefined)
  if (!file) return res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
  const zip = file.gzip && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')
  const body = zip ? file.gzip : file.body
  res.writeHead(200, {
    ...HEADERS, 'Content-Type': file.type, 'Cache-Control': file.cache, 'Content-Length': body.length, Vary: 'Accept-Encoding', ...(zip ? { 'Content-Encoding': 'gzip' } : {})
  }).end(req.method === 'HEAD' ? undefined : body)
})
server.listen(Number(PORT), HOST, () => console.log(`listening on port ${PORT}`))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(() => process.exit(0)); server.closeIdleConnections() })
