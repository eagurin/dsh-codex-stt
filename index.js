/**
 * OpenAI Codex speech recognition for DeepSeek Harness.
 *
 * The microphone button itself belongs to the shipped Voice Input bundle. This
 * plugin contributes one more recognizer to `ctx.speechToText`, so Voice Input
 * records exactly as before and only the recognition call changes.
 *
 * Why Realtime: OpenAI's file transcription endpoint is a Platform API feature,
 * and a ChatGPT/Codex subscription is rejected there. The subscription does cover
 * Realtime, where the audio is transcribed inside the session
 * (`input_audio_transcription`). The sign-in already on this machine
 * (`~/.codex/auth.json`, `auth_mode: chatgpt`) is exchanged for a short-lived
 * Realtime client secret, so no API key and no separate login are involved.
 *
 * Audio is transcribed only by OpenAI, is never stored here, and each recording
 * is sent once for one transcript.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'speech-to-text-codex'

/** The Voice Input service supplies the registry; without it this plugin stays inactive. */
export const inject = ['speechToText']

const PROVIDER_ID = 'codex-realtime'
const CLIENT_SECRETS_URL = 'https://api.openai.com/v1/realtime/client_secrets'
const REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime'
const OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token'
const OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const DEFAULT_MODEL = 'gpt-transcribe'
const DEFAULT_CHUNK_SECONDS = 25
/**
 * Context hint for Russian dictation. The transcription models accept free-form
 * context about the recording, and naming the setting keeps English product names
 * in Latin script instead of transliterating them. This is not a keyword list:
 * it describes the recording, and an empty `prompt` disables it.
 */
const DEFAULT_PROMPT =
  'Диктовка разработчика на русском с английскими техническими терминами: названия продуктов, репозиториев, языков программирования.'
const REALTIME_RATE = 24000
/** One second of PCM16 mono: the append granularity while sending a fragment. */
const SUB_CHUNK_BYTES = REALTIME_RATE * 2
/** Shorter tails are rejected by the endpoint ("buffer too small"), so they join the previous fragment. */
const MIN_COMMIT_BYTES = Math.round(REALTIME_RATE * 2 * 0.1)
const REFRESH_SKEW_SECONDS = 120

/**
 * Accepted language hints. `auto` omits the hint and lets the model detect it.
 * The list stays ISO-639-1 codes that the transcription models accept.
 */
const LANGUAGES = ['auto', 'ru', 'en', 'de', 'fr', 'es', 'pt', 'ja', 'ko', 'zh']

let refreshInFlight = null

/**
 * Register the recognizer with the live speech service.
 * @param {object} ctx - Host Cordis context.
 * @param {object} [config] - this plugin's row configuration.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  ctx.effect(() => {
    const dispose = ctx.speechToText.register({
      info: {
        id: PROVIDER_ID,
        name: 'OpenAI Codex (Realtime)',
        location: 'cloud',
        languages: LANGUAGES,
      },
      transcribe: (input, signal) => transcribe(settings, input, signal),
    })
    return () => dispose()
  })
  // Self-heal a dead selection: bundle layers apply in selection order, so a
  // later Voice Input enable can restore its `defaultProvider` and point the
  // microphone at a recognizer this profile no longer has (SenseVoice is
  // disabled here). Only a selection naming no registered provider is changed;
  // a working choice is never overridden.
  ctx.effect(() => {
    const repair = () => {
      const snapshot = ctx.speechToText.snapshot()
      if (snapshot.providers.some((provider) => provider.id === snapshot.selection.providerId)) return
      void Promise.resolve(ctx.speechToText.configure({ providerId: PROVIDER_ID })).catch(() => {})
    }
    repair()
    return () => {}
  })
}

/**
 * Read the row configuration defensively: this plugin uses plain JavaScript, so
 * every field carries its own fallback instead of a schema.
 * @param {object} [config] - row configuration.
 */
function resolveSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const authFile =
    typeof raw.authFile === 'string' && raw.authFile.trim() !== ''
      ? raw.authFile.trim()
      : join(homedir(), '.codex', 'auth.json')
  const model = typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model.trim() : DEFAULT_MODEL
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : null
  const chunkSeconds =
    Number.isFinite(raw.chunkSeconds) && raw.chunkSeconds >= 5 && raw.chunkSeconds <= 600
      ? Math.round(raw.chunkSeconds)
      : DEFAULT_CHUNK_SECONDS
  const delay = typeof raw.delay === 'string' && raw.delay.trim() !== '' ? raw.delay.trim() : ''
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords
        .filter((word) => typeof word === 'string')
        .map((word) => word.replace(/[<>\r\n]/g, '').trim())
        .filter((word) => word !== '')
        .slice(0, 20)
    : []
  return { authFile, model, prompt, chunkSeconds, delay, keywords }
}

/**
 * Recognize one complete Voice Input recording.
 * @param {object} settings - resolved row configuration.
 * @param {{ audio: Uint8Array, language: string }} input - canonical WAV bytes and language hint.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<{ text: string, audioSeconds: number, inferenceSeconds: number }>} final transcript.
 */
async function transcribe(settings, input, signal) {
  signal.throwIfAborted()
  const startedAt = Date.now()
  const audio = parseWav(input.audio)
  const audioSeconds = audio.frames / audio.sampleRate
  if (audio.frames < audio.sampleRate * 0.1) {
    return { text: '', audioSeconds, inferenceSeconds: 0 }
  }
  const pcm = toRealtimePcm(audio)
  const language = typeof input.language === 'string' && input.language !== 'auto' ? input.language : ''
  const token = await accessToken(settings, signal)
  const secret = await mintClientSecret(settings, token, language, signal)
  const text = await transcribeOverRealtime(settings, secret, pcm, { audioSeconds, language, signal })
  return { text, audioSeconds, inferenceSeconds: (Date.now() - startedAt) / 1000 }
}

// ------------------------------------------------------------------ credentials

/**
 * Read the Codex sign-in and renew it only when it is about to expire.
 * @param {object} settings - resolved row configuration.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<string>} a usable ChatGPT/Codex access token.
 */
async function accessToken(settings, signal) {
  const auth = await readAuth(settings.authFile)
  const current = auth?.tokens?.access_token
  if (typeof current !== 'string' || current === '') {
    throw new Error('Вход Codex не выполнен. Выполните codex login и повторите.')
  }
  const expiresAt = jwtExpiresAt(current)
  if (expiresAt !== undefined && expiresAt - Date.now() / 1000 < REFRESH_SKEW_SECONDS) {
    return await refreshAccessToken(settings, signal)
  }
  return current
}

/**
 * @param {string} path - Codex auth file.
 */
async function readAuth(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error('Вход Codex не найден. Выполните codex login и повторите.')
    }
    throw new Error('Не удалось прочитать вход Codex. Выполните codex login.')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('Файл входа Codex повреждён. Выполните codex login.')
  }
}

/**
 * Mint a fresh access token with the stored refresh token.
 *
 * The refresh token is single-use and rotates: a second presentation revokes the
 * whole grant, which would also sign the Codex CLI out. The renewed pair is
 * therefore written back to the same file atomically, and concurrent calls share
 * one request.
 * @param {object} settings - resolved row configuration.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<string>} the renewed access token.
 */
async function refreshAccessToken(settings, signal) {
  if (refreshInFlight === null) {
    refreshInFlight = performRefresh(settings, signal).finally(() => {
      refreshInFlight = null
    })
  }
  return await refreshInFlight
}

/**
 * @param {object} settings - resolved row configuration.
 * @param {AbortSignal} signal - caller cancellation.
 */
