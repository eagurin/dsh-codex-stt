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
 * Audio is transcribed only by OpenAI and is never stored here. A transient
 * failure (a dropped or early-closed socket, a stalled session, an upload that
 * stops draining, a failed fragment, a server/rate-limit error event, a 429/5xx
 * while minting the session secret) is retried up to two times, each attempt on
 * a fresh session, because the recording is already in memory. Auth, input,
 * cancellation, permanent request errors, and a failed token refresh are not
 * retried; the last error message is shown verbatim.
 */
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'speech-to-text-codex'

/**
 * Config schema for the Loader row: it validates the row at activation, so a typo
 * fails loudly instead of silently falling back to a default, and the fields become
 * discoverable through `Config.listConfigs`.
 *
 * The dependency is a real one: a git install resolves it. A plain directory `link:`
 * has no dependency tree, so the schema is omitted there and `resolveSettings` still
 * validates every field itself.
 */
let schema
try {
  schema = (await import('@deepseek-ai/schemastery')).default
} catch {
  schema = undefined
}



/** The Voice Input service supplies the registry; without it this plugin stays inactive. */
export const inject = ['speechToText']

const PROVIDER_ID = 'codex-realtime'
const CLIENT_SECRETS_URL = 'https://api.openai.com/v1/realtime/client_secrets'
const REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime?intent=transcription'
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
/** Queue depth above which sending pauses: ~2 s of base64 audio. */
const MAX_BUFFERED_BYTES = 256 * 1024
/** Very short tails add a commit with almost no audio; they join the previous fragment. */
const MIN_COMMIT_BYTES = Math.round(REALTIME_RATE * 2 * 0.1)
const REFRESH_SKEW_SECONDS = 120
/**
 * Bounded retry of the recognition path. The recording is already fully in
 * memory, so only the auth/session/WebSocket work repeats; 1 s and then 3 s
 * between attempts keeps an intermittent OpenAI failure from discarding the
 * whole dictation without hammering the endpoint.
 */
const RETRY_ATTEMPTS = 3
const RETRY_BACKOFF_MS = [1000, 3000]

/**
 * Accepted language hints. `auto` omits the hint and lets the model detect it.
 * The list stays ISO-639-1 codes that the transcription models accept.
 */
const LANGUAGES = ['auto', 'ru', 'en', 'de', 'fr', 'es', 'pt', 'it', 'nl', 'pl', 'uk', 'tr', 'cs', 'sv', 'ja', 'ko', 'zh']

export const Config = schema === undefined ? undefined : schema.object({
  model: schema.string().default(DEFAULT_MODEL).description('Transcription model, e.g. gpt-transcribe or gpt-live-transcribe'),
  chunkSeconds: schema.number().min(5).max(600).step(1).default(DEFAULT_CHUNK_SECONDS).description('Fragment length in seconds'),
  prompt: schema.string().default('').description('Context hint for the recording; empty sends none'),
  delay: schema.union(['', 'minimal', 'low', 'medium', 'high', 'xhigh']).default('').description('Latency hint; live models only'),
  keywords: schema.array(schema.string()).default([]).description('Vocabulary hints, up to 20'),
  authFile: schema.string().default('').description('Codex sign-in path; must end in auth.json, empty uses ~/.codex/auth.json'),
}).description('OpenAI Codex speech recognition for DeepSeek Harness')

let refreshInFlight = null
/** Last time this process asked the token endpoint; a systemic 401 must not rotate on every attempt. */
let lastRefreshAttemptAt = 0
const REFRESH_COOLDOWN_MS = 60_000

/**
 * Read by `transcribe` at call time. The unit tests override it to shrink the
 * delays and the attempt count; there is deliberately no user-facing config for
 * this (CONTRIBUTING.md asks for a quality note on every new option).
 */
const retryPolicy = {
  attempts: RETRY_ATTEMPTS,
  backoffMs: [...RETRY_BACKOFF_MS],
}

/**
 * Read by `transcribeOverRealtime` at call time as the bound for a send-side
 * backpressure wait that makes no drain progress. `null` derives the bound from
 * the attempt's stall timeout; the unit tests override it to milliseconds. There
 * is deliberately no user-facing config for this.
 */
