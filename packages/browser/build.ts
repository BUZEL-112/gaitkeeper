import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
await build({
  entryPoints: [here('src/main.ts')], outfile: here('dist/t.js'),
  bundle: true, minify: true, format: 'iife', target: ['es2020'], legalComments: 'none', logLevel: 'warning'
})
const out = readFileSync(here('dist/t.js'))
console.log(`t.js: ${out.length} bytes, ${gzipSync(out, { level: 9 }).length} bytes gzipped`)
