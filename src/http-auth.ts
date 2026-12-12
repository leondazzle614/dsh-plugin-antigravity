import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'

export const ANTIGRAVITY_OAUTH_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const ANTIGRAVITY_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const ANTIGRAVITY_OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'

export const ANTIGRAVITY_OAUTH_CLIENT_ID =
  '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'
export const DEFAULT_ANTIGRAVITY_OAUTH_CLIENT_SECRET = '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'
export const ANTIGRAVITY_OAUTH_REDIRECT_URI = 'http://localhost:8085/callback'
export const ANTIGRAVITY_OFFICIAL_OOB_REDIRECT_URI = 'https://antigravity.google/oauth-callback'
export const ANTIGRAVITY_OAUTH_CALLBACK_PORT = 8085

export const ANTIGRAVITY_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
].join(' ')

export const ANTIGRAVITY_PROD_BASE_URL = 'https://cloudcode-pa.googleapis.com'
export const ANTIGRAVITY_DAILY_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com'
export const DEFAULT_ANTIGRAVITY_USER_AGENT_VERSION = '2.23.0'

const PENDING_SESSION_TTL_MS = 30 * 60 * 1000
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000
const DEFAULT_METADATA_TIMEOUT_MS = 15_000
const LOOPBACK_TIMEOUT_MS = 5 * 60 * 1000

export interface StoredHttpOAuthCredentials {
  readonly version: 1
  readonly refreshToken: string
  readonly accessToken?: string
  readonly expiresAt?: number
  readonly projectId?: string
  readonly email?: string
  readonly tierId?: string
  readonly planType?: string
  readonly updatedAt: number
}

export interface PendingHttpOAuthSession {
  readonly state: string
  readonly codeVerifier: string
  readonly redirectUri: string
  readonly createdAt: number
}

export interface HttpOAuthClientOptions {
  readonly isolatedDir: string
  readonly clientSecret?: string
  readonly userAgentVersion?: string
  readonly baseUrls?: readonly string[]
  readonly explicitProjectId?: string
  readonly refreshTokenOverride?: string
  readonly refreshTokenEnv?: string
  readonly fetchImpl?: typeof fetch
}

export interface ResolvedHttpAuthContext {
  readonly accessToken: string
  readonly projectId: string
  readonly email?: string
  readonly tierId?: string
  readonly planType?: string
  readonly credentials: StoredHttpOAuthCredentials
}