const uploadStallHook = { milliseconds: null }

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
  // Self-heal a dead selection: bundle layers apply in selection order, so a later
  // Voice Input enable can restore its `defaultProvider` and point the microphone at
  // a recognizer this profile no longer has (SenseVoice is disabled here).
  //
  // The check runs one tick after activation, not during `apply`: at apply time the
  // registry is still half-built, and repairing against it would override a choice
  // made by a plugin that registers later. It also only repairs the shipped
  // recognizer this patch disables (or an empty selection) — any other dead id
  // belongs to someone else's plugin and is not ours to override.
  ctx.effect(() => {
    let disposed = false
    const timer = setTimeout(() => {
      if (disposed) return
      const snapshot = ctx.speechToText.snapshot()
      const selected = snapshot.selection?.providerId
      const known = snapshot.providers.some((provider) => provider.id === selected)
      if (known) return
      const repairable = selected === undefined || selected === null || selected === '' || selected === 'sensevoice-local'
      if (!repairable) return
      const language = snapshot.selection?.language
      const patch = language === undefined ? { providerId: PROVIDER_ID } : { providerId: PROVIDER_ID, language }
      void Promise.resolve(ctx.speechToText.configure(patch)).catch(() => {})
    }, 0)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  })
}

/**
 * Read the row configuration defensively: this plugin uses plain JavaScript, so
 * every field carries its own fallback instead of a schema.
 * @param {object} [config] - row configuration.
 */
function resolveSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  // The override exists for test setups. It must still name a file called
  // `auth.json`, so a copy-pasted config cannot point the refresh write-back at an
  // unrelated file owned by the user and overwrite it with auth JSON.
  const override = typeof raw.authFile === 'string' && raw.authFile.trim() !== '' ? raw.authFile.trim() : ''
  const authFile = override !== '' && /(^|\/)auth\.json$/.test(override)
    ? override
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
 *
 * WAV parsing and the silence checks happen once, outside the retry loop: the
 * audio never changes, so only the network/session work repeats. Each attempt
 * re-reads the sign-in file and mints a fresh Realtime client secret; a stale
 * session is not reused. Auth, input, and cancellation errors are rethrown on
 * the first attempt, and an exhausted retry surfaces the last error unchanged.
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
  if (audio.frames === 0) throw fatalError('Запись пустая: в файле нет звука.')
  if (audio.frames < audio.sampleRate * 0.1) {
    return { text: '', audioSeconds, inferenceSeconds: 0 }
  }
  const pcm = toRealtimePcm(audio)
  // Sending digital silence costs a session and waits out the no-progress timeout;
  // the recorder can produce a key-press with no speech.
  if (isSilent(pcm)) return { text: '', audioSeconds, inferenceSeconds: 0 }
  const language = typeof input.language === 'string' && input.language !== 'auto' ? input.language : ''
  const attempts = Math.max(1, retryAttempts())
  for (let attempt = 1; ; attempt += 1) {
    try {
      signal.throwIfAborted()
      const token = await accessToken(settings, signal)
      const secret = await mintClientSecret(settings, token, language, signal)
      const realtimeStartedAt = Date.now()
      const text = await transcribeOverRealtime(settings, secret, pcm, { audioSeconds, language, signal })
      // Time spent in the transcription session itself, not auth and secret minting.
      return { text, audioSeconds, inferenceSeconds: (Date.now() - realtimeStartedAt) / 1000, setupSeconds: (realtimeStartedAt - startedAt) / 1000 }
    } catch (error) {
      // Cancellation is never retried; neither is anything not explicitly marked
      // transient (the conservative default for an unknown error).
      if (isCancellation(error, signal)) throw error
      if (!isRetryable(error) || attempt >= attempts) throw error
      await waitBeforeRetry(attempt, signal)
    }
  }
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
    throw fatalError('Вход Codex не выполнен. Выполните codex login и повторите.')
  }
  // A token with whitespace or control characters would be echoed back by fetch's
  // header validation, putting the value into the visible error; refuse it first.
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(current)) {
    throw fatalError('Файл входа Codex содержит некорректный токен. Выполните codex login.')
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
  const target = resolve(path)
  let info
  try {
    info = await stat(target)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw fatalError('Вход Codex не найден. Выполните codex login и повторите.')
    }
    throw fatalError('Не удалось прочитать вход Codex. Выполните codex login.')
  }
  if (!info.isFile()) {
    throw fatalError('Вход Codex не является обычным файлом. Выполните codex login.')
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw fatalError('Файл входа Codex принадлежит другому пользователю. Выполните codex login.')
  }
  if ((info.mode & 0o077) !== 0) {
    throw fatalError(`Файл входа Codex доступен другим пользователям (${(info.mode & 0o777).toString(8)}). Выполните chmod 600 ${target}.`)
  }
  let raw
  try {
    raw = await readFile(target, 'utf8')
  } catch {
    throw fatalError('Не удалось прочитать вход Codex. Выполните codex login.')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw fatalError('Файл входа Codex повреждён. Выполните codex login.')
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
  lastRefreshAttemptAt = Date.now()
  if (refreshInFlight === null) {
    // The shared refresh carries its own timeout: a caller that cancels must not
    // fail the other dictation waiting on the same rotation.
    refreshInFlight = performRefresh(settings).finally(() => {
      refreshInFlight = null
    })
  }
  return await raceAbort(refreshInFlight, signal)
}

