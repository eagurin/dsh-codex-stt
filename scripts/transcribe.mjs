#!/usr/bin/env node
/**
 * Run this bundle's recognizer against a local WAV file, without DSH.
 *
 * Use it to compare models, prompts, or fragment lengths on the same recording:
 *
 *   node scripts/transcribe.mjs path/to/16k-mono.wav ru
 *   node scripts/transcribe.mjs recording.wav ru --model gpt-live-transcribe --delay high
 *
 * The file may be any PCM16 WAV at 8 kHz or above (stereo is downmixed and other
 * rates are resampled), which covers what the Voice Input recorder produces:
 *   ffmpeg -i recording.m4a -ar 16000 -ac 1 -c:a pcm_s16le recording.wav
 * 24-bit and float WAV are rejected: the bundle converts PCM16 only.
 *
 * The script uses the same `~/.codex/auth.json` sign-in as the plugin, sends the
 * audio to OpenAI, and writes nothing to disk. Its output includes the transcript:
 * only paste it somewhere public if the recording is synthetic.
 */
import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { apply } from '../index.js'

const args = process.argv.slice(2)
/** Read `--flag value` pairs anywhere; the remaining words are file and language. */
function splitArgs(tokens) {
  const options = {}
  const positional = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('--')) {
      const [name, inline] = token.slice(2).split('=')
      if (inline !== undefined) options[name] = inline
      else if (tokens[index + 1] !== undefined && !tokens[index + 1].startsWith('--')) {
        options[name] = tokens[index + 1]
        index += 1
      } else options[name] = ''
      continue
    }
    positional.push(token)
  }
  return { options, positional }
}

const { options, positional } = splitArgs(args)
const file = positional[0]
const language = positional[1] ?? 'ru'
if (file === undefined) {
  console.error('usage: node scripts/transcribe.mjs <file.wav> [language] [--model <id>] [--delay <level>] [--chunk <seconds>] [--prompt <text>] [--keywords a,b]')
  process.exit(2)
}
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

let bytes
try {
  bytes = await readFile(resolve(file))
} catch (error) {
  const reason = error && error.code === 'ENOENT' ? 'файл не найден' : error && error.code === 'EACCES' ? 'нет доступа' : error?.message ?? String(error)
  console.error(`не удалось прочитать запись: ${reason}`)
  process.exit(1)
}
const audio = new Uint8Array(bytes)
const started = Date.now()
// Ctrl+C cancels the in-flight session instead of leaving the socket open.
const controller = new AbortController()
process.once('SIGINT', () => controller.abort(new Error('Transcription cancelled.')))
try {
  const result = await provider.transcribe({ audio, language }, controller.signal)
  console.log(JSON.stringify({
    bundle: 'dsh-codex-stt',
    // Only the name: the absolute path is machine-specific and this output is
    // routinely pasted into issues.
    file: basename(file),
    language,
    config,
    audioSeconds: Number(result.audioSeconds.toFixed(2)),
    inferenceSeconds: Number(result.inferenceSeconds.toFixed(2)),
    wallSeconds: Number(((Date.now() - started) / 1000).toFixed(2)),
    text: result.text,
  }, null, 2))
  // The fetch keep-alive socket holds the event loop for ~2 s after the answer;
  // a CLI has nothing left to do, so exit now instead of lingering.
  process.exit(0)
} catch (error) {
  console.error(`transcription failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