export interface StartedHttpOAuthFlow {
  readonly authUrl: string
  /** Short local redirect URL (`http://localhost:8085/start`) with no query params, immune to chat autolink truncation or `&amp;` escaping. */
  readonly localStartUrl?: string
  readonly redirectUri: string
  readonly state: string
  readonly loopbackListening: boolean
  /** Resolves when the local loopback listener captures the callback, or null if timed out/closed/not listening. */
  readonly waitForCallback: (signal?: AbortSignal) => Promise<ResolvedHttpAuthContext | null>
  readonly stopListener: () => void
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function normalizeUserAgentVersion(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (/^\d+\.\d+\.\d+$/.test(trimmed)) return trimmed
  const envVer = (process.env.ANTIGRAVITY_USER_AGENT_VERSION ?? '').trim()
  if (/^\d+\.\d+\.\d+$/.test(envVer)) return envVer
  return DEFAULT_ANTIGRAVITY_USER_AGENT_VERSION
}

export function buildAntigravityUserAgent(version?: string): string {
  return `antigravity/hub/${normalizeUserAgentVersion(version)} windows/amd64`
}

export function resolveOAuthClientSecret(override?: string): string {
  const trimmed = (override ?? '').trim()
  if (trimmed) return trimmed
  const envSecret = (process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? '').trim()
  if (envSecret) return envSecret
  return DEFAULT_ANTIGRAVITY_OAUTH_CLIENT_SECRET
}

export function getMetadataBaseUrls(override?: readonly string[]): readonly string[] {
  if (override && override.length > 0) {
    return override.map((url) => url.replace(/\/+$/, ''))
  }
  return [ANTIGRAVITY_PROD_BASE_URL, ANTIGRAVITY_DAILY_BASE_URL]
}

export function isPaidPlanType(planType?: string): boolean {
  const lower = (planType ?? '').trim().toLowerCase()
  if (lower === 'pro' || lower === 'ultra') return true
  return (lower.startsWith('g1-pro-') || lower.startsWith('g1-ultra-')) && lower.endsWith('-tier')
}

export function getForwardBaseUrls(override?: readonly string[], planType?: string): readonly string[] {
  if (override && override.length > 0) {
    return override.map((url) => url.replace(/\/+$/, ''))
  }
  // Matches sub2api resolveAntigravityForwardBaseURL (`availableURLs := []string{baseURL}`):
  // Google binds Pro/Ultra paid accounts to daily-cloudcode-pa (prod always returns 429 for them)
  // and Free accounts to cloudcode-pa (daily rejects them with 401/429). Never fall back across
  // mismatched endpoints when planType is known, otherwise transient errors on the primary endpoint
  // skip retries and get masked by a permanent 429 from the wrong endpoint.
  if (isPaidPlanType(planType)) {
    return [ANTIGRAVITY_DAILY_BASE_URL]
  }
  const normalizedPlan = (planType ?? '').trim().toLowerCase()
  if (normalizedPlan === 'free' || normalizedPlan === 'free-tier') {
    return [ANTIGRAVITY_PROD_BASE_URL]
  }
  return [ANTIGRAVITY_PROD_BASE_URL, ANTIGRAVITY_DAILY_BASE_URL]
}

export function mapTierIdToPlanType(tierId?: string): string {
  const lower = (tierId ?? '').trim().toLowerCase()
  if (!lower || lower === 'free-tier') return 'Free'
  if (lower === 'g1-pro-tier' || (lower.startsWith('g1-pro-') && lower.endsWith('-tier'))) return 'Pro'
  if (lower === 'g1-ultra-tier' || (lower.startsWith('g1-ultra-') && lower.endsWith('-tier'))) return 'Ultra'
  return tierId?.trim() || 'Free'
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = JSON.stringify(data, null, 2) + '\n'
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmpPath, filePath)
    } catch {
      writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 })
    }
  } finally {
    rmSync(tmpPath, { force: true })
  }
}

export function httpCredentialsPath(isolatedDir: string): string {
  return join(isolatedDir, 'http-oauth-credentials.json')
}

export function httpPendingSessionPath(isolatedDir: string): string {
  return join(isolatedDir, 'http-oauth-pending.json')
}

export function loadStoredHttpCredentials(isolatedDir: string): StoredHttpOAuthCredentials | undefined {
  const path = httpCredentialsPath(isolatedDir)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredHttpOAuthCredentials>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.refreshToken !== 'string' || !parsed.refreshToken.trim()) {
      return undefined
    }
    return {
      version: 1,
      refreshToken: parsed.refreshToken.trim(),
      ...(typeof parsed.accessToken === 'string' && parsed.accessToken ? { accessToken: parsed.accessToken } : {}),
      ...(typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? { expiresAt: parsed.expiresAt } : {}),
      ...(typeof parsed.projectId === 'string' && parsed.projectId.trim() ? { projectId: parsed.projectId.trim() } : {}),
      ...(typeof parsed.email === 'string' && parsed.email.trim() ? { email: parsed.email.trim() } : {}),
      ...(typeof parsed.tierId === 'string' && parsed.tierId.trim() ? { tierId: parsed.tierId.trim() } : {}),
      ...(typeof parsed.planType === 'string' && parsed.planType.trim() ? { planType: parsed.planType.trim() } : {}),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    }
  } catch {
    return undefined
  }
}

export function saveStoredHttpCredentials(isolatedDir: string, creds: StoredHttpOAuthCredentials): void {
  atomicWriteJson(httpCredentialsPath(isolatedDir), creds)
}

export function clearStoredHttpCredentials(isolatedDir: string): void {
  rmSync(httpCredentialsPath(isolatedDir), { force: true })
  rmSync(httpPendingSessionPath(isolatedDir), { force: true })
}

export function loadPendingHttpOAuthSession(isolatedDir: string): PendingHttpOAuthSession | undefined {
  const path = httpPendingSessionPath(isolatedDir)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PendingHttpOAuthSession>
    if (
      !parsed ||
      typeof parsed.state !== 'string' ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.redirectUri !== 'string' ||
      typeof parsed.createdAt !== 'number'
    ) {
      return undefined
    }
    if (Date.now() - parsed.createdAt > PENDING_SESSION_TTL_MS) {
      rmSync(path, { force: true })
      return undefined
    }
    return parsed as PendingHttpOAuthSession
  } catch {
    return undefined
  }
}

