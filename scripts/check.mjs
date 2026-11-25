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
  if (!entry.includes('*')) return [entry]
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

const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
for (const required of [
  'id: speech-to-text-codex',
  "name: 'dsh-codex-stt'",
  'id: speech-to-text',
  'defaultProvider: codex-realtime',
  'id: speech-to-text-sensevoice',
  'id: api-speech-to-text',
  'maxDurationSeconds: 600',
]) {
  assert(patch.includes(required), `cordis.patch.yml is missing: ${required}`)
}
assert(!patch.includes('@local/'), 'cordis.patch.yml still references the old private package name')

const entry = readFileSync(join(root, 'index.js'), 'utf8')
assert(/export function apply\s*\(/.test(entry), 'index.js must export apply()')
assert(/export const inject\s*=\s*\[/.test(entry), 'index.js must export inject')
assert(entry.includes("inject = ['speechToText']"), "index.js must inject only 'speechToText'")
assert(!/from\s+['"]@deepseek-ai\//.test(entry), 'index.js must not import DSH packages at runtime')

for (const locale of ['locale/en.json', 'locale/ru.json']) {
  const dictionary = readJson(locale)
  assert(typeof dictionary?.meta?.title === 'string' && dictionary.meta.title !== '', `${locale}: meta.title is required`)
  assert(typeof dictionary?.meta?.description === 'string' && dictionary.meta.description.length > 40,
    `${locale}: meta.description must describe the capability`)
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

if (problems.length > 0) {
  console.error(`check failed:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log('check passed: manifest, patch, locales, icon, entry, and docs agree')