async function performRefresh(settings, signal) {
  const auth = await readAuth(settings.authFile)
  const stored = auth?.tokens ?? {}
  const refreshToken = typeof stored.refresh_token === 'string' ? stored.refresh_token : ''
  if (refreshToken === '') {
    throw new Error('Вход Codex просрочен. Выполните codex login и повторите.')
  }
  const response = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: OAUTH_CLIENT_ID,
    }),
    signal: withTimeout(signal, 30000),
  })
  if (!response.ok) {
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new Error('Вход Codex истёк. Выполните codex login и повторите.')
    }
    throw new Error(`Обновление входа Codex не удалось (${response.status}). Повторите позже.`)
  }
  const payload = await response.json()
  const access = typeof payload?.access_token === 'string' ? payload.access_token : ''
  if (access === '') throw new Error('Обновление входа Codex не вернуло токен. Выполните codex login.')
  const nextRefresh = typeof payload?.refresh_token === 'string' && payload.refresh_token !== ''
    ? payload.refresh_token
    : refreshToken
  await persistTokens(settings.authFile, auth, { access_token: access, refresh_token: nextRefresh })
  return access
}

/**
 * Write the renewed pair back so the Codex CLI and this plugin keep one grant.
 * The write replaces the file atomically and keeps the user's other fields.
 * @param {string} path - Codex auth file.
 * @param {object} auth - the file content read before the request.
 * @param {{ access_token: string, refresh_token: string }} tokens - renewed pair.
 */