export function savePendingHttpOAuthSession(isolatedDir: string, session: PendingHttpOAuthSession): void {
  atomicWriteJson(httpPendingSessionPath(isolatedDir), session)
}

export function clearPendingHttpOAuthSession(isolatedDir: string): void {
  rmSync(httpPendingSessionPath(isolatedDir), { force: true })
}

export function buildAntigravityAuthorizationUrl(state: string, codeChallenge: string, redirectUri = ANTIGRAVITY_OAUTH_REDIRECT_URI): string {
  // Encode spaces as %20 (rather than '+') and place response_type=code first for maximum
  // compatibility across mobile browsers and link parsers.
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['response_type', 'code'],
    ['client_id', ANTIGRAVITY_OAUTH_CLIENT_ID],
    ['redirect_uri', redirectUri],
    ['scope', ANTIGRAVITY_OAUTH_SCOPES],
    ['state', state],
    ['code_challenge', codeChallenge],
    ['code_challenge_method', 'S256'],
    ['access_type', 'offline'],
    ['prompt', 'consent'],
    ['include_granted_scopes', 'true'],
  ]
  const query = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  return `${ANTIGRAVITY_OAUTH_AUTHORIZE_URL}?${query}`
}

const GOOGLE_OAUTH_CODE_REGEX = /(?:^|[\s"'`<(:=：])((?:4\/0|4%2[fF]0)[A-Za-z0-9._~%+/@-]{8,})(?=$|[\s"'`>)\],;。，])/
const EMBEDDED_HTTP_URL_REGEX = /https?:\/\/[^\s"'`<>]+/i

export function parseOAuthCallbackInput(rawInput: string): { readonly code: string; readonly state?: string } {
  const raw = rawInput.trim()
  const trimmed = raw.replace(/^["'`<]+|["'`>]+$/g, '').trim()
  if (!trimmed) {
    throw new Error('OAuth callback URL or authorization code is empty')
  }

  // Case 1: Full URL (either standalone or embedded in pasted instructions)
  const urlMatch = EMBEDDED_HTTP_URL_REGEX.exec(raw)
  if (urlMatch) {
    let parsed: URL
    try {
      parsed = new URL(urlMatch[0].replace(/["'`>,;。，]+$/, ''))
    } catch (error) {
      throw new Error(`Invalid OAuth callback URL: ${error instanceof Error ? error.message : String(error)}`)
    }
    const oauthError = parsed.searchParams.get('error')
    if (oauthError) {
      const desc = parsed.searchParams.get('error_description')
      throw new Error(`Google OAuth error: ${oauthError}${desc ? ` (${desc})` : ''}`)
    }
    const code = parsed.searchParams.get('code')?.trim()
    if (!code) {
      throw new Error('Callback URL does not contain a "code" query parameter')
    }
    const state = parsed.searchParams.get('state')?.trim() || undefined
    return { code, state }
  }

  // Case 2: Query string snippet (e.g. ?code=...&state=... or code=...&state=...)
  if (trimmed.includes('code=')) {
    const queryStr = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed
    const params = new URLSearchParams(queryStr)
    const code = params.get('code')?.trim()
    if (code) {
      const state = params.get('state')?.trim() || undefined
      return { code, state }
    }
  }

  // Case 3: Google OAuth `4/0...` (or URL-encoded `4%2F0...`) authorization code,
  // even when pasted along with Google's "Paste this code into your application..." / 中文提示文案.
  const codeMatch = GOOGLE_OAUTH_CODE_REGEX.exec(raw)
  if (codeMatch?.[1]) {
    let extracted = codeMatch[1].trim()
    if (/^4%2[fF]0/.test(extracted)) {
      try {
        extracted = decodeURIComponent(extracted)
      } catch {
        extracted = extracted.replace(/^4%2[fF]0/, '4/0')
      }
    }
    return { code: extracted }
  }

  // Case 4: Bare authorization code
  return { code: trimmed }
}

interface GoogleTokenResponse {
  readonly access_token: string
  readonly expires_in?: number
  readonly refresh_token?: string
  readonly token_type?: string
  readonly scope?: string
}

interface LoadCodeAssistResult {
  readonly projectId?: string
  readonly tierId?: string
}

function shouldFallbackStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || status >= 500
}

function extractTierId(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined
  if (raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
    return ((raw as { id: string }).id).trim() || undefined
  }
  return undefined
}

function extractProjectIdField(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined
  if (raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string') {
    return ((raw as { id: string }).id).trim() || undefined
  }
  return undefined
}

export function formatNetworkError(error: unknown): string {
  const seen = new Set<unknown>()
  const walk = (val: unknown): string => {
    if (seen.has(val)) return ''
    seen.add(val)
    if (val instanceof Error) {
      const code = (val as NodeJS.ErrnoException).code
      const head = code ? `${val.message} [${code}]` : val.message
      const agg =
        val instanceof AggregateError && val.errors.length > 0
          ? ` (${val.errors.map(walk).filter(Boolean).join('; ')})`
          : ''
      const cause = val.cause !== undefined && val.cause !== null ? walk(val.cause) : ''
      const suffix = cause && cause !== val.message ? `: ${cause}` : ''
      return `${head}${agg}${suffix}`
    }
    return String(val)
  }
  return walk(error)
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    return await fetchImpl(url, { ...init, signal: combinedSignal })
  } catch (error) {
    throw new Error(`Network request to ${url} failed: ${formatNetworkError(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
}

export class AntigravityHttpAuthManager {
  private refreshInFlight: Promise<ResolvedHttpAuthContext> | undefined
  private activeLoopbackServer: http.Server | undefined

  constructor(private readonly options: HttpOAuthClientOptions) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch
  }

  private get userAgent(): string {
    return buildAntigravityUserAgent(this.options.userAgentVersion)
  }

  private resolveConfiguredRefreshToken(): string | undefined {
    const direct = this.options.refreshTokenOverride?.trim()
    if (direct) return direct
    const envName = this.options.refreshTokenEnv?.trim() || 'ANTIGRAVITY_REFRESH_TOKEN'
    const fromEnv = process.env[envName]?.trim()
    return fromEnv || undefined
  }

  hasCredentials(): boolean {
    return Boolean(loadStoredHttpCredentials(this.options.isolatedDir) || this.resolveConfiguredRefreshToken())
  }

  getStoredCredentials(): StoredHttpOAuthCredentials | undefined {
    return loadStoredHttpCredentials(this.options.isolatedDir)
  }

  clearCredentials(): void {
    this.stopLoopbackServer()
    this.refreshInFlight = undefined
    clearStoredHttpCredentials(this.options.isolatedDir)
  }

  stopLoopbackServer(): void {
    if (!this.activeLoopbackServer) return
    try {
      this.activeLoopbackServer.close()
    } catch {
      // ignore
    }
    this.activeLoopbackServer = undefined
  }

  /**
   * Starts a pure-JS PKCE Google OAuth login flow.
   * Persists pending PKCE state to disk (survives app restart/backgrounding).
   *
   * On desktop platforms, best-effort listens on `127.0.0.1:8085` so local browsers complete
   * automatically. On mobile platforms (`openharmony` / `android`), loopback listening is
   * disabled by default because OS background suspension leaves the kernel TCP listen queue
   * accepting connections without JS waking up—causing the browser redirect to hang instead
   * of failing fast with `ERR_CONNECTION_REFUSED` so the user can copy the callback URL.
   */
  async startLogin(
    onCompletedOrOptions?:
      | ((resolved: ResolvedHttpAuthContext) => void | Promise<void>)
      | {
          readonly onCompleted?: (resolved: ResolvedHttpAuthContext) => void | Promise<void>
          readonly enableLoopback?: boolean
        },
  ): Promise<StartedHttpOAuthFlow> {
    this.stopLoopbackServer()

    const onCompleted =
      typeof onCompletedOrOptions === 'function' ? onCompletedOrOptions : onCompletedOrOptions?.onCompleted
    const isMobilePlatform =
      (process.platform as string) === 'openharmony' || (process.platform as string) === 'android'
    const enableLoopback =
      typeof onCompletedOrOptions === 'object' && onCompletedOrOptions?.enableLoopback !== undefined
        ? onCompletedOrOptions.enableLoopback
        : !isMobilePlatform

    const state = base64UrlEncode(randomBytes(32))
    const codeVerifier = base64UrlEncode(randomBytes(32))
    const codeChallenge = base64UrlEncode(createHash('sha256').update(codeVerifier).digest())
    // On HarmonyOS / mobile (no loopback listener), use Google's official Antigravity OAuth callback
    // page (`https://antigravity.google/oauth-callback`), which renders a clean one-tap Copy box for
    // the `4/0...` authorization code instead of a browser "connection refused" error page.
    const redirectUri = enableLoopback
      ? ANTIGRAVITY_OAUTH_REDIRECT_URI
      : ANTIGRAVITY_OFFICIAL_OOB_REDIRECT_URI

    savePendingHttpOAuthSession(this.options.isolatedDir, {
      state,
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    })

    const authUrl = buildAntigravityAuthorizationUrl(state, codeChallenge, redirectUri)

    if (!enableLoopback) {
      return {
        authUrl,
        redirectUri,
        state,
        loopbackListening: false,
        waitForCallback: () => Promise.resolve(null),
        stopListener: () => {},
      }
    }

    let resolveCallback!: (value: ResolvedHttpAuthContext | null) => void
    let callbackSettled = false
    const callbackPromise = new Promise<ResolvedHttpAuthContext | null>((resolve) => {
      resolveCallback = (value) => {
        if (callbackSettled) return
        callbackSettled = true
        resolve(value)
      }
    })

    let loopbackListening = false
    let autoCloseTimer: ReturnType<typeof setTimeout> | undefined

    const server = http.createServer(async (req, res) => {
      try {
        const parsed = new URL(req.url || '/', `http://127.0.0.1:${ANTIGRAVITY_OAUTH_CALLBACK_PORT}`)
        if (parsed.pathname === '/start' || parsed.pathname === '/') {
          res.writeHead(302, {
            location: authUrl,
            'cache-control': 'no-store',
            connection: 'close',
          })
          res.end()
          return
        }
        if (parsed.pathname !== '/callback') {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
          res.end('Not found')
          return
        }
        const errParam = parsed.searchParams.get('error')
        if (errParam) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          res.end(`<html><body><h3>Google OAuth Failed</h3><p>${errParam}</p></body></html>`)
          return
        }
        const code = parsed.searchParams.get('code')?.trim()
        const returnedState = parsed.searchParams.get('state')?.trim()
        if (!code || (returnedState && returnedState !== state)) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          res.end('<html><body><h3>Invalid OAuth Callback</h3><p>Missing code or mismatched state.</p></body></html>')
          return
        }

        const resolved = await this.completeLoginWithCode(code, codeVerifier, redirectUri)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        res.end(
          `<html><body style="font-family:sans-serif;padding:24px;"><h2>Google Antigravity 登录成功</h2>` +
            `<p>账号：${resolved.email ?? '已认证'}（Project: ${resolved.projectId}）</p>` +
            `<p>可以关闭此页面并返回 DSH / DSH Go。</p></body></html>`,
        )
        void Promise.resolve(onCompleted?.(resolved)).catch(() => {})
        resolveCallback(resolved)
        this.stopLoopbackServer()
      } catch (error) {
        const message = formatNetworkError(error)
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        res.end(`<html><body><h3>Antigravity OAuth Exchange Failed</h3><pre>${message}</pre></body></html>`)
      }
    })

    await new Promise<void>((resolveStart) => {
      server.once('error', () => {
        loopbackListening = false
        resolveStart()
      })
      server.listen(ANTIGRAVITY_OAUTH_CALLBACK_PORT, '127.0.0.1', () => {
        loopbackListening = true
        this.activeLoopbackServer = server
        autoCloseTimer = setTimeout(() => {
          this.stopLoopbackServer()
          resolveCallback(null)
        }, LOOPBACK_TIMEOUT_MS)
        autoCloseTimer.unref?.()
        resolveStart()
      })
    })

    const stopListener = (): void => {
      if (autoCloseTimer) {
        clearTimeout(autoCloseTimer)
        autoCloseTimer = undefined
      }
      if (this.activeLoopbackServer === server) {
        this.stopLoopbackServer()
      } else {
        try {
          server.close()
        } catch {
          // ignore
        }
      }
      resolveCallback(null)
    }

    const waitForCallback = (signal?: AbortSignal): Promise<ResolvedHttpAuthContext | null> => {
      if (!loopbackListening) return Promise.resolve(null)
      if (!signal) return callbackPromise
      if (signal.aborted) {
        stopListener()
        return Promise.resolve(null)
      }
      return new Promise<ResolvedHttpAuthContext | null>((resolve) => {
        const onAbort = (): void => {
          stopListener()
          resolve(null)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        callbackPromise.then((result) => {
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        })
      })
    }

    return {
      authUrl,
      ...(loopbackListening ? { localStartUrl: `http://localhost:${ANTIGRAVITY_OAUTH_CALLBACK_PORT}/start` } : {}),
      redirectUri,
      state,
      loopbackListening,
      waitForCallback,
      stopListener,
    }
  }

  /**
   * Completes a pending PKCE login flow using either the pasted callback URL or bare authorization code.
   */
  async completeLoginFromInput(rawInput: string, signal?: AbortSignal): Promise<ResolvedHttpAuthContext> {
    const pending = loadPendingHttpOAuthSession(this.options.isolatedDir)
    if (!pending) {
      throw new Error(
        'No active Antigravity OAuth login session found (or it expired after 30 minutes). Run `/antigravity login` first.',
      )
    }
    const parsed = parseOAuthCallbackInput(rawInput)
    if (parsed.state && parsed.state !== pending.state) {
      throw new Error(
        'OAuth state mismatch. Make sure you pasted the callback URL from your latest `/antigravity login` link.',
      )
    }
    this.stopLoopbackServer()
    return this.completeLoginWithCode(parsed.code, pending.codeVerifier, pending.redirectUri, signal)
  }

  private async completeLoginWithCode(
    code: string,
    codeVerifier: string,
    redirectUri: string,
    signal?: AbortSignal,
  ): Promise<ResolvedHttpAuthContext> {
    const tokenResp = await this.exchangeAuthorizationCode(code, codeVerifier, redirectUri, signal)
    if (!tokenResp.refresh_token) {
      throw new Error(
        'Google OAuth did not return a refresh_token. Please revoke previous access or re-run `/antigravity login` with consent.',
      )
    }
    const resolved = await this.hydrateAndPersistCredentials(
      tokenResp.refresh_token,
      tokenResp.access_token,
      tokenResp.expires_in,
      undefined,
      signal,
    )
    clearPendingHttpOAuthSession(this.options.isolatedDir)
    return resolved
  }

  /**
   * Signs in directly with an existing Google Antigravity `refresh_token`.
   */
  async loginWithRefreshToken(refreshToken: string, signal?: AbortSignal): Promise<ResolvedHttpAuthContext> {
    const trimmed = refreshToken.trim()
    if (!trimmed) {
      throw new Error('Refresh token cannot be empty')
    }
    const tokenResp = await this.refreshAccessToken(trimmed, signal)
    return this.hydrateAndPersistCredentials(
      tokenResp.refresh_token || trimmed,
      tokenResp.access_token,
      tokenResp.expires_in,
      undefined,
      signal,
    )
  }

  /**
   * Returns a valid access token and Google Cloud Code `projectId`, transparently
   * refreshing expired tokens (single-flight across concurrent requests).
   */
  async getValidAuth(options?: { readonly forceRefresh?: boolean; readonly signal?: AbortSignal }): Promise<ResolvedHttpAuthContext> {
    const forceRefresh = options?.forceRefresh === true
    const stored = loadStoredHttpCredentials(this.options.isolatedDir)
    const explicitProject = this.options.explicitProjectId?.trim()

    if (
      !forceRefresh &&
      stored?.accessToken &&
      stored.expiresAt &&
      stored.expiresAt - Date.now() > TOKEN_REFRESH_BUFFER_MS &&
      (explicitProject || stored.projectId)
    ) {
      return {
        accessToken: stored.accessToken,
        projectId: explicitProject || stored.projectId!,
        email: stored.email,
        tierId: stored.tierId,
        planType: stored.planType,
        credentials: stored,
      }
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight
    }

    const refreshToken = stored?.refreshToken || this.resolveConfiguredRefreshToken()
    if (!refreshToken) {
      throw new Error(
        'Not signed in to Google Antigravity. Run `/antigravity login` to sign in with Google (or `/antigravity login --refresh-token <token>`).',
      )
    }

    const work = (async (): Promise<ResolvedHttpAuthContext> => {
      const tokenResp = await this.refreshAccessToken(refreshToken, options?.signal)
      return this.hydrateAndPersistCredentials(
        tokenResp.refresh_token || refreshToken,
        tokenResp.access_token,
        tokenResp.expires_in,
        stored,
        options?.signal,
      )
    })()

    this.refreshInFlight = work
    try {
      return await work
    } finally {
      if (this.refreshInFlight === work) {
        this.refreshInFlight = undefined
      }
    }
  }

  private async hydrateAndPersistCredentials(
    refreshToken: string,
    accessToken: string,
    expiresInSeconds: number | undefined,
    previous: StoredHttpOAuthCredentials | undefined,
    signal?: AbortSignal,
  ): Promise<ResolvedHttpAuthContext> {
    const expiresAt = Date.now() + Math.max(60, expiresInSeconds ?? 3600) * 1000
    let email = previous?.email
    if (!email) {
      email = await this.fetchUserEmail(accessToken, signal).catch(() => undefined)
    }

    let projectId = this.options.explicitProjectId?.trim() || previous?.projectId
    let tierId = previous?.tierId

    if (!projectId || !tierId) {
      try {
        const loaded = await this.loadCodeAssist(accessToken, signal)
        if (!projectId && loaded.projectId) projectId = loaded.projectId
        if (loaded.tierId) tierId = loaded.tierId
      } catch (error) {
        if (!projectId) throw error
      }

      if (!projectId) {
        const onboardTier = tierId || 'free-tier'
        projectId = await this.onboardUser(accessToken, onboardTier, signal)
      }
    }

    if (!projectId) {
      throw new Error(
        'Google Antigravity loadCodeAssist/onboardUser did not return a cloudaicompanionProject ID. Ensure your Google account has Antigravity/Cloud Code access, or set `projectId` in plugin config.',
      )
    }

    const planType = mapTierIdToPlanType(tierId)
    const creds: StoredHttpOAuthCredentials = {
      version: 1,
      refreshToken,
      accessToken,
      expiresAt,
      projectId,
      ...(email ? { email } : {}),
      ...(tierId ? { tierId } : {}),
      planType,
      updatedAt: Date.now(),
    }
    saveStoredHttpCredentials(this.options.isolatedDir, creds)
    return {
      accessToken,
      projectId,
      email,
      tierId,
      planType,
      credentials: creds,
    }
  }

  private async exchangeAuthorizationCode(
    code: string,
    codeVerifier: string,
    redirectUri: string,
    signal?: AbortSignal,
  ): Promise<GoogleTokenResponse> {
    const params = new URLSearchParams({
      client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
      client_secret: resolveOAuthClientSecret(this.options.clientSecret),
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    })

    const res = await fetchWithTimeout(
      this.fetchImpl,
      ANTIGRAVITY_OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      },
      DEFAULT_METADATA_TIMEOUT_MS,
      signal,
    )
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Google OAuth token exchange failed (HTTP ${res.status}): ${text.slice(0, 500)}`)
    }
    const parsed = JSON.parse(text) as GoogleTokenResponse
    if (!parsed.access_token) {
      throw new Error('Google OAuth token exchange succeeded without access_token')
    }
    return parsed
  }

  private async refreshAccessToken(refreshToken: string, signal?: AbortSignal): Promise<GoogleTokenResponse> {
    const params = new URLSearchParams({
      client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
      client_secret: resolveOAuthClientSecret(this.options.clientSecret),
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    })

    const res = await fetchWithTimeout(
      this.fetchImpl,
      ANTIGRAVITY_OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      },
      DEFAULT_METADATA_TIMEOUT_MS,
      signal,
    )
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Google OAuth token refresh failed (HTTP ${res.status}): ${text.slice(0, 500)}`)
    }
    const parsed = JSON.parse(text) as GoogleTokenResponse
    if (!parsed.access_token) {
      throw new Error('Google OAuth token refresh succeeded without access_token')
    }
    return parsed
  }

  private async fetchUserEmail(accessToken: string, signal?: AbortSignal): Promise<string | undefined> {
    const res = await fetchWithTimeout(
      this.fetchImpl,
      ANTIGRAVITY_OAUTH_USERINFO_URL,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      DEFAULT_METADATA_TIMEOUT_MS,
      signal,
    )
    if (!res.ok) return undefined
    const json = (await res.json()) as { readonly email?: unknown }
    return typeof json.email === 'string' && json.email.trim() ? json.email.trim() : undefined
  }

  async loadCodeAssist(accessToken: string, signal?: AbortSignal): Promise<LoadCodeAssistResult> {
    const payload = JSON.stringify({
      metadata: {
        ideType: 'ANTIGRAVITY',
        ideVersion: normalizeUserAgentVersion(this.options.userAgentVersion),
        ideName: 'antigravity',
      },
    })
    const urls = getMetadataBaseUrls(this.options.baseUrls)
    let lastError: Error | undefined

    for (let i = 0; i < urls.length; i++) {
      const baseUrl = urls[i]!
      try {
        const res = await fetchWithTimeout(
          this.fetchImpl,
          `${baseUrl}/v1internal:loadCodeAssist`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${accessToken}`,
              'content-type': 'application/json',
              'user-agent': this.userAgent,
            },
            body: payload,
          },
          DEFAULT_METADATA_TIMEOUT_MS,
          signal,
        )
        const text = await res.text()
        if (!res.ok) {
          lastError = new Error(`loadCodeAssist failed (HTTP ${res.status}): ${text.slice(0, 400)}`)
          if (shouldFallbackStatus(res.status) && i < urls.length - 1) continue
          throw lastError
        }
        const parsed = JSON.parse(text) as {
          readonly cloudaicompanionProject?: unknown
          readonly paidTier?: unknown
          readonly currentTier?: unknown
        }
        const projectId = extractProjectIdField(parsed.cloudaicompanionProject)
        const tierId = extractTierId(parsed.paidTier) ?? extractTierId(parsed.currentTier)
        return { projectId, tierId }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        if (signal?.aborted || i >= urls.length - 1) throw lastError
      }
    }

    throw lastError ?? new Error('loadCodeAssist failed on all Antigravity endpoints')
  }

  async onboardUser(accessToken: string, tierId: string, signal?: AbortSignal): Promise<string> {
    const payload = JSON.stringify({
      tierId: tierId.trim() || 'free-tier',
      metadata: {
        ideType: 'ANTIGRAVITY',
        platform: 'PLATFORM_UNSPECIFIED',
        pluginType: 'GEMINI',
      },
    })
    const urls = getMetadataBaseUrls(this.options.baseUrls)
    let lastError: Error | undefined

    for (let i = 0; i < urls.length; i++) {
      const baseUrl = urls[i]!
      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          const res = await fetchWithTimeout(
            this.fetchImpl,
            `${baseUrl}/v1internal:onboardUser`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${accessToken}`,
                'content-type': 'application/json',
                'user-agent': this.userAgent,
              },
              body: payload,
            },
            DEFAULT_METADATA_TIMEOUT_MS,
            signal,
          )
          const text = await res.text()
          if (!res.ok) {
            lastError = new Error(`onboardUser failed (HTTP ${res.status}): ${text.slice(0, 400)}`)
            if (shouldFallbackStatus(res.status) && i < urls.length - 1) break
            throw lastError
          }
          const parsed = JSON.parse(text) as {
            readonly done?: boolean
            readonly response?: { readonly cloudaicompanionProject?: unknown }
          }
          if (parsed.done) {
            const projectId = extractProjectIdField(parsed.response?.cloudaicompanionProject)
            if (projectId) return projectId
            throw new Error('onboardUser completed without returning cloudaicompanionProject')
          }
          await new Promise<void>((resolveDelay, rejectDelay) => {
            const timer = setTimeout(resolveDelay, 2000)
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                rejectDelay(new Error('onboardUser aborted'))
              },
              { once: true },
            )
          })
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
          if (signal?.aborted) throw lastError
          if (i < urls.length - 1) break
          throw lastError
        }
      }
    }

    throw lastError ?? new Error('onboardUser did not return a project ID')
  }
}
