#!/usr/bin/env node
/**
 * Run this bundle's recognizer against a local WAV file, without DSH.
 *
 * Use it to compare models, prompts, or fragment lengths on the same recording:
 *
 *   node scripts/transcribe.mjs path/to/16k-mono.wav ru
 *   node scripts/transcribe.mjs recording.wav ru --model gpt-live-transcribe --delay high
 *
 * The file must be 16 kHz mono PCM16 (what the Voice Input recorder produces):
 *   ffmpeg -i recording.m4a -ar 16000 -ac 1 -c:a pcm_s16le recording.wav
 *
 * The script uses the same `~/.codex/auth.json` sign-in as the plugin, sends the
 * audio to OpenAI, and writes nothing to disk.
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { apply } from '../index.js'

const [, , file, language = 'ru', ...flags] = process.argv
if (file === undefined) {
  console.error('usage: node scripts/transcribe.mjs <file.wav> [language] [--model <id>] [--delay <level>] [--chunk <seconds>] [--prompt <text>] [--keywords a,b]')
  process.exit(2)
}

/** Read `--flag value` pairs; keywords are comma-separated. */
function parseFlags(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key?.startsWith('--') || value === undefined) continue
    options[key.slice(2)] = value
  }
  return options
}

const options = parseFlags(flags)
const config = {
  ...(options.model === undefined ? {} : { model: options.model }),
  ...(options.delay === undefined ? {} : { delay: options.delay }),
  ...(options.chunk === undefined ? {} : { chunkSeconds: Number(options.chunk) }),
  ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
  ...(options.keywords === undefined ? {} : { keywords: options.keywords.split(',').map((word) => word.trim()) }),
}

let provider
const context = {
  effect(run) {
    run()
    return () => {}
  },
  speechToText: {
    register(candidate) {
      provider = candidate
      return async () => {}
    },
    // The self-heal check must see a healthy selection, or it would try to
    // persist one through a `settings` service that a plain Node run lacks.
    snapshot: () => ({ providers: [{ id: 'codex-realtime' }], selection: { providerId: 'codex-realtime', language } }),
    configure: async () => {},
  },
}

apply(context, config)
if (provider === undefined) {
  console.error('the bundle did not register a provider')
  process.exit(1)
}

const audio = new Uint8Array(await readFile(resolve(file)))
const started = Date.now()
try {
  const result = await provider.transcribe({ audio, language }, new AbortController().signal)
  console.log(JSON.stringify({
    bundle: 'dsh-codex-stt',
    file: resolve(file),
    language,
    config,
    audioSeconds: Number(result.audioSeconds.toFixed(2)),
    inferenceSeconds: Number(result.inferenceSeconds.toFixed(2)),
    wallSeconds: Number(((Date.now() - started) / 1000).toFixed(2)),
    text: result.text,
  }, null, 2))
} catch (error) {
  console.error(`transcription failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