async function persistTokens(path, auth, tokens) {
  const next = {
    ...auth,
    tokens: { ...(auth?.tokens ?? {}), ...tokens },
    last_refresh: new Date().toISOString(),
  }
  const temporary = `${path}.dsh-${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

// ------------------------------------------------------------------ realtime

/**
 * Exchange the subscription token for a short-lived Realtime client secret.
 * @param {object} settings - resolved row configuration.
 * @param {string} token - ChatGPT/Codex access token.
 * @param {string} language - language hint, or an empty string.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<string>} ephemeral client secret.
 */
async function mintClientSecret(settings, token, language, signal) {
  const session = transcriptionSession(settings, language)
  let response = await mintRequest(token, session, signal)
  if (response.status === 401) {
    // The access token can be revoked before its claim expires (a new sign-in
    // elsewhere). Renew once, then retry with the fresh token.
    const renewed = await refreshAccessToken(settings, signal)
    response = await mintRequest(renewed, session, signal)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('OpenAI не принял вход Codex. Выполните codex login.')
    }
    throw new Error(`OpenAI не открыл сессию (${response.status}). Повторите позже.`)
  }
  const payload = await response.json()
  const secret = typeof payload?.value === 'string' && payload.value !== ''
    ? payload.value
    : payload?.client_secret?.value
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('OpenAI не выдал ключ сессии. Повторите попытку.')
  }
  return secret
}

function mintRequest(token, session, signal) {
  return fetch(CLIENT_SECRETS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
    signal: withTimeout(signal, 30000),
  })
}

/**
 * Session body for a pure transcription turn: no model spoken reply.
 * @param {object} settings - resolved row configuration.
 * @param {string} language - language hint, or an empty string.
 */
function transcriptionSession(settings, language) {
  /** @type {Record<string, unknown>} */
  const transcription = { model: settings.model }
  if (language !== '') {
    // `gpt-live-transcribe` and `gpt-transcribe` take the plural `languages`
    // field; the older `gpt-4o-*` and Whisper models take the singular one.
    if (/^(whisper|gpt-4o)/.test(settings.model)) transcription.language = language
    else transcription.languages = [language]
  }
  // Latency/accuracy trade-off; `gpt-transcribe` rejects it explicitly.
  if (settings.delay !== '' && !/^gpt-transcribe/.test(settings.model)) transcription.delay = settings.delay
  const prompt = settings.prompt ?? (language === 'ru' ? DEFAULT_PROMPT : '')
  if (prompt !== '') transcription.prompt = prompt
  // Opt-in vocabulary hints; empty by default so recognition stays context-driven.
  if (settings.keywords.length > 0) transcription.keywords = settings.keywords
  return {
    type: 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: REALTIME_RATE },
        transcription,
        // The live-transcription models do not support server VAD; the field
        // must be omitted or null.
        turn_detection: null,
      },
    },
  }
}

/**
 * Stream PCM to the Realtime session and collect the final transcript.
 *
 * Audio is committed in short fragments rather than one large commit: a single
 * long commit is truncated by OpenAI, while a series of short ones returns the
 * complete text. Fragments are pipelined, so transcription overlaps sending.
 * Completed events may arrive out of order, so each transcript is matched to
 * the `item_id` of its own commit.
 * @param {object} settings - resolved row configuration.
 * @param {string} secret - ephemeral Realtime client secret.
 * @param {Buffer} pcm - PCM16 mono at 24 kHz.
 * @param {{ audioSeconds: number, language: string, signal: AbortSignal }} options - call context.
 * @returns {Promise<string>} transcript text, possibly empty.
 */
async function transcribeOverRealtime(settings, secret, pcm, options) {
  const { audioSeconds, language, signal } = options
  const timeoutMs = Math.max(45000, Math.round(audioSeconds * 1500) + 45000)
  const collector = createCollector()
  const socket = new WebSocket(REALTIME_WS_URL, ['realtime', `openai-insecure-api-key.${secret}`])
  const abort = () => {
    try {
      socket.close(1000, 'cancelled')
    } catch {
      // The socket may already be closing.
    }
  }
  signal.addEventListener('abort', abort, { once: true })
  // Listeners are attached before the handshake completes: an early close or
  // error would otherwise be missed and turn into a timeout.
  socket.addEventListener('message', (event) => {
    const parsed = parseEvent(event.data)
    if (parsed !== undefined) collector.handle(parsed)
  })
  socket.addEventListener('close', (event) => {
    collector.closed = true
    collector.closeCode = event.code
  })
  socket.addEventListener('error', () => {
    collector.error = collector.error ?? 'Нет соединения с OpenAI. Проверьте сеть.'
  })
  try {
    await waitForOpen(socket, signal)
    socket.send(JSON.stringify({ type: 'session.update', session: transcriptionSession(settings, language) }))

    const pieces = splitIntoFragments(pcm, settings.chunkSeconds)
    let commits = 0
    for (const piece of pieces) {
      signal.throwIfAborted()
      if (collector.error !== null) break
      for (let offset = 0; offset < piece.length; offset += SUB_CHUNK_BYTES) {
        socket.send(
          JSON.stringify({
            type: 'input_audio_buffer.append',
            audio: piece.subarray(offset, offset + SUB_CHUNK_BYTES).toString('base64'),
          }),
        )
        await sleep(5)
      }
      socket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
      commits += 1
    }
    await awaitTranscripts(collector, commits, timeoutMs, signal)
    const text = collectorText(collector)
    if (text === '' && collector.error !== null) throw new Error(collector.error)
    if (text === '' && collector.closed) {
      throw new Error(`Соединение с OpenAI закрылось (${collector.closeCode}). Повторите попытку.`)
    }
    return text
  } finally {
    signal.removeEventListener('abort', abort)
    try {
      socket.close(1000)
    } catch {
      // Already closed.
    }
  }
}

/**
 * Split the recording into fragments, cutting near pauses rather than at an
 * arbitrary byte offset: a cut inside a word makes the two neighbouring
 * transcripts repeat it.
 * @param {Buffer} pcm - PCM16 mono at 24 kHz.
 * @param {number} chunkSeconds - nominal fragment length.
 * @returns {Buffer[]} fragments, with a too-short tail joined to its predecessor.
 */
function splitIntoFragments(pcm, chunkSeconds) {
  const nominal = chunkSeconds * REALTIME_RATE * 2
  const pieces = []
  let start = 0
  while (start < pcm.length) {
    let end = Math.min(pcm.length, start + nominal)
    if (end < pcm.length) end = quietSplitPoint(pcm, start + Math.round(nominal * 0.7), start + nominal)
    if (end <= start) end = Math.min(pcm.length, start + nominal)
    pieces.push(pcm.subarray(start, end))
    start = end
  }
  if (pieces.length > 1 && pieces[pieces.length - 1].length < MIN_COMMIT_BYTES) {
    pieces[pieces.length - 2] = Buffer.concat([pieces[pieces.length - 2], pieces[pieces.length - 1]])
    pieces.pop()
  }
  return pieces
}

/**
 * Find the lowest-energy position in a window: a pause between words is the
 * safest place to end one committed fragment.
 * @param {Buffer} pcm - PCM16 mono at 24 kHz.
 * @param {number} from - earliest byte offset.
 * @param {number} to - latest byte offset.
 * @returns {number} even byte offset inside the window, or `to` when no window fits.
 */
function quietSplitPoint(pcm, from, to) {
  const window = Math.round(REALTIME_RATE * 2 * 0.02)
  if (to - from < window) return Math.min(to, pcm.length)
  let best = to
  let bestEnergy = Number.POSITIVE_INFINITY
  for (let position = from; position + window <= to; position += window / 2) {
    let energy = 0
    for (let byte = position; byte < position + window; byte += 2) {
      const sample = pcm.readInt16LE(byte)
      energy += sample * sample
    }
    if (energy < bestEnergy) {
      bestEnergy = energy
      best = position + window / 2
    }
  }
  return best - (best % 2)
}

/**
 * Wait until every commit has a result, the socket ends, or the deadline passes.
 * @param {ReturnType<typeof createCollector>} collector - event accumulator.
 * @param {number} commits - commits sent.
 * @param {number} timeoutMs - overall deadline.
 * @param {AbortSignal} signal - caller cancellation.
 */
async function awaitTranscripts(collector, commits, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  let lastProgress = ''
  let lastProgressAt = Date.now()
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (collector.error !== null) return
    if (collector.pending.length === 0 && collector.settled >= commits) return
    if (collector.closed) return
    const progress = `${collector.order.length}:${collector.settled}`
    if (progress !== lastProgress) {
      lastProgress = progress
      lastProgressAt = Date.now()
    } else if (Date.now() - lastProgressAt > 20000) {
      // Events stopped arriving: keep what was already transcribed.
      return
    }
    await sleep(50)
  }
}

function waitForOpen(socket, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('OpenAI не ответил за 20 секунд. Повторите попытку.'))
    }, 20000)
    const cleanup = () => {
      clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onOpen = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error('Нет соединения с OpenAI. Проверьте сеть.'))
    }
    const onClose = (event) => {
      cleanup()
      reject(new Error(`OpenAI закрыл соединение (${event.code}). Повторите попытку.`))
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error('Transcription cancelled.'))
    }
    socket.addEventListener('open', onOpen, { once: true })
    socket.addEventListener('error', onError, { once: true })
    socket.addEventListener('close', onClose, { once: true })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Accumulate fragment transcripts, keyed by the item id their commit reported.
 */
function createCollector() {
  return {
    /** @type {string[]} */ order: [],
    /** @type {Map<string, string>} */ byId: new Map(),
    /** @type {string[]} */ unmatched: [],
    /** @type {string | null} */ error: null,
    closed: false,
    closeCode: 0,
    handle(event) {
      const type = typeof event?.type === 'string' ? event.type : ''
      if (type === 'input_audio_buffer.committed') {
        const itemId = event.item_id
        if (typeof itemId === 'string' && itemId !== '' && !this.order.includes(itemId)) this.order.push(itemId)
        return
      }
      if (type === 'conversation.item.input_audio_transcription.completed') {
        const itemId = event.item_id
        const text = typeof event.transcript === 'string' ? event.transcript.trim() : ''
        if (typeof itemId === 'string' && itemId !== '') {
          if (this.order.includes(itemId) && text !== '') this.byId.set(itemId, text)
        } else if (text !== '') {
          this.unmatched.push(text)
        }
        return
      }
      if (type === 'conversation.item.input_audio_transcription.failed') {
        const itemId = event.item_id
        if (typeof itemId === 'string' && itemId !== '' && !this.byId.has(itemId)) this.byId.set(itemId, '')
        return
      }
      if (type === 'error') {
        const detail = event.error
        const raw = typeof detail?.message === 'string' ? detail.message : 'неизвестная ошибка'
        const message = raw.replace(/\s+/g, ' ').slice(0, 120)
        this.error = this.error ?? `OpenAI: ${message}`
      }
    },
    get pending() {
      return this.order.filter((itemId) => !this.byId.has(itemId))
    },
    get settled() {
      return this.order.filter((itemId) => this.byId.has(itemId)).length + this.unmatched.length
    },
  }
}

function collectorText(collector) {
  const parts = collector.order.map((itemId) => collector.byId.get(itemId)).filter((text) => typeof text === 'string' && text !== '')
  return [...parts, ...collector.unmatched].join(' ').trim()
}

// ------------------------------------------------------------------ audio

/**
 * Parse the canonical recording the Voice Input Remote validates: WAV, usually
 * 16 kHz mono PCM16. Other PCM16 layouts are accepted and downmixed/resampled.
 * @param {Uint8Array} bytes - WAV file bytes.
 */
function parseWav(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 44) {
    throw new Error('Запись слишком короткая.')
  }
  const ascii = (offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') {
    throw new Error('Формат записи не поддерживается.')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  /** @type {{ sampleRate: number, channels: number, bits: number } | null} */
  let format = null
  /** @type {Uint8Array | null} */
  let data = null
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= bytes.byteLength) {
      format = {
        bits: view.getUint16(body + 14, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
      }
    } else if (id === 'data') {
      data = bytes.subarray(body, Math.min(body + size, bytes.byteLength))
      break
    }
    offset = body + size + (size % 2)
  }
  if (format === null || data === null) throw new Error('Запись не читается.')
  if (format.bits !== 16) throw new Error('Формат записи не поддерживается.')
  if (format.channels < 1 || format.sampleRate < 8000) {
    throw new Error('Формат записи не поддерживается.')
  }
  const frames = Math.floor(data.byteLength / (2 * format.channels))
  return { ...format, data, frames }
}

/**
 * Convert the recording to the PCM16 mono 24 kHz stream the session expects.
 * @param {{ data: Uint8Array, frames: number, channels: number, sampleRate: number }} audio - parsed recording.
 * @returns {Buffer} PCM16 mono at 24 kHz.
 */
function toRealtimePcm(audio) {
  const view = new DataView(audio.data.buffer, audio.data.byteOffset, audio.data.byteLength)
  const mono = new Int16Array(audio.frames)
  for (let frame = 0; frame < audio.frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < audio.channels; channel += 1) {
      sum += view.getInt16((frame * audio.channels + channel) * 2, true)
    }
    mono[frame] = Math.max(-32768, Math.min(32767, Math.round(sum / audio.channels)))
  }
  if (audio.sampleRate === REALTIME_RATE) return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength)
  return resample(mono, audio.sampleRate, REALTIME_RATE)
}

/**
 * Linear-interpolation resampling. The plugin avoids native modules, and voice
 * recognition does not need a steep anti-aliasing filter.
 * @param {Int16Array} samples - source samples.
 * @param {number} sourceRate - source rate.
 * @param {number} targetRate - target rate.
 * @returns {Buffer} PCM16 mono at the target rate.
 */
function resample(samples, sourceRate, targetRate) {
  const outputLength = Math.max(1, Math.round((samples.length * targetRate) / sourceRate))
  const output = Buffer.alloc(outputLength * 2)
  const step = sourceRate / targetRate
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * step
    const left = Math.min(samples.length - 1, Math.floor(position))
    const right = Math.min(samples.length - 1, left + 1)
    const weight = position - left
    const value = Math.round(samples[left] + (samples[right] - samples[left]) * weight)
    output.writeInt16LE(Math.max(-32768, Math.min(32767, value)), index * 2)
  }
  return output
}

// ------------------------------------------------------------------ helpers

function parseEvent(data) {
  try {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function jwtExpiresAt(token) {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return typeof payload.exp === 'number' ? payload.exp : undefined
  } catch {
    return undefined
  }
}

function withTimeout(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds)
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

