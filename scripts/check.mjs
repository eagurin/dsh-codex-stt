/**
 * Repository checks that need no dependencies: the manifest, the patch, the
 * locales, the icon, and the runtime entry must agree with each other.
 *
 * Run from the repository root: `node scripts/check.mjs`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

/** @param {boolean} condition @param {string} message */
function assert(condition, message) {
  if (!condition) problems.push(message)
}

function readJson(relative) {
  const path = join(root, relative)
  assert(existsSync(path), `missing file: ${relative}`)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    problems.push(`${relative} is not valid JSON: ${error.message}`)
    return undefined
  }
}

/** Expand the simple `dir/*.ext` and literal entries used by the manifest. */
function expand(entry) {
  if (!entry.includes('*')) return existsSync(join(root, entry)) ? [entry] : []
  const [directory, pattern] = entry.split('/*')
  const suffix = pattern.replace(/^\*/, '')
  if (!existsSync(join(root, directory))) return []
  return readdirNames(directory).filter((file) => file.endsWith(suffix)).map((file) => `${directory}/${file}`)
}

function readdirNames(directory) {
  return readdirSync(join(root, directory))
}

const manifest = readJson('package.json')
if (manifest !== undefined) {
  assert(manifest.name === 'dsh-codex-stt', `package name must be dsh-codex-stt, found ${manifest.name}`)
  assert(typeof manifest.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version), 'version must be semver')
  assert(manifest.type === 'module', 'package must be an ES module')
  assert(manifest.license === 'MIT', 'license must be MIT')
  assert(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must point at cordis.patch.yml')
  assert(manifest.engines?.dsh !== undefined, 'declare engines.dsh so an incompatible Host refuses the install')
  assert(manifest.engines?.node !== undefined, 'declare engines.node: the plugin needs the global WebSocket (Node 22+)')
  assert(typeof manifest.scripts?.test === 'string', 'declare scripts.test so CI runs the unit tests')
  assert(existsSync(join(root, 'test')), 'missing test/ directory')

  for (const entry of manifest.files ?? []) {
    assert(expand(entry).length > 0, `files entry matches nothing: ${entry}`)
  }
  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (target.includes('*')) {
      assert(expand(target.replace('./', '')).length > 0, `export ${key} matches nothing: ${target}`)
    } else {
      assert(existsSync(join(root, target)), `export ${key} points at a missing file: ${target}`)
    }
  }
}

if (!existsSync(join(root, 'cordis.patch.yml'))) {
  console.error('check failed:\n- missing file: cordis.patch.yml')
  process.exit(1)
}
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
for (const required of [
  'id: speech-to-text-codex',
  "name: 'dsh-codex-stt'",
  'id: speech-to-text',
  'defaultProvider: codex-realtime',
  'id: speech-to-text-sensevoice',
  'id: api-speech-to-text',
  'maxDurationSeconds: 600',
  'maxAudioBytes: 25165824',
]) {
  assert(patch.includes(required), `cordis.patch.yml is missing: ${required}`)
}
assert(!patch.includes('@local/'), 'cordis.patch.yml still references the old private package name')