/**
 * Await a shared promise but give up as soon as this caller cancels, without
 * cancelling the work other callers are waiting for.
 * @template T
 * @param {Promise<T>} promise - shared work.
 * @param {AbortSignal} signal - this caller's cancellation.
 * @returns {Promise<T>} the result.
 */
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(cancellationError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancellationError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/**
 * @param {object} settings - resolved row configuration.
 * @param {AbortSignal} signal - caller cancellation.
 */
async function performRefresh(settings) {
  const auth = await readAuth(settings.authFile)
  const stored = auth?.tokens ?? {}
  const refreshToken = typeof stored.refresh_token === 'string' ? stored.refresh_token : ''
  if (refreshToken === '') {
    throw fatalError('Вход Codex просрочен. Выполните codex login и повторите.')
  }
  let response
  try {
    response = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    // Fatal, not transient: the request may have reached OpenAI and only the
    // response been lost, in which case the single-use refresh token is already
    // consumed. Replaying it could revoke the whole grant, so `codex login` is
    // the only safe recovery.
    throw fatalError('Нет соединения с OpenAI. Проверьте сеть, затем выполните codex login.')
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw fatalError('Вход Codex истёк. Выполните codex login и повторите.')
    }
    // A 5xx may have rotated the single-use refresh token before failing; replaying
    // it could revoke the whole grant, so this stays fatal (and keeps the message).
    throw fatalError(`Обновление входа Codex не удалось (${response.status}). Повторите позже.`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw fatalError('Обновление входа Codex вернуло неожиданный ответ. Повторите позже.')
  }
  const access = typeof payload?.access_token === 'string' ? payload.access_token : ''
  if (access === '') throw fatalError('Обновление входа Codex не вернуло токен. Выполните codex login.')
  const nextRefresh = typeof payload?.refresh_token === 'string' && payload.refresh_token !== ''
    ? payload.refresh_token
    : refreshToken
  let persisted
  try {
    persisted = await persistTokens(settings.authFile, auth, { access_token: access, refresh_token: nextRefresh })
  } catch {
    // The rotation already happened; the file keeps the old pair, so say what is
    // actually wrong instead of surfacing EACCES from the write.
    throw fatalError('Не удалось сохранить обновлённый вход Codex. Проверьте права на ~/.codex/auth.json или выполните codex login.')
  }
  if (persisted !== undefined && persisted.adopted === true) {
    // Another client rotated the grant first; its access token is the valid one.
    const current = await readAuth(settings.authFile)
    const adopted = current?.tokens?.access_token
    if (typeof adopted === 'string' && adopted !== '') return adopted
  }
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
  const target = resolve(path)
  // A symlinked sign-in would be replaced by a regular file, silently forking the
  // credential away from the file the Codex clients use.
  let info
  try {
    info = await stat(target)
  } catch {
    info = undefined
  }
  const latest = info === undefined ? auth : await readStoredTokens(target)
  // The refresh token is single-use and rotates: if someone else (the Codex CLI, a
  // second DSH process) rotated it while this request was in flight, overwriting the
  // file with our older snapshot would discard their pair and sign every client out.
  if (latest !== undefined && latest !== auth?.tokens?.refresh_token) {
    return { adopted: true, tokens: latest }
  }
  const next = {
    ...auth,
    tokens: { ...(auth?.tokens ?? {}), ...tokens },
    last_refresh: new Date().toISOString(),
  }
  const temporary = `${target}.dsh-${process.pid}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, target)
    return { adopted: false }
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/**
 * Read only the stored token fields without going through the full validation, so a
 * refresh can compare the file before overwriting it.
 * @param {string} path - Codex auth file.
 * @returns {Promise<string | undefined>} the refresh token currently on disk.
 */
async function readStoredTokens(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    const token = parsed?.tokens?.refresh_token
    return typeof token === 'string' ? token : undefined
  } catch {
    return undefined
  }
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
    // elsewhere). Renew once, then retry — but a systematically rejected token must
    // not rotate the user's refresh token on every single dictation.
    if (Date.now() - lastRefreshAttemptAt < REFRESH_COOLDOWN_MS) {
      throw fatalError('OpenAI не принял вход Codex. Повторите через минуту или выполните codex login.')
    }
    const renewed = await refreshAccessToken(settings, signal)
    response = await mintRequest(renewed, session, signal)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw fatalError('OpenAI не принял вход Codex. Выполните codex login.')
    }
    const message = response.status === 400
      ? 'OpenAI не открыл сессию (400). Проверьте модель в настройках.'
      : `OpenAI не открыл сессию (${response.status}). Повторите позже.`
    // 429 and 5xx are transient; a 400 is a permanent request problem (model,
    // fields) and retrying it would only repeat the same rejection.
    if (response.status === 429 || response.status >= 500) throw retryableError(message)
    throw fatalError(message)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    // A malformed success body comes from the endpoint, not from the sign-in.
    throw retryableError('OpenAI не выдал ключ сессии. Повторите попытку.')
  }
  const secret = typeof payload?.value === 'string' && payload.value !== ''
    ? payload.value
    : payload?.client_secret?.value
  if (typeof secret !== 'string' || secret === '') {
    throw retryableError('OpenAI не выдал ключ сессии. Повторите попытку.')
  }
  return secret
}

async function mintRequest(token, session, signal) {
  try {
    return await fetch(CLIENT_SECRETS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session }),
      signal: withTimeout(signal, 30000),
    })
  } catch (error) {
    if (signal.aborted) throw cancellationError(signal)
    // A transport failure otherwise surfaces as the runtime's English `TypeError`.
    throw retryableError('Нет соединения с OpenAI. Проверьте сеть и повторите.')
  }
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
    if (/^(whisper|gpt-4o|gpt-realtime-whisper)/.test(settings.model)) transcription.language = language
    else transcription.languages = [language]
  }
  // The latency hint is a live-model feature; sending it to any other model is
  // rejected by the endpoint (and used to turn into a silent partial transcript).
  const LIVE_DELAY_MODELS = /^(gpt-live-transcribe|gpt-realtime-whisper)/
  if (settings.delay !== '' && LIVE_DELAY_MODELS.test(settings.model)) transcription.delay = settings.delay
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
  const stallMs = Math.max(20_000, settings.chunkSeconds * 2000)
  const uploadStallMs = uploadStallTimeout(stallMs)
  const timeoutMs = Math.max(45_000, Math.round(audioSeconds * 1500) + 45_000, stallMs + 15_000)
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
    // A transport-level WebSocket failure is transient, unlike a permanent
    // `invalid_request_error` arriving as a session message event.
    collector.fail('Нет соединения с OpenAI. Проверьте сеть.', true)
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
        // Throttle on the socket's own queue instead of a fixed delay: a 10-minute
        // recording used to add ~3 s of self-inflicted sending time, and a slow link
        // would still push the whole recording into the queue. A queue that never
        // drains (half-open connection, no error/close event) must fail retryably
        // instead of waiting forever, so a bounded stall without any drain progress
        // is an error. A decrease in `bufferedAmount` resets the bound.
        let buffered = socket.bufferedAmount
        let lastBuffered = buffered
        let lastDrainAt = Date.now()
        while (buffered > MAX_BUFFERED_BYTES) {
          signal.throwIfAborted()
          if (collector.error !== null) break
          buffered = socket.bufferedAmount
          if (buffered < lastBuffered) {
            lastBuffered = buffered
            lastDrainAt = Date.now()
          }
          if (Date.now() - lastDrainAt >= uploadStallMs) {
            throw retryableError('OpenAI не принял аудио вовремя: отправка не завершена. Повторите попытку.')
          }
          await sleep(20)
        }
        socket.send(
          JSON.stringify({
            type: 'input_audio_buffer.append',
            audio: piece.subarray(offset, offset + SUB_CHUNK_BYTES).toString('base64'),
          }),
        )
      }
      socket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
      commits += 1
    }
    await awaitTranscripts(collector, commits, timeoutMs, signal, stallMs)
    // A failed fragment means part of the dictation has no transcript at all; the
    // user must not receive the remaining words as if they were the whole message.
    if (collector.failed.size > 0) {
      const [itemId, reason] = collector.failed.entries().next().value
      throw retryableError(`OpenAI не расшифровал часть записи (${itemId}): ${reason}. Повторите попытку.`)
    }
    // A session error carries the server's own classification: server/rate-limit
    // failures are retryable, request and unknown errors are fatal.
    if (collector.error !== null) throw collectorError(collector)
    // `awaitTranscripts` only returns once every sent commit is settled, so a
    // socket that closed early has already failed the attempt; the text here is
    // complete even when it is empty (a silent fragment).
    return collectorText(collector)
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
 * Whether the recording carries no usable speech energy.
 *
 * A peak this low cannot be speech after the recorder's own normalization; sending it
 * would open a session, cost a request, and wait out the no-progress timeout.
 * @param {Buffer} pcm - PCM16 mono.
 * @returns {boolean} true when every sample is near digital silence.
 */
function isSilent(pcm) {
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    if (Math.abs(pcm.readInt16LE(offset)) > 64) return false
  }
  return true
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
 * Wait until every sent commit has a result, the socket ends, or the deadline passes.
 *
 * A close is a clean end only when all sent commits are settled. If the socket
 * closes earlier, the items whose `committed` event was lost never entered the
 * arrival list, so there is no way to tell which transcripts are missing: the
 * only correct behaviour is a retryable failure, never the partial text.
 * @param {ReturnType<typeof createCollector>} collector - event accumulator.
 * @param {number} commits - commits sent.
 * @param {number} timeoutMs - overall deadline.
 * @param {AbortSignal} signal - caller cancellation.
 * @param {number} stallMs - no-progress bound.
 */
async function awaitTranscripts(collector, commits, timeoutMs, signal, stallMs) {
  const deadline = Date.now() + timeoutMs
  const stall = Math.max(20_000, Number.isFinite(stallMs) ? stallMs : 0)
  const incomplete = () => collector.pending.length > 0 || collector.settled < commits
  let lastProgress = ''
  let lastProgressAt = Date.now()
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (collector.error !== null) throw collectorError(collector)
    if (!incomplete()) return
    if (collector.closed) throw incompleteCloseError(collector)
    const progress = `${collector.order.length}:${collector.settled}`
    if (progress !== lastProgress) {
      lastProgress = progress
      lastProgressAt = Date.now()
    } else if (Date.now() - lastProgressAt > stall) {
      // Returning here would report a truncated dictation as success; a dictation
      // tool that silently loses words is worse than one that reports an error.
      throw retryableError('OpenAI не ответил вовремя: расшифровка не завершена. Повторите попытку.')
    }
    await sleep(50)
  }
  if (incomplete()) {
    if (collector.closed) throw incompleteCloseError(collector)
    throw retryableError('OpenAI не ответил вовремя: расшифровка не завершена. Повторите попытку.')
  }
}

/**
 * The failure for a socket that closed before every sent commit settled.
 * @param {ReturnType<typeof createCollector>} collector - event accumulator.
 * @returns {Error} retryable incomplete-close error.
 */
function incompleteCloseError(collector) {
  return retryableError(`Соединение с OpenAI закрылось (${collector.closeCode}): расшифровка не завершена. Повторите попытку.`)
}

/**
 * Build the error a session `error` event represents, preserving the server's own
 * classification instead of retrying permanent request errors.
 * @param {ReturnType<typeof createCollector>} collector - event accumulator.
 * @returns {Error} retryable or fatal error carrying the collected message.
 */
function collectorError(collector) {
  return collector.errorRetryable === true ? retryableError(collector.error) : fatalError(collector.error)
}

/**
 * Whether a Realtime `error` event is worth another fresh session. Server and
 * rate-limit failures are transient; `invalid_request_error` (a wrong model or
 * field) and unknown types are permanent, matching the retry policy's
 * conservative default for unrecognized failures.
 * @param {unknown} detail - the event's `error` object.
 * @returns {boolean} true when retrying may succeed.
 */
function isTransientSessionError(detail) {
  const type = typeof detail?.type === 'string' ? detail.type : ''
  const code = typeof detail?.code === 'string' ? detail.code : ''
  if (type === 'server_error') return true
  return type === 'rate_limit_error' || type === 'rate_limit_exceeded'
    || code === 'rate_limit_error' || code === 'rate_limit_exceeded'
}

/**
 * The no-drain bound for an upload backpressure wait, read at call time so tests
 * can shrink it.
 * @param {number} fallbackMs - the attempt's stall bound.
 * @returns {number} milliseconds without drain progress before the wait fails.
 */
function uploadStallTimeout(fallbackMs) {
  const value = uploadStallHook.milliseconds
  return Number.isFinite(value) && value > 0 ? value : fallbackMs
}

function waitForOpen(socket, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(retryableError('OpenAI не ответил за 20 секунд. Повторите попытку.'))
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
      reject(retryableError('Нет соединения с OpenAI. Проверьте сеть.'))
    }
    const onClose = (event) => {
      cleanup()
      reject(retryableError(`OpenAI закрыл соединение (${event.code}). Повторите попытку.`))
    }
    const onAbort = () => {
      cleanup()
      reject(cancellationError(signal))
    }
    socket.addEventListener('open', onOpen, { once: true })
    socket.addEventListener('error', onError, { once: true })
    socket.addEventListener('close', onClose, { once: true })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Upper bound on one transcript: a 10-minute dictation is far below this. */
const MAX_TRANSCRIPT_CHARS = 100_000

/**
 * Normalize server-provided transcript text: drop control characters (an ANSI
 * escape in a transcript would reach the composer and the logs) and collapse runs
 * of whitespace.
 * @param {string} text - raw transcript.
 * @returns {string} clean single-line text.
 */
function cleanTranscript(text) {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TRANSCRIPT_CHARS)
}

/**
 * Accumulate fragment transcripts, keyed by the item id their commit reported.
 */
function createCollector() {
  return {
    /** @type {string[]} */ arrival: [],
    /** @type {Set<string>} */ arrivalSeen: new Set(),
    /** @type {Map<string, string | null>} */ previousOf: new Map(),
    /** @type {Map<string, string>} */ byId: new Map(),
    /** @type {Map<string, string>} */ failed: new Map(),
    /** @type {string[]} */ unmatched: [],
    /** @type {string | null} */ error: null,
    /** Whether the first session-level `error` is transient; false is the safe default. */
    errorRetryable: false,
    closed: false,
    closeCode: 0,
    /** Add an item id to the arrival list and the previous_item_id chain. */
    remember(itemId, previousId) {
      if (typeof itemId !== 'string' || itemId === '') return
      if (!this.arrivalSeen.has(itemId)) {
        this.arrivalSeen.add(itemId)
        this.arrival.push(itemId)
      }
      if (!this.previousOf.has(itemId)) {
        this.previousOf.set(itemId, typeof previousId === 'string' && previousId !== '' ? previousId : null)
      }
    },
    /**
     * Record the first session-level error together with its retry classification,
     * so a permanent request error is not replayed on a fresh session.
     * @param {string} message - cleaned message, already prefixed with `OpenAI:`.
     * @param {boolean} retryable - whether another session may succeed.
     */
    fail(message, retryable) {
      if (this.error !== null) return
      this.error = message
      this.errorRetryable = retryable === true
    },
    handle(event) {
      const type = typeof event?.type === 'string' ? event.type : ''
      if (type === 'input_audio_buffer.committed') {
        this.remember(event.item_id, event.previous_item_id)
        return
      }
      if (type === 'conversation.item.input_audio_transcription.completed') {
        const itemId = event.item_id
        const text = typeof event.transcript === 'string' ? cleanTranscript(event.transcript) : ''
        if (typeof itemId === 'string' && itemId !== '') {
          // An empty transcript is a settled item: the audio was silence. Not
          // recording it left the item pending until the stall timeout.
          this.byId.set(itemId, text)
          this.remember(itemId, undefined)
        } else if (text !== '') {
          this.unmatched.push(text)
        }
        return
      }
      if (type === 'conversation.item.input_audio_transcription.failed') {
        const itemId = event.item_id
        const detail = event.error
        const message = typeof detail?.message === 'string' && detail.message.trim() !== ''
          ? cleanTranscript(detail.message).slice(0, 200)
          : 'OpenAI не расшифровал фрагмент'
        if (typeof itemId === 'string' && itemId !== '') {
          this.failed.set(itemId, message)
          this.remember(itemId, undefined)
        } else {
          this.fail(`OpenAI: ${message}`, true)
        }
        return
      }
      if (type === 'error') {
        const detail = event.error
        const raw = typeof detail?.message === 'string' ? detail.message : 'неизвестная ошибка'
        const message = raw.replace(/\s+/g, ' ').trim().slice(0, 120)
        this.fail(`OpenAI: ${message}`, isTransientSessionError(detail))
      }
    },
    /**
     * Committed items in audio order.
     *
     * The API reports each commit with `previous_item_id`, which chains the items
     * exactly as they were appended. Arrival order is not guaranteed, and sorting by
     * arrival would reorder the words of the transcript, so the chain is walked from
     * whichever item has no recorded predecessor. Items whose predecessor is unknown
     * (a lost event) are appended in arrival order.
     * @returns {string[]} item ids in audio order.
     */
    get order() {
      const ordered = []
      const seen = new Set()
      let current = this.arrival.find((itemId) => (this.previousOf.get(itemId) ?? null) === null)
      while (typeof current === 'string' && !seen.has(current)) {
        seen.add(current)
        ordered.push(current)
        current = this.arrival.find((itemId) => this.previousOf.get(itemId) === current)
      }
      for (const itemId of this.arrival) if (!seen.has(itemId)) ordered.push(itemId)
      return ordered
    },
    get pending() {
      return this.order.filter((itemId) => !this.byId.has(itemId) && !this.failed.has(itemId))
    },
    get settled() {
      return this.order.filter((itemId) => this.byId.has(itemId) || this.failed.has(itemId)).length + this.unmatched.length
    },
  }
}

function collectorText(collector) {
  const parts = collector.order
    .map((itemId) => collector.byId.get(itemId))
    .filter((text) => typeof text === 'string' && text !== '')
  return [...parts, ...collector.unmatched].join(' ').trim().slice(0, MAX_TRANSCRIPT_CHARS)
}

// ------------------------------------------------------------------ audio

/**
 * Parse the canonical recording the Voice Input Remote validates: WAV, usually
 * 16 kHz mono PCM16. Other PCM16 layouts are accepted and downmixed/resampled.
 * @param {Uint8Array} bytes - WAV file bytes.
 */
function parseWav(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 44) {
    throw fatalError('Запись слишком короткая.')
  }
  const ascii = (offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') {
    throw fatalError('Формат записи не поддерживается.')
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
    // A short `fmt ` chunk would otherwise be read out of the following chunk's bytes.
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.byteLength) {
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
  if (format === null || data === null) throw fatalError('Запись не читается.')
  if (format.bits !== 16) throw fatalError('Формат записи не поддерживается.')
  if (format.channels < 1 || format.sampleRate < 8000) {
    throw fatalError('Формат записи не поддерживается.')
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

/**
 * Build an error that the retry loop may repeat: an OpenAI-side failure that is
 * expected to be transient, such as a dropped socket or a 429.
 * @param {string} message - short Russian sentence shown in the Voice Input toolbar.
 * @returns {Error} error tagged `retryable: true`.
 */
function retryableError(message) {
  const error = new Error(message)
  error.retryable = true
  return error
}

/**
 * Build an error that retrying cannot fix: a credential, input, or protocol
 * problem. The loop rethrows it on the first attempt.
 * @param {string} message - short Russian sentence shown in the Voice Input toolbar.
 * @returns {Error} error tagged `retryable: false`.
 */
function fatalError(message) {
  const error = new Error(message)
  error.retryable = false
  return error
}

/**
 * The error a cancelled attempt throws. The caller's own reason wins, so the
 * existing cancellation message is preserved; it is never marked retryable.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Error} cancellation error.
 */
function cancellationError(signal) {
  const error = signal?.reason instanceof Error ? signal.reason : new Error('Transcription cancelled.')
  try {
    error.retryable = false
  } catch {
    // A frozen caller-provided reason still carries its own identity; the retry
    // loop detects cancellation through the signal.
  }
  return error
}

/**
 * @param {unknown} error - error thrown by one attempt.
 * @returns {boolean} true only when the error was explicitly marked transient.
 */
function isRetryable(error) {
  return Boolean(error) && error.retryable === true
}

/**
 * A cancelled attempt must never be retried, even if some error along the way
 * carries a stale tag.
 * @param {unknown} error - error thrown by one attempt.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {boolean} true when the caller cancelled the attempt.
 */
function isCancellation(error, signal) {
  if (signal?.aborted === true) return true
  if (signal !== undefined && signal.reason !== undefined && error === signal.reason) return true
  return Boolean(error) && error.name === 'AbortError'
}

/** Attempt count for one transcription, read from the test-overridable policy. */
function retryAttempts() {
  const value = retryPolicy.attempts
  return Number.isInteger(value) && value > 0 ? value : RETRY_ATTEMPTS
}

/**
 * Delay before retry number `attempt` (1-based). The last configured delay is
 * reused if an override lists fewer delays than attempts.
 * @param {number} attempt - the attempt that just failed.
 * @returns {number} delay in milliseconds.
 */
function retryDelay(attempt) {
  const delays = Array.isArray(retryPolicy.backoffMs) ? retryPolicy.backoffMs : RETRY_BACKOFF_MS
  const value = delays[Math.min(Math.max(0, attempt - 1), delays.length - 1)]
  return Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Sleep between attempts, but stop at once when the caller cancels.
 * @param {number} attempt - the attempt that just failed.
 * @param {AbortSignal} signal - caller cancellation.
 */
async function waitBeforeRetry(attempt, signal) {
  if (signal.aborted) throw cancellationError(signal)
  const delay = retryDelay(attempt)
  if (delay <= 0) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, delay)
    const onAbort = () => {
      cleanup()
      reject(cancellationError(signal))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Pure helpers exported for the unit tests: they are the parts of the plugin that
 * can be checked without a Host, a microphone, or OpenAI. `retryPolicy` is a
 * mutable test hook: the retry loop reads it at call time, and tests shrink the
 * delays and attempt count temporarily.
 */
export const internals = {
  DEFAULT_MODEL,
  DEFAULT_CHUNK_SECONDS,
  DEFAULT_PROMPT,
  REALTIME_RATE,
  MIN_COMMIT_BYTES,
  LANGUAGES,
  retryPolicy,
  uploadStallMs: uploadStallHook,
  resolveSettings,
  transcriptionSession,
  parseWav,
  toRealtimePcm,
  resample,
  splitIntoFragments,
  quietSplitPoint,
  createCollector,
  collectorText,
  jwtExpiresAt,
  withTimeout,
  parseEvent,
  isSilent,
  readAuth,
  persistTokens,
  cleanTranscript,
}

