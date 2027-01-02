#!/usr/bin/env node
/**
 * Deterministic static smoke test for the GitHub Pages synthetic frontend bundle.
 *
 * Verifies:
 * 1. dist/index.html and dist/404.html both exist and serve the /RBM/ SPA shell.
 * 2. All local /RBM/ script/stylesheet/icon assets referenced in HTML exist in dist/.
 * 3. VITE_RBQM_STATIC_FALLBACK=1 build marker is present in HTML and JS bundle.
 * 4. dist/api/rbqm-offline.json is valid synthetic-only data (fallbackActive + isSynthetic + SYN-*).
 * 5. No secrets, private keys, or non-synthetic leak markers exist in built dist/ files.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

function parseArgs(argv) {
  const args = { dist: 'frontend/dist', base: '/RBM/' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dist' && argv[i + 1]) {
      args.dist = argv[i + 1]
      i += 1
    } else if (argv[i] === '--base' && argv[i + 1]) {
      args.base = argv[i + 1]
      i += 1
    }
  }
  const normalizedBase = `/${args.base.replace(/^\/+|\/+$/g, '')}/`
  return { dist: path.resolve(args.dist), base: normalizedBase }
}

function fail(message) {
  console.error(`PAGES_DIST_SMOKE_FAILED: ${message}`)
  process.exit(1)
}

function walkFiles(dir) {
  const results = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      results.push(...walkFiles(full))
    } else {
      results.push(full)
    }
  }
  return results
}

function extractAssetRefs(html) {
  const refs = []
  const re = /(?:src|href)=["']([^"']+)["']/g
  let match
  while ((match = re.exec(html)) !== null) {
    refs.push(match[1])
  }
  return refs
}

const { dist, base } = parseArgs(process.argv.slice(2))

if (!existsSync(dist)) {
  fail(`dist directory not found: ${dist}`)
}

const indexPath = path.join(dist, 'index.html')
const fallback404Path = path.join(dist, '404.html')

if (!existsSync(indexPath)) fail('dist/index.html is missing')
if (!existsSync(fallback404Path)) fail('dist/404.html is missing (required for GitHub Pages /RBM/ SPA fallback)')

const indexHtml = readFileSync(indexPath, 'utf8')
const fallback404Html = readFileSync(fallback404Path, 'utf8')

for (const [label, html] of [
  ['index.html', indexHtml],
  ['404.html', fallback404Html],
]) {
  if (!html.includes('<div id="root"></div>')) {
    fail(`${label} missing SPA root mount <div id="root"></div>`)
  }
  if (!html.includes('<meta name="rbqm-static-fallback" content="1"')) {
    fail(`${label} missing rbqm-static-fallback meta marker (was VITE_RBQM_STATIC_FALLBACK=1 set?)`)
  }
  const refs = extractAssetRefs(html)
  const moduleScripts = refs.filter((ref) => ref.endsWith('.js'))
  if (moduleScripts.length === 0) {
    fail(`${label} has no JS module script reference`)
  }
  for (const ref of refs) {
    if (ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('data:')) continue
    if (!ref.startsWith(base)) {
      fail(`${label} asset reference "${ref}" does not start with expected base "${base}"`)
    }
    const rel = ref.slice(base.length)
    const target = path.join(dist, rel)
    if (!existsSync(target)) {
      fail(`${label} references missing dist asset: ${rel}`)
    }
  }
}

if (indexHtml !== fallback404Html) {
  fail('dist/404.html must match dist/index.html to preserve BrowserRouter basename and query params')
}

// Check offline synthetic RBQM snapshot
const offlinePath = path.join(dist, 'api', 'rbqm-offline.json')
if (!existsSync(offlinePath)) {
  fail('dist/api/rbqm-offline.json is missing')
}
let offlineJson
try {
  offlineJson = JSON.parse(readFileSync(offlinePath, 'utf8'))
} catch (err) {
  fail(`dist/api/rbqm-offline.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
}
if (offlineJson?.fallbackActive !== true || offlineJson?.isSynthetic !== true || offlineJson?.dataSourceMode !== 'synthetic') {
  fail('dist/api/rbqm-offline.json missing fallbackActive=true / isSynthetic=true / dataSourceMode="synthetic"')
}
const datasets = offlineJson?.datasets ?? {}
for (const requiredKey of [
  '/api/rbqm/risks',
  '/api/rbqm/reviews',
  '/api/rbqm/review-summary',
  '/api/rbqm/capa/evidence-readiness',
]) {
  if (!(requiredKey in datasets)) {
    fail(`dist/api/rbqm-offline.json missing required dataset key: ${requiredKey}`)
  }
}
const SYNTHETIC_ID_RE = /^SYN-[A-Za-z0-9-]+$/

function validateSyntheticIdentifiers(datasetsObj) {
  let validatedStudyIds = 0
  let validatedSiteIds = 0

  for (const key of Object.keys(datasetsObj)) {
    try {
      const parsed = new URL(key, 'http://rbm.local')
      for (const value of parsed.searchParams.getAll('studyId')) {
        if (value !== 'ALL' && !SYNTHETIC_ID_RE.test(value)) {
          fail(`non-synthetic studyId query param "${value}" in dataset key "${key}"`)
        }
        if (value !== 'ALL') validatedStudyIds += 1
      }
    } catch {
      fail(`malformed dataset route key "${key}" in dist/api/rbqm-offline.json`)
    }
  }

  function walk(node, jsonPath) {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${jsonPath}[${idx}]`))
      return
    }
    if (node === null || typeof node !== 'object') return

    for (const [key, value] of Object.entries(node)) {
      const nextPath = `${jsonPath}.${key}`
      if (key === 'studyId' || key === 'studyCode') {
        if (typeof value !== 'string' || !SYNTHETIC_ID_RE.test(value)) {
          fail(`non-synthetic ${key} "${String(value)}" at ${nextPath}`)
        }
        validatedStudyIds += 1
      } else if (key === 'studyFilter') {
        if (value !== null && value !== 'ALL' && (typeof value !== 'string' || !SYNTHETIC_ID_RE.test(value))) {
          fail(`non-synthetic studyFilter "${String(value)}" at ${nextPath}`)
        }
        if (typeof value === 'string' && value !== 'ALL') validatedStudyIds += 1
      } else if (key === 'availableStudies') {
        if (!Array.isArray(value)) {
          fail(`availableStudies is not an array at ${nextPath}`)
        }
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i]
          if (typeof item !== 'string' || !SYNTHETIC_ID_RE.test(item)) {
            fail(`non-synthetic study identifier "${String(item)}" at ${nextPath}[${i}]`)
          }
          validatedStudyIds += 1
        }
      } else if (key === 'siteId') {
        if (value !== null && (typeof value !== 'string' || !SYNTHETIC_ID_RE.test(value))) {
          fail(`non-synthetic siteId "${String(value)}" at ${nextPath}`)
        }
        if (typeof value === 'string') validatedSiteIds += 1
      }
      walk(value, nextPath)
    }
  }

  walk(datasetsObj, 'datasets')

  if (validatedStudyIds === 0) {
    fail('dist/api/rbqm-offline.json contains zero validated SYN-* study identifiers')
  }
  return { validatedStudyIds, validatedSiteIds }
}

const syntheticStats = validateSyntheticIdentifiers(datasets)

// Verify compiled JS bundle retains static fallback runtime paths (not dead-code eliminated)
const assetsDir = path.join(dist, 'assets')
if (!existsSync(assetsDir)) fail('dist/assets directory is missing')
const jsFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
if (jsFiles.length === 0) fail('no compiled JS files found in dist/assets')
const combinedJs = jsFiles.map((name) => readFileSync(path.join(assetsDir, name), 'utf8')).join('\n')

for (const requiredToken of [
  'api/rbqm-offline.json',
  'fallbackActive',
  '离线静态合成回退模式（fallbackActive）',
  'VITE_RBQM_STATIC_FALLBACK=1',
]) {
  if (!combinedJs.includes(requiredToken)) {
    fail(`compiled JS bundle missing expected static-fallback marker: ${requiredToken}`)
  }
}

// Guard against secret or non-synthetic leaks across text artifacts in dist/
const forbiddenPatterns = [
  { name: 'GEMINI_API_KEY value', regex: /AIza[0-9A-Za-z_-]{20,}/ },
  { name: 'GitHub PAT', regex: /gh[pousr]_[0-9A-Za-z]{20,}/ },
  { name: 'Private key header', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'REAL-STUDY marker', regex: /REAL-STUDY-/ },
]

const allFiles = walkFiles(dist)
const textExts = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.md'])
for (const file of allFiles) {
  if (!textExts.has(path.extname(file).toLowerCase())) continue
  const content = readFileSync(file, 'utf8')
  for (const rule of forbiddenPatterns) {
    if (rule.regex.test(content)) {
      fail(`forbidden pattern "${rule.name}" detected in ${path.relative(dist, file)}`)
    }
  }
}

console.log(
  JSON.stringify({
    ok: true,
    dist,
    base,
    htmlFiles: ['index.html', '404.html'],
    jsBundleCount: jsFiles.length,
    offlineDatasetCount: Object.keys(datasets).length,
    validatedStudyIds: syntheticStats.validatedStudyIds,
    validatedSiteIds: syntheticStats.validatedSiteIds,
    checkedTextFiles: allFiles.filter((f) => textExts.has(path.extname(f).toLowerCase())).length,
  }),
)