const entry = readFileSync(join(root, 'index.js'), 'utf8')
assert(/export function apply\s*\(/.test(entry), 'index.js must export apply()')
assert(/export const inject\s*=\s*\[/.test(entry), 'index.js must export inject')
assert(entry.includes("inject = ['speechToText']"), "index.js must inject only 'speechToText'")
assert(!/from\s+['"]@deepseek-ai\//.test(entry), 'index.js must not import DSH packages at runtime')
// Only the config-schema dependency may be imported as a bare specifier; anything
// else would fail at activation on a profile that has no node_modules for it.
const bareImports = [...entry.matchAll(/^import\s+(?:[^'"]*from\s+)?['"]([^'".][^'"]*)['"]/gm)]
  .map(match => match[1])
  .filter(specifier => !specifier.startsWith('node:') && specifier !== '@deepseek-ai/schemastery')
assert(bareImports.length === 0, `unexpected bare import(s): ${bareImports.join(', ')}`)

for (const locale of ['locale/en.json', 'locale/ru.json', 'locale/zh.json']) {
  const dictionary = readJson(locale)
  assert(typeof dictionary?.meta?.title === 'string' && dictionary.meta.title !== '', `${locale}: meta.title is required`)
  assert(typeof dictionary?.meta?.description === 'string' && dictionary.meta.description.length > 40,
    `${locale}: meta.description must describe the capability`)
  assert(dictionary?.meta?.detail === 'docs/DETAIL.md', `${locale}: meta.detail must point at docs/DETAIL.md`)
}

// The Plugin Manager detail page accepts exactly one image line; anything else is the
// wrong artifact for that slot (functionality belongs in meta.description).
if (existsSync(join(root, 'docs/DETAIL.md'))) {
  const detail = readFileSync(join(root, 'docs/DETAIL.md'), 'utf8')
  const lines = detail.split('\n').filter(line => line.trim() !== '')
  assert(lines.length === 1 && /^!\[[^\]]+\]\([^)]+\.svg\)$/.test(lines[0]),
    'docs/DETAIL.md must be exactly one image line, e.g. ![Feature](preview.svg)')
  const image = lines[0]?.match(/\(([^)]+)\)/)?.[1]
  if (image) assert(existsSync(join(root, 'docs', image)), `docs/DETAIL.md references a missing image: ${image}`)
}

const iconPath = join(root, 'icon.svg')
if (existsSync(iconPath)) {
  const icon = readFileSync(iconPath, 'utf8')
  assert(icon.trimStart().startsWith('<svg'), 'icon.svg must be an SVG document')
  assert(statSync(iconPath).size < 256 * 1024, 'icon.svg must stay below 256 KiB')
  assert(!/<script|<foreignObject|<image/i.test(icon), 'icon.svg must be self-contained')
}

for (const relative of ['README.md', 'AGENTS.md', 'LICENSE', 'CHANGELOG.md']) {
  assert(existsSync(join(root, relative)), `missing file: ${relative}`)
}

for (const relative of ['index.js', 'cordis.patch.yml', 'README.md', 'AGENTS.md']) {
  const text = readFileSync(join(root, relative), 'utf8')
  assert(!text.includes('/Users/'), `${relative} contains an absolute developer path`)
}

// A documented install must name the version this package actually is; a stale tag
// ships a different tool set.
for (const relative of ['README.md']) {
  const text = readFileSync(join(root, relative), 'utf8')
  const tags = [...text.matchAll(/dsh-codex-stt\.git#v(\d+\.\d+\.\d+)/g)].map(match => match[1])
  assert(tags.length > 0, `${relative} does not show a git install command`)
  for (const tag of tags) assert(tag === manifest?.version, `${relative} installs v${tag} but package.json is ${manifest?.version}`)
  assert(text.includes('Add plugin'), `${relative} must name the GUI control "Add plugin" (there is no "Install from URL")`)
  assert(!/Install from URL/.test(text), `${relative} still names a GUI control that does not exist`)
  assert(text.includes('codex login'), `${relative} must say how to create the Codex sign-in`)
}

// Every text file in the package must be secret-free.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]+-----/,
  /"refresh_token"\s*:\s*"[^"]{20,}"/,
  /"access_token"\s*:\s*"[^"]{40,}"/,
]
const skipDirs = new Set(['node_modules', '.git'])
const textFiles = []
const walk = relative => {
  const absolute = join(root, relative)
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue
    const next = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) walk(next)
    else if (/\.(?:js|mjs|json|ya?ml|md|txt)$/.test(entry.name)) textFiles.push(next)
  }
}
walk('')
for (const relative of textFiles) {
  const text = readFileSync(join(root, relative), 'utf8')
  for (const pattern of SECRET_PATTERNS) assert(!pattern.test(text), `${relative} looks like it contains a secret (${pattern})`)
}

if (problems.length > 0) {
  console.error(`check failed:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log('check passed: manifest, patch, locales, icon, entry, docs, install tag, and secret scan')
