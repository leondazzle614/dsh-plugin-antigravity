import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cli-account'
import type {
  CliAccountDictionaries,
  CliAccountRegistration,
  CliOperationControl,
} from '@deepseek-ai/dsh-cli-account/types'
import {
  checkAntigravityUpdate,
  ensureAntigravityBinary,
  findAntigravityBinary,
  findInPath,
  installAntigravityBinary,
  managedCurrentBinaryPath,
  probeAntigravityVersion,
  tryResolveAntigravityPlatform,
  updateAntigravityBinary,
} from './installation.js'
import type { AntigravityModelCatalog } from './llm-catalog.js'
import type { AcpSessionMappingRecord, AntigravityAuthMethod, AntigravityPluginConfig } from './types.js'

const STRIPPED_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GEMINI_HOME',
  'BROWSER',
  'ELECTRON_RUN_AS_NODE',
  'DSH_DESKTOP_NODE_EXECUTABLE',
] as const

const STRIPPED_ENV_KEYS_LOWER = new Set(STRIPPED_ENV_KEYS.map((key) => key.toLowerCase()))
const SSH_ENV_KEYS_LOWER = new Set(['ssh_connection', 'ssh_client', 'ssh_tty'])

const AUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/
const GOOGLE_OAUTH_CODE_REGEX = /(?:^|[\s"'`<(:=：])((?:4\/0|4%2[fF]0)[A-Za-z0-9._~%+/@-]{8,})(?=$|[\s"'`>)\],;。，])/
const CALLBACK_URL_REGEX = /https?:\/\/[^\s"'`<>]+/i
const BROWSER_MARKER = '[dsh-agy-auth-url] '

/**
 * Extracts a clean Google OAuth authorization code (`4/0...`) or callback URL from arbitrary
 * user-pasted text (including when copied together with Google's "Paste this code into your
 * application to complete authentication" / 「将此代码粘贴到您的程序中以完成身份验证」 prompt text,
 * quotes, backticks, newlines, or URL-encoded `4%2F0...`).
 */
export function extractDesktopOAuthCodeInput(rawInput: string): {
  readonly kind: 'url' | 'code'
  readonly value: string
  readonly code?: string
  readonly state?: string
} {
  const raw = rawInput.trim()
  const stripped = raw.replace(/^["'`<]+|["'`>]+$/g, '').trim()

  // 1. Embedded callback URL (e.g. https://antigravity.google/oauth-callback?code=4%2F0... or http://localhost:.../auth/callback?...)
  const urlMatch = CALLBACK_URL_REGEX.exec(raw)
  if (urlMatch) {
    const cleanUrl = urlMatch[0].replace(/["'`>,;。，]+$/, '')
    try {
      const parsed = new URL(cleanUrl)
      const code = parsed.searchParams.get('code')?.trim() || undefined
      const state = parsed.searchParams.get('state')?.trim() || undefined
      return { kind: 'url', value: cleanUrl, ...(code ? { code } : {}), ...(state ? { state } : {}) }
    } catch {
      return { kind: 'url', value: cleanUrl }
    }
  }

  // 2. Query string snippet (e.g. ?code=4%2F0...&state=...)
  if (stripped.includes('code=')) {
    const queryStr = stripped.startsWith('?') ? stripped.slice(1) : stripped
    const params = new URLSearchParams(queryStr)
    const code = params.get('code')?.trim()
    if (code) {
      const state = params.get('state')?.trim() || undefined
      return { kind: 'code', value: code, code, ...(state ? { state } : {}) }
    }
  }

  // 3. Bare `4/0...` (or URL-encoded `4%2F0...`) Google OAuth authorization code anywhere in pasted text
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
    return { kind: 'code', value: extracted, code: extracted }
  }

  // 4. Fallback: first non-empty token/line
  const firstLine = stripped.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? stripped
  return { kind: 'code', value: firstLine, code: firstLine }
}

export function looksLikeOAuthCodeInput(rawInput: string): boolean {
  const trimmed = rawInput.trim()
  if (!trimmed) return false
  return (
    GOOGLE_OAUTH_CODE_REGEX.test(trimmed) ||
    /https?:\/\/(?:antigravity\.google\/oauth-callback|localhost(?::\d+)?\/|127\.0\.0\.1(?::\d+)?\/)/i.test(trimmed) ||
    /(?:^|[?&])code=/.test(trimmed)
  )
}
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const CHAT_LOGIN_URL_WAIT_MS = 6_000
const AUTH_PROBE_TIMEOUT_MS = 3_500
const LOGOUT_TIMEOUT_MS = 5_000
const UPDATE_CHECK_TIMEOUT_MS = 4_000

export function resolveIsolatedGeminiDir(
  dshHome: string,
  instanceId: string,
  explicitGeminiDir?: string,
): string {
  if (explicitGeminiDir && explicitGeminiDir.trim().length > 0) {
    return resolve(explicitGeminiDir)
  }
  const digest = createHash('sha256').update(instanceId).digest('hex')
  return join(dshHome, 'providers', 'antigravity', digest)
}

export function syncUserGeminiCustomizations(
  isolatedDir: string,
  userHome: string = homedir(),
): void {
  const sourceRoot = join(userHome, '.gemini')
  if (!existsSync(sourceRoot)) return
  mkdirSync(isolatedDir, { recursive: true })

  const directEntries = ['skills', 'AGENTS.md', 'GEMINI.md'] as const
  for (const name of directEntries) {
    linkIfMissing(join(sourceRoot, name), join(isolatedDir, name))
  }

  const configSubEntries = ['skills.json', 'mcp_config.json'] as const
  const srcConfigDir = join(sourceRoot, 'config')
  if (existsSync(srcConfigDir)) {
    const destConfigDir = join(isolatedDir, 'config')
    mkdirSync(destConfigDir, { recursive: true })
    for (const file of configSubEntries) {
      linkIfMissing(join(srcConfigDir, file), join(destConfigDir, file))
    }
  }
}

function linkIfMissing(src: string, dest: string): void {
  if (!existsSync(src)) return
  try {
    lstatSync(dest)
    return
  } catch {
    // Missing destination: proceed to create link.
  }
  try {
    const srcStat = lstatSync(src)
    const linkType = srcStat.isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'
    symlinkSync(src, dest, linkType)
  } catch {
    try {
      if (lstatSync(src).isFile()) {
        copyFileSync(src, dest)
      }
    } catch {
      // Best-effort customization sync.
    }
  }
}

export interface AntigravityEnvOptions {
  readonly isolatedDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly apiKeyEnv?: string
  readonly browserHelperPath?: string
  /**
   * When true (interactive Desktop login via ACP `authenticate`), strips SSH_CONNECTION/SSH_CLIENT/SSH_TTY
   * so `antigravity acp` starts its localhost OAuth callback server and launches the browser cleanly.
   * When false (background headless ACP turns), sets SSH_CONNECTION so unauthenticated turns fail fast
   * rather than silently hanging for a browser prompt.
   */
  readonly allowBrowserAuth?: boolean
  readonly baseEnv?: NodeJS.ProcessEnv
}

function readEnvCaseInsensitive(source: NodeJS.ProcessEnv, name: string): string | undefined {
  if (source[name] !== undefined) return source[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && key.toLowerCase() === lower) return value
  }
  return undefined
}

export function buildAntigravityEnv(options: AntigravityEnvOptions): Record<string, string> {
  const source = options.baseEnv ?? process.env
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (STRIPPED_ENV_KEYS_LOWER.has(lower)) continue
    if (options.allowBrowserAuth && SSH_ENV_KEYS_LOWER.has(lower)) continue
    env[key] = value
  }

  env.GEMINI_HOME = options.isolatedDir
  if (options.authMethod === 'oauth-personal' || options.authMethod === 'oauth-business') {
    // `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is the real env var read by Antigravity CLI >=1.5
    // to store OAuth tokens inside GEMINI_HOME instead of OS Keyring; keep legacy name too.
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
    env.AGY_ACP_FORCE_FILE_STORAGE = '1'
    if (!options.allowBrowserAuth) {
      env.SSH_CONNECTION = readEnvCaseInsensitive(source, 'SSH_CONNECTION') || '127.0.0.1 1 127.0.0.1 22'
    }
  }
  if (options.authMethod === 'gemini-api-key') {
    const keyName = options.apiKeyEnv || 'GEMINI_API_KEY'
    const key =
      readEnvCaseInsensitive(source, keyName) ??
      readEnvCaseInsensitive(source, 'GEMINI_API_KEY') ??
      readEnvCaseInsensitive(source, 'GOOGLE_API_KEY')
    if (key) env.GEMINI_API_KEY = key
  }
  if (options.authMethod === 'agent-platform') {
    const creds = readEnvCaseInsensitive(source, 'GOOGLE_APPLICATION_CREDENTIALS')
    const project = readEnvCaseInsensitive(source, 'GOOGLE_CLOUD_PROJECT')
    const location = readEnvCaseInsensitive(source, 'GOOGLE_CLOUD_LOCATION')
    if (creds) env.GOOGLE_APPLICATION_CREDENTIALS = creds
    if (project) env.GOOGLE_CLOUD_PROJECT = project
    if (location) env.GOOGLE_CLOUD_LOCATION = location
  }
  if (options.browserHelperPath) {
    env.BROWSER = options.browserHelperPath
  }
  return env
}

const KNOWN_CREDENTIAL_FILES = new Set([
  'acp_token.json',
  'oauth_creds.json',
  'google_accounts.json',
  'credentials.json',
  'tokens.json',
  'acp-auth-state.json',
  'auth.json',
])

const NON_CREDENTIAL_CACHE_FILES = new Set(['needs-auth-cache.json', 'mcp_oauth_tokens.json'])

function collectCredentialFiles(
  roots: readonly string[],
  options?: { readonly includeAuthCaches?: boolean; readonly maxDepth?: number },
): string[] {
  const maxDepth = options?.maxDepth ?? 3
  const includeAuthCaches = options?.includeAuthCaches ?? false
  const matches: string[] = []
  const seen = new Set<string>()
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || !existsSync(dir)) return
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (
            entry.name === 'log' ||
            entry.name === 'builtin' ||
            entry.name.startsWith('.staging-') ||
            entry.name.startsWith('.dsh-browser-shim-')
          ) {
            continue
          }
          visit(join(dir, entry.name), depth + 1)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        if (!includeAuthCaches && NON_CREDENTIAL_CACHE_FILES.has(entry.name)) continue
        if (
          KNOWN_CREDENTIAL_FILES.has(entry.name) ||
          (includeAuthCaches && NON_CREDENTIAL_CACHE_FILES.has(entry.name)) ||
          /token|oauth|cred|google_accounts/i.test(entry.name)
        ) {
          const full = join(dir, entry.name)
          if (!seen.has(full)) {
            seen.add(full)
            matches.push(full)
          }
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  for (const root of roots) {
    visit(root, 0)
  }
  return matches
}

export function hasStoredDesktopCredentials(
  isolatedDir: string,
  appDataDir: string,
  authMethod: AntigravityAuthMethod,
  apiKeyEnv?: string,
): boolean {
  if (authMethod === 'gemini-api-key') {
    const keyName = apiKeyEnv || 'GEMINI_API_KEY'
    return Boolean(process.env[keyName] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
  }
  if (authMethod === 'agent-platform') {
    return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS)
  }
  return collectCredentialFiles([join(isolatedDir, appDataDir), isolatedDir]).length > 0
}

export function clearStoredDesktopCredentials(isolatedDir: string, appDataDir: string): void {
  for (const file of collectCredentialFiles([join(isolatedDir, appDataDir), isolatedDir], {
    includeAuthCaches: true,
  })) {
    try {
      rmSync(file, { force: true })
    } catch {
      // Best-effort cleanup.
    }
  }
}

function terminateChildSafely(child: ChildProcess): void {
  try {
    child.stdin?.end()
  } catch {
    // ignore
  }
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }, 1000)
    timer.unref?.()
  }
}

/**
 * Authoritatively checks whether `antigravity acp` has valid credentials (whether stored in
 * isolated file storage or OS Keyring) using a fast read-only `initialize` -> `session/list` RPC
 * (~200ms). Falls back to disk credential scanning if the binary is missing or times out.
 */
export async function probeAntigravityAuthStatus(options: {
  readonly binaryPath?: string
  readonly isolatedDir: string
  readonly appDataDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly apiKeyEnv?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<boolean> {
  if (options.authMethod === 'gemini-api-key' || options.authMethod === 'agent-platform') {
    return hasStoredDesktopCredentials(
      options.isolatedDir,
      options.appDataDir,
      options.authMethod,
      options.apiKeyEnv,
    )
  }

  const diskPresent = hasStoredDesktopCredentials(
    options.isolatedDir,
    options.appDataDir,
    options.authMethod,
    options.apiKeyEnv,
  )
  if (!options.binaryPath) return diskPresent

  const env = buildAntigravityEnv({
    isolatedDir: options.isolatedDir,
    authMethod: options.authMethod,
    apiKeyEnv: options.apiKeyEnv,
    allowBrowserAuth: false,
  })
  const args = [
    'acp',
    '--gemini-dir',
    options.isolatedDir,
    '--app-data-dir',
    options.appDataDir,
    '--disable-telemetry',
  ]

  return new Promise<boolean>((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise(diskPresent)
      return
    }
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      terminateChildSafely(child)
      resolvePromise(value)
    }

    const child = spawn(options.binaryPath!, args, {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })

    let stdoutBuf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        try {
          const msg = JSON.parse(trimmed) as {
            readonly id?: number
            readonly result?: unknown
            readonly error?: { readonly code?: number; readonly message?: string }
          }
          if (msg.id === 1) {
            if (msg.error) {
              finish(diskPresent)
              return
            }
            child.stdin?.write(
              JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} }) + '\n',
            )
            return
          }
          if (msg.id === 2) {
            if (msg.error) {
              const isAuthErr =
                msg.error.code === -32000 ||
                /auth|sign[\s-]?in|login|credential/i.test(msg.error.message ?? '')
              finish(isAuthErr ? false : diskPresent)
              return
            }
            finish(true)
            return
          }
        } catch {
          // ignore non-JSON output
        }
      }
    })

    const onAbort = (): void => finish(diskPresent)
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => finish(diskPresent), options.timeoutMs ?? AUTH_PROBE_TIMEOUT_MS)
    timer.unref?.()

    child.once('error', () => finish(diskPresent))
    child.once('close', () => finish(diskPresent))

    child.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-plugin-antigravity-desktop', version: '0.4.1' },
        },
      }) + '\n',
    )
  })
}

/**
 * Signs out of Google Antigravity thoroughly: invokes native ACP JSON-RPC `logout` (which clears
 * both OS Keyring and Antigravity's internal file token store) and also cleans up any local
 * credential files under `isolatedDir`.
 */
export async function runAntigravityLogout(options: {
  readonly binaryPath?: string
  readonly isolatedDir: string
  readonly appDataDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<{ readonly rpcSucceeded: boolean }> {
  let rpcSucceeded = false

  if (options.binaryPath) {
    const env = buildAntigravityEnv({
      isolatedDir: options.isolatedDir,
      authMethod: options.authMethod,
      allowBrowserAuth: false,
    })
    const args = [
      'acp',
      '--gemini-dir',
      options.isolatedDir,
      '--app-data-dir',
      options.appDataDir,
      '--disable-telemetry',
    ]

    rpcSucceeded = await new Promise<boolean>((resolvePromise) => {
      if (options.signal?.aborted) {
        resolvePromise(false)
        return
      }
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        terminateChildSafely(child)
        resolvePromise(ok)
      }

      const child = spawn(options.binaryPath!, args, {
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })

      let stdoutBuf = ''
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8')
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) continue
          try {
            const msg = JSON.parse(trimmed) as {
              readonly id?: number
              readonly result?: unknown
              readonly error?: { readonly code?: number; readonly message?: string }
            }
            if (msg.id === 1) {
              if (msg.error) {
                finish(false)
                return
              }
              child.stdin?.write(
                JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'logout', params: {} }) + '\n',
              )
              return
            }
            if (msg.id === 2) {
              finish(!msg.error)
              return
            }
          } catch {
            // ignore non-JSON
          }
        }
      })

      const onAbort = (): void => finish(false)
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => finish(false), options.timeoutMs ?? LOGOUT_TIMEOUT_MS)
      timer.unref?.()

      child.once('error', () => finish(false))
      child.once('close', () => finish(false))

      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-plugin-antigravity-desktop', version: '0.4.1' },
          },
        }) + '\n',
      )
    })
  }

  clearStoredDesktopCredentials(options.isolatedDir, options.appDataDir)
  return { rpcSucceeded }
}

/**
 * Best-effort detached launch of `url` in the system default browser with zero shell escaping
 * (`shell: false`, so `&` query parameters in Google OAuth URLs are never mangled on Windows).
 */
export function openUrlInSystemBrowser(url: string): boolean {
  try {
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows'
      const rundll = join(sysRoot, 'System32', 'rundll32.exe')
      const child = spawn(rundll, ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      return true
    }
    if (process.platform === 'darwin') {
      const child = spawn('/usr/bin/open', [url], {
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
      return true
    }
    const xdg = findInPath(['xdg-open'])
    if (!xdg) return false
    const child = spawn(xdg, [url], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

export function ensureBrowserHelperScript(
  isolatedDir: string,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly nodeExecutable?: string
  },
): string {
  mkdirSync(isolatedDir, { recursive: true })
  const platform = options?.platform ?? process.platform

  if (platform === 'win32') {
    const mjsPath = join(isolatedDir, '.dsh-browser-helper.mjs')
    const cmdPath = join(isolatedDir, '.dsh-browser-helper.cmd')
    const jsScript = `const url = process.argv[2] ?? '';\nif (url) process.stderr.write(${JSON.stringify(BROWSER_MARKER)} + url + '\\n');\n`
    writeFileSync(mjsPath, jsScript, 'utf8')

    const escapeCmdPercent = (value: string): string => value.replace(/%/g, '%%')
    const execPath = escapeCmdPercent(options?.nodeExecutable ?? process.execPath)
    const scriptRef = escapeCmdPercent(mjsPath)
    const cmdScript = `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${execPath}" "${scriptRef}" %1\r\n`
    writeFileSync(cmdPath, cmdScript, 'utf8')
    return cmdPath
  }

  const helperPath = join(isolatedDir, '.dsh-browser-helper.sh')
  const script = `#!/bin/sh\nif [ -n "$1" ]; then\n  printf '%s%s\\n' '${BROWSER_MARKER}' "$1" >&2\nfi\n`
  writeFileSync(helperPath, script, { mode: 0o755 })
  return helperPath
}

function createDesktopOpenerShim(
  isolatedDir: string,
  envPath: string,
  openBrowser: boolean,
): { readonly shimDir?: string; readonly urlFilePath?: string; readonly cleanup: () => void } {
  if (process.platform === 'win32') {
    return { cleanup: () => {} }
  }
  mkdirSync(isolatedDir, { recursive: true })
  const shimDir = join(isolatedDir, `.dsh-browser-shim-${process.pid}-${Date.now()}`)
  mkdirSync(shimDir, { recursive: true })

  const openerName = process.platform === 'darwin' ? 'open' : 'xdg-open'
  const realOpener =
    process.platform === 'darwin'
      ? '/usr/bin/open'
      : findInPath(['xdg-open'], envPath) ?? ''

  const urlFilePath = join(shimDir, 'auth-url.txt')
  const shimPath = join(shimDir, openerName)
  const escapedReal = realOpener.replace(/'/g, "'\\''")
  const escapedPath = envPath.replace(/'/g, "'\\''")
  const escapedUrlFile = urlFilePath.replace(/'/g, "'\\''")
  const escapedUrlTmp = `${urlFilePath}.tmp`.replace(/'/g, "'\\''")
  const script = [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    https://*|http://*)',
    `      printf '%s\\n' "$arg" > '${escapedUrlTmp}' && mv -f '${escapedUrlTmp}' '${escapedUrlFile}'`,
    `      printf '%s%s\\n' '${BROWSER_MARKER}' "$arg" >&2`,
    '      break',
    '      ;;',
    '  esac',
    'done',
    ...(openBrowser && realOpener
      ? [`if [ -x '${escapedReal}' ]; then PATH='${escapedPath}' '${escapedReal}' "$@" </dev/null >/dev/null 2>&1 & fi`]
      : []),
    'exit 0',
    '',
  ].join('\n')
  writeFileSync(shimPath, script, { mode: 0o755 })

  return {
    shimDir,
    urlFilePath,
    cleanup: () => {
      try {
        rmSync(shimDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup.
      }
    },
  }
}

export interface AntigravityLoginResult {
  readonly exitCode: number | null
  readonly authUrl?: string
  readonly errorMessage?: string
}

/**
 * Signs in to Google Antigravity on Desktop via ACP JSON-RPC (`initialize` -> `authenticate`).
 *
 * Unlike `antigravity acp --login` (which uses a copy-paste callback URL and waits for stdin),
 * ACP `authenticate` starts a localhost OAuth callback server, opens the system browser (and emits
 * the URL to `onAuthUrl` for the DSH Plugins page button), persists credentials into `isolatedDir`
 * (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), and resolves immediately when Google redirects back.
 */
export async function runAntigravityLogin(options: {
  readonly binaryPath: string
  readonly isolatedDir: string
  readonly appDataDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly openBrowser?: boolean
  readonly onAuthUrl?: (url: string) => void
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}): Promise<AntigravityLoginResult> {
  mkdirSync(options.isolatedDir, { recursive: true })
  const openBrowser = options.openBrowser ?? true
  const baseEnv = process.env
  const origPath = baseEnv.PATH ?? ''
  const shim = createDesktopOpenerShim(options.isolatedDir, origPath, openBrowser)

  const env = buildAntigravityEnv({
    isolatedDir: options.isolatedDir,
    authMethod: options.authMethod,
    allowBrowserAuth: true,
    baseEnv,
  })
  if (shim.shimDir) {
    env.PATH = origPath ? `${shim.shimDir}:${origPath}` : shim.shimDir
  }
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    env.DISPLAY = ':0'
  }

  const args = [
    'acp',
    '--gemini-dir',
    options.isolatedDir,
    '--app-data-dir',
    options.appDataDir,
    '--disable-telemetry',
  ]

  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS

  return new Promise<AntigravityLoginResult>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      shim.cleanup()
      resolvePromise({ exitCode: null, errorMessage: 'Login cancelled' })
      return
    }

    const child = spawn(options.binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let settled = false
    let authSent = false
    let observedUrl: string | undefined
    let lastErrorMessage: string | undefined
    let urlPollTimer: ReturnType<typeof setInterval> | undefined

    const cleanupAll = (): void => {
      clearTimeout(timeoutTimer)
      if (urlPollTimer) clearInterval(urlPollTimer)
      options.signal?.removeEventListener('abort', onAbort)
      shim.cleanup()
    }

    const finish = (result: AntigravityLoginResult): void => {
      if (settled) return
      settled = true
      terminateChildSafely(child)
      cleanupAll()
      resolvePromise(result)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      terminateChildSafely(child)
      cleanupAll()
      rejectPromise(error)
    }

    const reportUrl = (rawUrl: string): void => {
      const clean = rawUrl.trim()
      if (!clean.startsWith('https://')) return
      if (observedUrl === clean) return
      observedUrl = clean
      if (urlPollTimer) {
        clearInterval(urlPollTimer)
        urlPollTimer = undefined
      }
      options.onAuthUrl?.(clean)
    }

    // `antigravity acp` often discards the opener subprocess's stdout/stderr,
    // so poll the atomic file written by our opener shim in addition to scanning stdio.
    if (shim.urlFilePath) {
      const capturedFile = shim.urlFilePath
      urlPollTimer = setInterval(() => {
        if (settled || observedUrl) return
        try {
          if (existsSync(capturedFile)) {
            const text = readFileSync(capturedFile, 'utf8').trim()
            if (text) reportUrl(text)
          }
        } catch {
          // Ignore transient read errors while file is being replaced.
        }
      }, 100)
      urlPollTimer.unref?.()
    }

    const scanTextLine = (line: string): void => {
      const markerIdx = line.indexOf(BROWSER_MARKER)
      if (markerIdx !== -1) {
        reportUrl(line.slice(markerIdx + BROWSER_MARKER.length))
        return
      }
      const match = AUTH_URL_REGEX.exec(line)
      if (match) reportUrl(match[0])
    }

    const handleStdoutLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (trimmed.startsWith('{')) {
        try {
          const msg = JSON.parse(trimmed) as {
            readonly id?: number
            readonly result?: unknown
            readonly error?: { readonly code?: number; readonly message?: string }
          }
          if (msg.id === 1) {
            if (msg.error) {
              finish({
                exitCode: 1,
                authUrl: observedUrl,
                errorMessage: msg.error.message || 'Antigravity ACP initialize failed',
              })
              return
            }
            if (!authSent) {
              authSent = true
              child.stdin?.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'authenticate',
                  params: { methodId: options.authMethod },
                }) + '\n',
              )
            }
            return
          }
          if (msg.id === 2) {
            if (msg.error) {
              finish({
                exitCode: 1,
                authUrl: observedUrl,
                errorMessage: msg.error.message || 'Antigravity ACP authenticate failed',
              })
              return
            }
            finish({ exitCode: 0, authUrl: observedUrl })
            return
          }
        } catch {
          // Not JSON; fall through to URL scan.
        }
      }
      scanTextLine(trimmed)
    }

    let stdoutBuf = ''
    let stderrBuf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) handleStdoutLine(line)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8')
      const lines = stderrBuf.split(/\r?\n/)
      stderrBuf = lines.pop() ?? ''
      for (const line of lines) {
        scanTextLine(line)
        if (line.trim() && !line.includes(BROWSER_MARKER)) {
          lastErrorMessage = line.trim()
        }
      }
    })

    const onAbort = (): void => {
      finish({ exitCode: null, authUrl: observedUrl, errorMessage: 'Login cancelled' })
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      finish({
        exitCode: 1,
        authUrl: observedUrl,
        errorMessage: 'Antigravity Google sign-in timed out. Click Sign in to try again.',
      })
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.once('error', (error) => {
      fail(error)
    })
    child.once('close', (code) => {
      if (stdoutBuf) handleStdoutLine(stdoutBuf)
      if (stderrBuf) scanTextLine(stderrBuf)
      finish({
        exitCode: code,
        authUrl: observedUrl,
        ...(code !== 0 && lastErrorMessage ? { errorMessage: lastErrorMessage } : {}),
      })
    })

    child.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-plugin-antigravity-desktop', version: '0.4.1' },
        },
      }) + '\n',
    )
  })
}

interface PendingManualLogin {
  readonly kind: 'manual'
  readonly authUrl: string
  readonly child: ChildProcess
  readonly done: Promise<{ readonly ok: boolean; readonly message: string }>
  readonly cancel: () => void
}

interface PendingAcpLogin {
  readonly kind: 'acp'
  readonly authUrl?: string
  readonly redirectUri?: string
  readonly stateParam?: string
  readonly done: Promise<AntigravityLoginResult>
  readonly cancel: () => void
}

type PendingDesktopLogin = PendingManualLogin | PendingAcpLogin

export interface StartedDesktopLogin {
  readonly status: 'completed' | 'pending' | 'error'
  readonly mode: 'acp' | 'manual'
  readonly authUrl?: string
  readonly redirectUri?: string
  readonly browserOpened?: boolean
  readonly message: string
}

/**
 * Manages interactive Desktop chat login sessions so `/antigravity-login` and `/antigravity login`
 * NEVER hang silently on `running`: they return the full clickable Google OAuth URL in <1s while
 * keeping the OAuth callback or `--login` stdin session alive in the background.
 */
export class DesktopLoginSessionManager {
  private pending: PendingDesktopLogin | undefined

  hasPending(): boolean {
    return this.pending !== undefined
  }

  getPendingSummary(): string | undefined {
    if (!this.pending) return undefined
    if (this.pending.kind === 'manual') return 'awaiting authorization code (`antigravity acp --login`)'
    return this.pending.redirectUri
      ? `awaiting browser callback (${this.pending.redirectUri})`
      : 'awaiting browser OAuth callback'
  }

  cancelPending(): void {
    const current = this.pending
    this.pending = undefined
    current?.cancel()
  }

  async start(options: {
    readonly binaryPath: string
    readonly isolatedDir: string
    readonly appDataDir: string
    readonly authMethod: AntigravityAuthMethod
    readonly mode: 'acp' | 'manual'
    readonly openBrowser?: boolean
    readonly onCompleted?: () => Promise<void> | void
  }): Promise<StartedDesktopLogin> {
    this.cancelPending()
    if (options.mode === 'manual') {
      return this.startManual(options)
    }
    return this.startAcp(options)
  }

  private async startManual(options: {
    readonly binaryPath: string
    readonly isolatedDir: string
    readonly appDataDir: string
    readonly authMethod: AntigravityAuthMethod
    readonly openBrowser?: boolean
    readonly onCompleted?: () => Promise<void> | void
  }): Promise<StartedDesktopLogin> {
    mkdirSync(options.isolatedDir, { recursive: true })
    const env = buildAntigravityEnv({
      isolatedDir: options.isolatedDir,
      authMethod: options.authMethod,
      allowBrowserAuth: true,
    })
    const args = [
      'acp',
      '--login',
      '--gemini-dir',
      options.isolatedDir,
      '--app-data-dir',
      options.appDataDir,
    ]

    const child = spawn(options.binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let observedUrl: string | undefined
    let stdoutLog = ''
    let stderrLog = ''
    let resolveUrl!: (url: string | undefined) => void
    const urlPromise = new Promise<string | undefined>((r) => {
      resolveUrl = r
    })
    let urlResolved = false
    const notifyUrl = (url: string | undefined): void => {
      if (urlResolved) return
      urlResolved = true
      resolveUrl(url)
    }

    const scan = (chunk: Buffer, isStderr: boolean): void => {
      const text = chunk.toString('utf8')
      if (isStderr) stderrLog += text
      else stdoutLog += text
      const match = AUTH_URL_REGEX.exec(text)
      if (match && !observedUrl) {
        observedUrl = match[0]
        notifyUrl(observedUrl)
      }
    }
    child.stdout?.on('data', (c: Buffer) => scan(c, false))
    child.stderr?.on('data', (c: Buffer) => scan(c, true))

    const timeoutTimer = setTimeout(() => {
      if (this.pending === session) this.pending = undefined
      terminateChildSafely(child)
    }, DEFAULT_LOGIN_TIMEOUT_MS)
    timeoutTimer.unref?.()

    const done = new Promise<{ readonly ok: boolean; readonly message: string }>((resolveDone) => {
      child.once('error', (err) => {
        clearTimeout(timeoutTimer)
        if (this.pending === session) this.pending = undefined
        notifyUrl(undefined)
        resolveDone({ ok: false, message: err.message })
      })
      child.once('close', (code) => {
        clearTimeout(timeoutTimer)
        if (this.pending === session) this.pending = undefined
        notifyUrl(observedUrl)
        const combined = (stderrLog || stdoutLog).trim()
        if (code === 0) {
          void Promise.resolve(options.onCompleted?.()).catch(() => {})
          resolveDone({ ok: true, message: combined || 'Signed in to Google Antigravity.' })
        } else {
          resolveDone({
            ok: false,
            message: combined || `antigravity acp --login exited with code ${String(code)}`,
          })
        }
      })
    })

    const session: PendingManualLogin = {
      kind: 'manual',
      get authUrl() {
        return observedUrl ?? ''
      },
      child,
      done,
      cancel: () => {
        clearTimeout(timeoutTimer)
        terminateChildSafely(child)
      },
    }
    this.pending = session

    const urlWaitTimer = setTimeout(() => notifyUrl(undefined), CHAT_LOGIN_URL_WAIT_MS)
    urlWaitTimer.unref?.()
    const captured = await urlPromise
    clearTimeout(urlWaitTimer)

    if (!captured) {
      const settled = await Promise.race([
        done,
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 100)),
      ])
      if (settled?.ok) {
        return {
          status: 'completed',
          mode: 'manual',
          message: 'Signed in to Google Antigravity.',
        }
      }
      this.cancelPending()
      return {
        status: 'error',
        mode: 'manual',
        message:
          settled?.message ||
          'Antigravity CLI did not print a Google sign-in URL within 6 seconds. Check your Antigravity CLI installation.',
      }
    }

    const browserOpened = (options.openBrowser ?? true) ? openUrlInSystemBrowser(captured) : false
    return {
      status: 'pending',
      mode: 'manual',
      authUrl: captured,
      browserOpened,
      message: 'Google OAuth authorization URL ready.',
    }
  }

  private async startAcp(options: {
    readonly binaryPath: string
    readonly isolatedDir: string
    readonly appDataDir: string
    readonly authMethod: AntigravityAuthMethod
    readonly openBrowser?: boolean
    readonly onCompleted?: () => Promise<void> | void
  }): Promise<StartedDesktopLogin> {
    const controller = new AbortController()
    let observedUrl: string | undefined
    let redirectUri: string | undefined
    let stateParam: string | undefined

    let resolveReady!: (kind: 'url' | 'done' | 'timeout') => void
    const readyPromise = new Promise<'url' | 'done' | 'timeout'>((r) => {
      resolveReady = r
    })
    let readySettled = false
    const notifyReady = (kind: 'url' | 'done' | 'timeout'): void => {
      if (readySettled) return
      readySettled = true
      resolveReady(kind)
    }

    const done = runAntigravityLogin({
      binaryPath: options.binaryPath,
      isolatedDir: options.isolatedDir,
      appDataDir: options.appDataDir,
      authMethod: options.authMethod,
      openBrowser: options.openBrowser ?? true,
      signal: controller.signal,
      onAuthUrl: (url) => {
        observedUrl = url
        try {
          const parsed = new URL(url)
          redirectUri = parsed.searchParams.get('redirect_uri') ?? undefined
          stateParam = parsed.searchParams.get('state') ?? undefined
        } catch {
          // ignore
        }
        notifyReady('url')
      },
    }).then((result) => {
      if (this.pending === session) this.pending = undefined
      if (result.exitCode === 0) {
        void Promise.resolve(options.onCompleted?.()).catch(() => {})
      }
      notifyReady('done')
      return result
    })

    const session: PendingAcpLogin = {
      kind: 'acp',
      get authUrl() {
        return observedUrl
      },
      get redirectUri() {
        return redirectUri
      },
      get stateParam() {
        return stateParam
      },
      done,
      cancel: () => {
        controller.abort()
      },
    }
    this.pending = session

    const waitMs = process.platform === 'win32' ? 2_500 : CHAT_LOGIN_URL_WAIT_MS
    const waitTimer = setTimeout(() => notifyReady('timeout'), waitMs)
    waitTimer.unref?.()
    const ready = await readyPromise
    clearTimeout(waitTimer)

    if (ready === 'done') {
      const result = await done
      if (result.exitCode === 0) {
        return {
          status: 'completed',
          mode: 'acp',
          authUrl: result.authUrl,
          message: 'Signed in to Google Antigravity.',
        }
      }
      return {
        status: 'error',
        mode: 'acp',
        authUrl: result.authUrl,
        message:
          result.errorMessage ||
          `Antigravity login exited with code ${String(result.exitCode)}.`,
      }
    }

    return {
      status: 'pending',
      mode: 'acp',
      authUrl: observedUrl,
      redirectUri,
      browserOpened: options.openBrowser ?? true,
      message: observedUrl
        ? 'Google OAuth authorization URL ready.'
        : 'Browser sign-in launched; waiting for localhost callback.',
    }
  }

  /**
   * Completes a pending chat login when the user pastes an authorization code or redirected callback
   * URL into `/antigravity-login <code-or-url>` or `/antigravity login <code-or-url>`.
   */
  async completeWithInput(rawInput: string): Promise<{ readonly ok: boolean; readonly message: string }> {
    const trimmed = rawInput.trim()
    if (!trimmed) {
      return { ok: false, message: 'Empty authorization code / callback URL.' }
    }
    const current = this.pending
    if (!current) {
      return {
        ok: false,
        message:
          'No pending Antigravity login session. Run `/antigravity-login` first to generate a Google sign-in link.',
      }
    }

    const extracted = extractDesktopOAuthCodeInput(trimmed)

    if (current.kind === 'manual') {
      // `antigravity acp --login` accepts either a clean `4/0...` authorization code OR the full
      // callback URL on a single stdin line. Passing the extracted clean value ensures pasted
      // Chinese/English instruction text ("将此代码粘贴到您的程序中以完成身份验证") never breaks it.
      const stdinPayload = extracted.value
      try {
        current.child.stdin?.write(`${stdinPayload}\n`)
        current.child.stdin?.end()
      } catch (err) {
        return {
          ok: false,
          message: `Failed to send authorization code to Antigravity CLI: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
      const settled = await Promise.race([
        current.done,
        new Promise<{ readonly ok: false; readonly message: string }>((r) =>
          setTimeout(
            () => r({ ok: false, message: 'Timed out waiting for Antigravity CLI to exchange authorization code.' }),
            20_000,
          ),
        ),
      ])
      if (!settled.ok) {
        this.cancelPending()
      }
      return settled
    }

    // ACP localhost flow: forward pasted callback URL or extracted `4/0...` code directly to local callback server!
    let targetUrl: string | undefined
    if (
      extracted.kind === 'url' &&
      /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(extracted.value)
    ) {
      targetUrl = extracted.value
    } else if (current.redirectUri) {
      const url = new URL(current.redirectUri)
      const codeToSend = extracted.code ?? extracted.value
      url.searchParams.set('code', codeToSend)
      if (extracted.state ?? current.stateParam) {
        url.searchParams.set('state', (extracted.state ?? current.stateParam)!)
      }
      targetUrl = url.toString()
    }

    if (!targetUrl) {
      return {
        ok: false,
        message:
          'Could not determine localhost callback URL for the active browser login. Paste the full `http://localhost:<port>/auth/callback?code=...&state=...` URL, or run `/antigravity-login --manual`.',
      }
    }

    try {
      await fetch(targetUrl, { redirect: 'manual' })
    } catch (err) {
      return {
        ok: false,
        message: `Failed to deliver callback to local Antigravity listener (${targetUrl}): ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    const result = await Promise.race([
      current.done,
      new Promise<AntigravityLoginResult>((r) =>
        setTimeout(() => r({ exitCode: 1, errorMessage: 'Timed out waiting for OAuth token exchange.' }), 20_000),
      ),
    ])
    if (result.exitCode === 0) {
      return { ok: true, message: 'Signed in to Google Antigravity.' }
    }
    return {
      ok: false,
      message: result.errorMessage || `Antigravity login exited with code ${String(result.exitCode)}`,
    }
  }
}

export class AcpSessionStore {
  private readonly filePath: string

  constructor(isolatedDir: string) {
    this.filePath = join(isolatedDir, 'dsh-acp-sessions.json')
  }

  get(dshSessionId: string): AcpSessionMappingRecord | undefined {
    const map = this.readDiskMap()
    return map[dshSessionId]
  }

  set(dshSessionId: string, record: AcpSessionMappingRecord): void {
    const map = this.readDiskMap()
    map[dshSessionId] = record
    this.writeDiskMap(map)
  }

  delete(dshSessionId: string): void {
    const map = this.readDiskMap()
    if (!(dshSessionId in map)) return
    delete map[dshSessionId]
    this.writeDiskMap(map)
  }

  private readDiskMap(): Record<string, AcpSessionMappingRecord> {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...(parsed as Record<string, AcpSessionMappingRecord>) }
        }
      }
    } catch {
      // Corrupt or mid-write file starts fresh.
    }
    return {}
  }

  private writeDiskMap(map: Record<string, AcpSessionMappingRecord>): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const payload = JSON.stringify(map, null, 2) + '\n'
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        renameSync(tmpPath, this.filePath)
      } catch {
        writeFileSync(this.filePath, payload, { encoding: 'utf8', mode: 0o600 })
      }
    } finally {
      rmSync(tmpPath, { force: true })
    }
  }
}

export type DesktopAccountState =
  | { readonly state: 'unchecked' }
  | { readonly state: 'not-installed'; readonly latestVersion?: string }
  | {
      readonly state: 'signed-out'
      readonly installedVersion?: string
      readonly latestVersion?: string
      readonly updateAvailable?: boolean
    }
  | {
      readonly state: 'connected'
      readonly installedVersion?: string
      readonly latestVersion?: string
      readonly updateAvailable?: boolean
    }

export type DesktopOperation = 'check' | 'sign-in' | 'update-cli' | 'sign-out'
export type DesktopPhase = 'downloading' | 'updating' | 'authorizing' | 'signing-out' | 'checking'
export type DesktopCommand = 'install' | 'update' | 'login' | 'logout'
export type DesktopTextKey =
  | 'title'
  | 'hint'
  | 'connect'
  | 'check'
  | 'signIn'
  | 'signOut'
  | 'updateCli'
  | 'updateCliNew'
  | 'installCli'
  | 'openAuth'
  | 'cancel'
  | 'checked'
  | 'signedIn'
  | 'signedOut'
  | 'updatedCli'
  | 'in'
  | 'out'
  | 'missing'
  | 'unchecked'
  | 'stepDownloading'
  | 'stepUpdating'
  | 'stepAuthorizing'
  | 'stepSigningOut'
  | 'detailAuthorizing'
  | 'versionCurrent'
  | 'versionUpToDate'
  | 'versionUpdateAvailable'
  | 'versionLatestOnly'
  | 'failed'
  | 'badgeConnected'
  | 'badgeConnecting'
  | 'badgeDisconnected'

const DESKTOP_DICTIONARIES: CliAccountDictionaries<DesktopTextKey> = {
  en: {
    title: 'Google Antigravity (Desktop ACP)',
    hint: 'Native Antigravity CLI (`antigravity acp`) with isolated GEMINI_HOME, Plugins-page browser sign-in, and built-in CLI version updater. Chat shortcuts: /antigravity-status, /antigravity-login, /antigravity-logout, /antigravity-update.',
    connect: 'Sign in with Google',
    check: 'Refresh status',
    signIn: 'Sign in',
    signOut: 'Sign out',
    updateCli: 'Update Antigravity CLI',
    updateCliNew: 'Update CLI to v{latest}',
    installCli: 'Download Antigravity CLI',
    openAuth: 'Open sign-in page',
    cancel: 'Cancel',
    checked: 'Antigravity status refreshed',
    signedIn: 'Signed in to Google Antigravity',
    signedOut: 'Signed out of Google Antigravity',
    updatedCli: 'Antigravity CLI updated to latest version',
    in: 'Connected',
    out: 'Not signed in',
    missing: 'Antigravity CLI not installed yet (auto-downloads on sign-in or download)',
    unchecked: 'Checking…',
    stepDownloading: 'Downloading Antigravity CLI…',
    stepUpdating: 'Updating Antigravity CLI…',
    stepAuthorizing: 'Waiting for Google authorization in browser…',
    stepSigningOut: 'Signing out…',
    detailAuthorizing: 'Complete Google sign-in in your browser; this page will update automatically as soon as you approve.',
    versionCurrent: 'Antigravity CLI v{installed}',
    versionUpToDate: 'Antigravity CLI v{installed} (up to date)',
    versionUpdateAvailable: 'Antigravity CLI v{installed} → v{latest} available',
    versionLatestOnly: 'Latest official Antigravity CLI: v{latest}',
    failed: 'Antigravity operation failed. Check network/proxy settings or run `/antigravity-login` in chat.',
    badgeConnected: 'Connected',
    badgeConnecting: 'Working',
    badgeDisconnected: 'Not signed in',
  },
  zh: {
    title: 'Google Antigravity（Desktop 桌面版）',
    hint: '通过官方原生 Antigravity CLI（antigravity acp）与隔离 GEMINI_HOME 运行，支持在插件管理页直接登录与更新 CLI。对话快捷指令：/antigravity-status、/antigravity-login、/antigravity-logout、/antigravity-update。',
    connect: '登录 Google 账号',
    check: '刷新状态',
    signIn: '登录',
    signOut: '退出登录',
    updateCli: '更新 Antigravity CLI',
    updateCliNew: '更新 CLI 到 v{latest}',
    installCli: '下载 Antigravity CLI',
    openAuth: '打开登录页面',
    cancel: '取消',
    checked: '已刷新 Antigravity 状态',
    signedIn: '已登录 Google Antigravity',
    signedOut: '已退出 Antigravity 登录',
    updatedCli: 'Antigravity CLI 已更新至最新版本',
    in: '已连接',
    out: '未登录',
    missing: '尚未安装 Antigravity CLI（点击登录或下载按钮将自动获取官方最新版）',
    unchecked: '检查中…',
    stepDownloading: '正在下载 Antigravity CLI…',
    stepUpdating: '正在更新 Antigravity CLI…',
    stepAuthorizing: '等待浏览器完成 Google 授权…',
    stepSigningOut: '正在退出登录…',
    detailAuthorizing: '请在弹出的浏览器中完成 Google 授权（或点击「打开登录页面」），授权后会自动回传并切换为已连接。',
    versionCurrent: '当前 Antigravity CLI：v{installed}',
    versionUpToDate: '当前 Antigravity CLI：v{installed}（已是最新）',
    versionUpdateAvailable: '当前 CLI：v{installed} → 可更新至 v{latest}',
    versionLatestOnly: '官方最新 Antigravity CLI：v{latest}',
    failed: 'Antigravity 操作失败，请检查网络/代理设置，或在对话中运行 `/antigravity-login`。',
    badgeConnected: '已连接',
    badgeConnecting: '处理中',
    badgeDisconnected: '未登录',
  },
}

function buildVersionNotes(
  account: DesktopAccountState,
  text: (
    key: DesktopTextKey,
    params?: Readonly<Record<string, string>>,
  ) => ReturnType<
    Parameters<
      CliAccountRegistration<
        DesktopAccountState,
        DesktopOperation,
        DesktopPhase,
        DesktopCommand,
        DesktopTextKey
      >['present']
    >[1]
  >,
): Array<{ readonly text: ReturnType<typeof text> }> {
  if (account.state === 'unchecked') return []
  if (account.state === 'not-installed') {
    return account.latestVersion
      ? [{ text: text('versionLatestOnly', { latest: account.latestVersion }) }]
      : []
  }
  if (account.installedVersion && account.latestVersion) {
    return [
      {
        text: account.updateAvailable
          ? text('versionUpdateAvailable', {
              installed: account.installedVersion,
              latest: account.latestVersion,
            })
          : text('versionUpToDate', { installed: account.installedVersion }),
      },
    ]
  }
  if (account.installedVersion) {
    return [{ text: text('versionCurrent', { installed: account.installedVersion }) }]
  }
  return []
}

async function probeDesktopAccountState(
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  signal?: AbortSignal,
): Promise<DesktopAccountState> {
  const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
  let installedVersion: string | undefined
  let latestVersion: string | undefined
  let updateAvailable = false

  const [updateResult, authed] = await Promise.all([
    (async () => {
      const checkController = new AbortController()
      const timer = setTimeout(() => checkController.abort(), UPDATE_CHECK_TIMEOUT_MS)
      timer.unref?.()
      const onParentAbort = (): void => checkController.abort()
      signal?.addEventListener('abort', onParentAbort, { once: true })
      try {
        return await checkAntigravityUpdate({
          dshHome,
          explicitPath: config.binaryPath,
          signal: checkController.signal,
        })
      } catch {
        return {
          installedVersion: bin ? await probeAntigravityVersion(bin, signal) : undefined,
          latestVersion: undefined,
          updateAvailable: false,
        }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onParentAbort)
      }
    })(),
    bin
      ? probeAntigravityAuthStatus({
          binaryPath: bin,
          isolatedDir,
          appDataDir: config.appDataDir,
          authMethod: config.authMethod,
          apiKeyEnv: config.apiKeyEnv,
          signal,
        })
      : Promise.resolve(false),
  ])

  installedVersion = updateResult.installedVersion
  latestVersion = updateResult.latestVersion
  updateAvailable = updateResult.updateAvailable

  if (!bin) {
    return {
      state: 'not-installed',
      ...(latestVersion ? { latestVersion } : {}),
    }
  }
  return {
    state: authed ? 'connected' : 'signed-out',
    ...(installedVersion ? { installedVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    updateAvailable,
  }
}

const accountRefreshCallbacks = new Map<string, Set<() => void>>()
const sharedLoginManagers = new Map<string, DesktopLoginSessionManager>()

function getDesktopLoginManager(isolatedDir: string): DesktopLoginSessionManager {
  let mgr = sharedLoginManagers.get(isolatedDir)
  if (!mgr) {
    mgr = new DesktopLoginSessionManager()
    sharedLoginManagers.set(isolatedDir, mgr)
  }
  return mgr
}

function triggerDesktopAccountRefresh(isolatedDir: string): void {
  const set = accountRefreshCallbacks.get(isolatedDir)
  if (!set) return
  for (const fn of set) {
    try {
      fn()
    } catch {
      // ignore
    }
  }
}

export function registerDesktopCliAccount(
  ctx: Context,
  packageName: string,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  onStateInvalidated?: () => Promise<void> | void,
): void {
  ctx.inject(['cliAccounts'], (accountCtx) => {
    const loginManager = getDesktopLoginManager(isolatedDir)

    const resolvedBin = (): string => {
      const found = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
      if (found !== undefined) return found
      const spec = tryResolveAntigravityPlatform()
      return spec !== undefined
        ? managedCurrentBinaryPath(dshHome, spec)
        : join(dshHome, 'tools', 'antigravity-acp', `${process.platform}-${process.arch}`, 'antigravity')
    }

    const checkState = async (
      control: CliOperationControl<DesktopAccountState, DesktopPhase, DesktopCommand>,
      signal?: AbortSignal,
    ): Promise<void> => {
      const next = await probeDesktopAccountState(dshHome, config, isolatedDir, signal)
      control.publish(next)
    }

    const registration: CliAccountRegistration<
      DesktopAccountState,
      DesktopOperation,
      DesktopPhase,
      DesktopCommand,
      DesktopTextKey
    > = {
      name: 'antigravity',
      packageName,
      cli: {
        product: 'Antigravity',
        program: process.platform === 'win32' ? 'agy' : 'antigravity',
        executable: resolvedBin(),
      },
      prepare: {
        phase: 'checking',
        unprepared: { state: 'not-installed' },
        ready: () => findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined,
        run: async () => {},
      },
      account: { state: 'unchecked' },
      check: 'check',
      cancellable: ['downloading', 'updating', 'authorizing'],
      authorizationHosts: ['accounts.google.com'],
      perform: async (kind, control, signal) => {
        if (kind === 'check') {
          await checkState(control, signal)
          return
        }
        if (kind === 'sign-out') {
          control.stage('signing-out')
          loginManager.cancelPending()
          await onStateInvalidated?.()
          const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
          await runAntigravityLogout({
            binaryPath: bin,
            isolatedDir,
            appDataDir: config.appDataDir,
            authMethod: config.authMethod,
            signal,
          })
          await checkState(control, signal)
          return
        }
        if (kind === 'update-cli') {
          control.stage('updating')
          await updateAntigravityBinary(dshHome, {
            explicitPath: config.binaryPath,
            signal,
          })
          await onStateInvalidated?.()
          control.stage('checking')
          await checkState(control, signal)
          return
        }

        loginManager.cancelPending()
        let bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
        if (!bin) {
          control.stage('downloading')
          if (config.autoDownload) {
            bin = await installAntigravityBinary(dshHome, signal)
          } else {
            bin = await ensureAntigravityBinary({
              dshHome,
              explicitPath: config.binaryPath,
              autoDownload: false,
              signal,
            })
          }
        }
        control.stage('authorizing')
        if (config.linkUserSkills) syncUserGeminiCustomizations(isolatedDir)
        // On macOS/Linux, DSH Desktop's BrowserAccounts.track() auto-opens `control.offer(url)`
        // in the browser once, so keep `openBrowser: false` to avoid duplicate tabs;
        // on Windows, let `agy.exe` launch the browser directly via native rundll32.
        const result = await runAntigravityLogin({
          binaryPath: bin,
          isolatedDir,
          appDataDir: config.appDataDir,
          authMethod: config.authMethod,
          openBrowser: process.platform === 'win32',
          onAuthUrl: (url) => {
            control.offer(url)
          },
          signal,
        })
        if (result.exitCode !== 0) {
          throw new Error(
            result.errorMessage || `antigravity login exited with code ${String(result.exitCode)}`,
          )
        }
        await onStateInvalidated?.()
        control.stage('checking')
        await checkState(control, signal)
      },
      dictionaries: DESKTOP_DICTIONARIES,
      operations: (text) => [
        { kind: 'check' },
        { kind: 'sign-in', notice: text('signedIn') },
        { kind: 'update-cli', notice: text('updatedCli') },
        { kind: 'sign-out', notice: text('signedOut') },
      ],
      copy: (text) => ({
        title: text('title'),
        hint: text('hint'),
        activation: {
          title: text('title'),
          body: text('hint'),
          connect: text('connect'),
        },
      }),
      present: (view, text) => {
        if (view.operation !== undefined) {
          const op = view.operation
          if (op.kind === 'check') {
            return {
              phase: 'checking',
              status: text('unchecked'),
              buttons: [],
              notes: [],
            }
          }
          const buttons: Array<{
            readonly label: ReturnType<typeof text>
            readonly command: { readonly kind: 'open' } | { readonly kind: 'cancel' }
            readonly variant?: 'primary' | 'ghost'
          }> = []
          if (op.authorizationUrl !== undefined) {
            buttons.push({ label: text('openAuth'), command: { kind: 'open' }, variant: 'primary' })
          }
          if (op.cancellable) {
            buttons.push({ label: text('cancel'), command: { kind: 'cancel' }, variant: 'ghost' })
          }
          const status =
            op.phase === 'downloading'
              ? text('stepDownloading')
              : op.phase === 'updating'
                ? text('stepUpdating')
                : op.phase === 'signing-out'
                  ? text('stepSigningOut')
                  : op.phase === 'authorizing'
                    ? text('stepAuthorizing')
                    : text('unchecked')
          return {
            phase: 'connecting',
            status,
            badge: text('badgeConnecting'),
            buttons,
            ...(op.authorizationUrl !== undefined ? { detail: text('detailAuthorizing') } : {}),
            notes: [],
          }
        }

        const failure =
          view.result?.outcome === 'failed'
            ? { failure: { text: text('failed') } }
            : {}
        const notes = buildVersionNotes(view.account, text)

        if (view.account.state === 'connected') {
          const updateLabel =
            view.account.updateAvailable && view.account.latestVersion
              ? text('updateCliNew', { latest: view.account.latestVersion })
              : text('updateCli')
          return {
            phase: 'connected',
            status: text('in'),
            badge: text('badgeConnected'),
            buttons: [
              {
                label: updateLabel,
                command: { kind: 'start', operation: 'update-cli' },
                ...(view.account.updateAvailable ? { variant: 'primary' as const } : {}),
              },
              { label: text('check'), command: { kind: 'start', operation: 'check' } },
              { label: text('signOut'), command: { kind: 'start', operation: 'sign-out' } },
            ],
            notes,
            ...failure,
          }
        }

        if (view.account.state === 'not-installed') {
          return {
            phase: 'disconnected',
            status: text('missing'),
            badge: text('badgeDisconnected'),
            connect: { kind: 'start', operation: 'sign-in' },
            buttons: [
              { label: text('connect'), command: { kind: 'start', operation: 'sign-in' }, variant: 'primary' },
              { label: text('installCli'), command: { kind: 'start', operation: 'update-cli' } },
              { label: text('check'), command: { kind: 'start', operation: 'check' } },
            ],
            notes,
            ...failure,
          }
        }

        const updateLabel =
          view.account.state === 'signed-out' && view.account.updateAvailable && view.account.latestVersion
            ? text('updateCliNew', { latest: view.account.latestVersion })
            : text('updateCli')
        return {
          phase: 'disconnected',
          status: view.account.state === 'unchecked' ? text('unchecked') : text('out'),
          badge: text('badgeDisconnected'),
          connect: { kind: 'start', operation: 'sign-in' },
          buttons: [
            { label: text('signIn'), command: { kind: 'start', operation: 'sign-in' }, variant: 'primary' },
            { label: updateLabel, command: { kind: 'start', operation: 'update-cli' } },
            { label: text('check'), command: { kind: 'start', operation: 'check' } },
          ],
          notes,
          ...failure,
        }
      },
    }

    const initiallyReady = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined
    const handle = accountCtx.cliAccounts.register({
      ...registration,
      account: initiallyReady ? { state: 'unchecked' } : { state: 'not-installed' },
    })

    const refreshFn = (): void => {
      handle.refresh()
    }
    let set = accountRefreshCallbacks.get(isolatedDir)
    if (!set) {
      set = new Set()
      accountRefreshCallbacks.set(isolatedDir, set)
    }
    set.add(refreshFn)
    accountCtx.effect(() => () => {
      accountRefreshCallbacks.get(isolatedDir)?.delete(refreshFn)
    })

    handle.refresh()
  })
}

interface HostCommandResult {
  readonly kind: 'success' | 'error'
  readonly text: string
}

interface HostCommandRegistry {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly input?: { readonly hint: string }
    readonly handler: (invocation: { readonly rawInput: string }) => Promise<HostCommandResult> | HostCommandResult
  }): () => void
}

export function registerDesktopSlashCommand(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  catalog: AntigravityModelCatalog,
  onStateInvalidated?: () => Promise<void> | void,
): void {
  const loginManager = getDesktopLoginManager(isolatedDir)
  ctx.effect(() => () => {
    loginManager.cancelPending()
  }, 'antigravity-desktop: cancel pending login')

  ;(ctx as unknown as {
    inject: (
      deps: readonly string[],
      callback: (cmdCtx: Context & { commands: HostCommandRegistry }) => void,
    ) => void
  }).inject(['commands'], (cmdCtx) => {
    const handleStatus = async (): Promise<HostCommandResult> => {
      const state = await probeDesktopAccountState(dshHome, config, isolatedDir)
      const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
      const pendingInfo = loginManager.getPendingSummary()
      const versionLine =
        state.state === 'connected' || state.state === 'signed-out'
          ? state.installedVersion
            ? state.latestVersion
              ? state.updateAvailable
                ? `v${state.installedVersion} (可更新至 v${state.latestVersion} — 运行 /antigravity-update)`
                : `v${state.installedVersion} (已是最新)`
              : `v${state.installedVersion}`
            : 'unknown'
          : state.state === 'not-installed' && state.latestVersion
            ? `未安装（官方最新：v${state.latestVersion}）`
            : '未安装'
      const lines = [
        `Google Antigravity Desktop Edition (${config.providerId})`,
        `- Host platform: ${process.platform}/${process.arch}`,
        '- Transport: acp (native official Antigravity CLI)',
        `- Auth method: ${config.authMethod}`,
        `- CLI binary: ${bin ?? `not installed (autoDownload=${String(config.autoDownload)})`}`,
        `- CLI version: ${versionLine}`,
        `- Isolated dir: ${isolatedDir}`,
        `- Credentials: ${state.state === 'connected' ? 'signed in (已登录)' : pendingInfo ? `pending (${pendingInfo})` : 'not signed in (未登录)'}`,
        '',
        '快捷指令：`/antigravity-login` 登录 ｜ `/antigravity-logout` 退出登录 ｜ `/antigravity-update` 更新 CLI ｜ `/antigravity-models` 查看模型',
      ]
      return { kind: 'success', text: lines.join('\n') }
    }

    const handleLogout = async (): Promise<HostCommandResult> => {
      loginManager.cancelPending()
      await onStateInvalidated?.()
      const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
      const { rpcSucceeded } = await runAntigravityLogout({
        binaryPath: bin,
        isolatedDir,
        appDataDir: config.appDataDir,
        authMethod: config.authMethod,
      })
      triggerDesktopAccountRefresh(isolatedDir)
      return {
        kind: 'success',
        text: [
          `已退出 Google Antigravity 登录（${isolatedDir}）。`,
          rpcSucceeded
            ? '- 已通过官方 Antigravity ACP `logout` 清除本地及系统凭据。'
            : '- 已清除本地隔离目录中的凭据文件。',
          '- 如需重新登录，直接发送 `/antigravity-login` 或在插件管理页点击「登录 Google 账号」。',
        ].join('\n'),
      }
    }

    const handleModels = (): HostCommandResult => {
      const models = catalog.list()
      return {
        kind: 'success',
        text: [
          `Antigravity Desktop models (${models.length}):`,
          ...models.map((m) => `- ${m.id} (${m.name})`),
        ].join('\n'),
      }
    }

    const handleUpdate = async (): Promise<HostCommandResult> => {
      try {
        const res = await updateAntigravityBinary(dshHome, { explicitPath: config.binaryPath })
        if (res.updated) {
          await onStateInvalidated?.()
        }
        triggerDesktopAccountRefresh(isolatedDir)
        const note = config.binaryPath
          ? `\n注意：配置中设置了固定 binaryPath (${config.binaryPath})，移除后才会使用自动托管的新版本。`
          : ''
        return {
          kind: 'success',
          text: res.updated
            ? `Antigravity CLI 更新完成：${res.previousVersion ? `v${res.previousVersion} → ` : ''}v${res.version} (${res.binaryPath})。${note}`
            : `Antigravity CLI 已是最新版本：v${res.version} (${res.binaryPath})。${note}`,
        }
      } catch (error) {
        return {
          kind: 'error',
          text: `Antigravity CLI 更新失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const handleLogin = async (arg: string): Promise<HostCommandResult> => {
      const trimmedArg = arg.trim()
      const wantsManual = trimmedArg === '--manual' || trimmedArg === '-m'
      const wantsBrowser = trimmedArg === '--browser' || trimmedArg === '-b'

      // If the user passed a pasted authorization code or callback URL, complete the pending login!
      if (trimmedArg.length > 0 && !wantsManual && !wantsBrowser) {
        const completed = await loginManager.completeWithInput(trimmedArg)
        if (!completed.ok) {
          return { kind: 'error', text: `Antigravity 登录完成失败：${completed.message}` }
        }
        await onStateInvalidated?.()
        triggerDesktopAccountRefresh(isolatedDir)
        return {
          kind: 'success',
          text: `已登录 Google Antigravity（${isolatedDir}）！现在可以直接选择 Antigravity 模型开始对话。`,
        }
      }

      try {
        let bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
        if (!bin) {
          bin = config.autoDownload
            ? await installAntigravityBinary(dshHome)
            : await ensureAntigravityBinary({ dshHome, explicitPath: config.binaryPath, autoDownload: false })
        }
        if (config.linkUserSkills) syncUserGeminiCustomizations(isolatedDir)

        // Default mode:
        // - macOS/Linux: ACP localhost callback (we capture the exact Google Auth URL via opener shim in ~400ms!)
        // - Windows: `antigravity acp --login` manual flow (prints the exact Google Auth URL directly to stdout
        //   AND opens it in the Windows browser via rundll32.exe with zero `&` mangling; user can pass `--browser`
        //   or use the Plugins page for automatic localhost callback).
        const mode: 'acp' | 'manual' = wantsManual
          ? 'manual'
          : wantsBrowser
            ? 'acp'
            : process.platform === 'win32'
              ? 'manual'
              : 'acp'

        const started = await loginManager.start({
          binaryPath: bin,
          isolatedDir,
          appDataDir: config.appDataDir,
          authMethod: config.authMethod,
          mode,
          openBrowser: true,
          onCompleted: async () => {
            await onStateInvalidated?.()
            triggerDesktopAccountRefresh(isolatedDir)
          },
        })

        if (started.status === 'completed') {
          await onStateInvalidated?.()
          triggerDesktopAccountRefresh(isolatedDir)
          return {
            kind: 'success',
            text: `已登录 Google Antigravity（${isolatedDir}）。现在可以直接选择 Antigravity 模型开始对话。`,
          }
        }
        if (started.status === 'error') {
          return {
            kind: 'error',
            text:
              `Antigravity 登录启动失败：${started.message}` +
              (started.authUrl ? `\nAuth URL:\n${started.authUrl}` : ''),
          }
        }

        if (started.mode === 'manual' && started.authUrl) {
          return {
            kind: 'success',
            text: [
              'Google Antigravity 登录已启动（已尝试自动打开系统浏览器）：',
              '',
              '1. 如浏览器未自动弹出，请直接点击或复制下方授权链接打开：',
              started.authUrl,
              '```text',
              started.authUrl,
              '```',
              '',
              '2. 在 Google 页面点击允许后，页面会显示一串 **`4/0...` 开头的授权码**（「将此代码粘贴到您的程序中以完成身份验证」），直接点复制后回到这里发送（直接粘整段文字或仅粘 `4/0...` 均可自动识别）：',
              '`/antigravity-code <粘贴 4/0... 授权码>`（或直接 `/antigravity <粘贴 4/0... 授权码>`）',
              '',
              '（如需无粘贴自动回调，也可在 **插件管理页** 点击「登录 Google 账号」或运行 `/antigravity login --browser`）',
            ].join('\n'),
          }
        }

        if (started.authUrl) {
          return {
            kind: 'success',
            text: [
              'Google Antigravity 浏览器登录已启动（本机自动回调监听中，不会卡住）：',
              '',
              '1. 如浏览器未自动弹出，请直接点击或复制下方授权链接打开：',
              started.authUrl,
              '```text',
              started.authUrl,
              '```',
              '',
              '2. 在 Google 页面点击允许后，浏览器会自动回调本机并完成保存（无需手动复制授权码），完成后发送 `/antigravity-status` 确认即可。',
              '3. 若在远端/无浏览器环境，也可复制跳转后的 `http://localhost:.../auth/callback?...` 完整链接并发送 `/antigravity-code <回调链接>`。',
            ].join('\n'),
          }
        }

        return {
          kind: 'success',
          text: [
            '已拉起系统浏览器进行 Google Antigravity 登录（本机自动回调监听中）。',
            '- 请在弹出的浏览器窗口中完成授权，授权后发送 `/antigravity-status` 确认状态。',
            '- 如果浏览器未弹出或需要手动复制授权链接，请直接运行 `/antigravity login --manual`。',
          ].join('\n'),
        }
      } catch (error) {
        return {
          kind: 'error',
          text: `Antigravity 登录失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const dispatchSubcommand = async (rawInput: string): Promise<HostCommandResult> => {
      const trimmed = rawInput.trim()
      const spaceIdx = trimmed.search(/\s/)
      let sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'
      let arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

      // Tolerate "log out" / "log in" / "sign out" / "sign in" with spaces, plus direct `4/0...` auth code paste!
      if ((sub === 'log' || sub === 'sign') && /^out\b/i.test(arg)) {
        sub = 'logout'
        arg = arg.replace(/^out\s*/i, '')
      } else if ((sub === 'log' || sub === 'sign') && /^in\b/i.test(arg)) {
        sub = 'login'
        arg = arg.replace(/^in\s*/i, '')
      } else if (sub === 'sign-out' || sub === 'signout') {
        sub = 'logout'
      } else if (sub === 'sign-in' || sub === 'signin' || sub === 'code') {
        sub = 'login'
      } else if (looksLikeOAuthCodeInput(trimmed)) {
        sub = 'login'
        arg = trimmed
      }

      if (sub === 'status') return handleStatus()
      if (sub === 'logout') return handleLogout()
      if (sub === 'models') return handleModels()
      if (sub === 'update') return handleUpdate()
      if (sub === 'login') return handleLogin(arg)

      return {
        kind: 'error',
        text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|update|models|logout]`,
      }
    }

    const registerCmd = (def: Parameters<HostCommandRegistry['register']>[0]): void => {
      if (typeof cmdCtx.effect === 'function') {
        cmdCtx.effect(() => cmdCtx.commands.register(def), `antigravity-desktop: /${def.name}`)
      } else {
        cmdCtx.commands.register(def)
      }
    }

    registerCmd({
      name: 'antigravity',
      description: 'Manage Google Antigravity (Desktop ACP): status, login, update, models, logout',
      input: { hint: 'status | login [--manual|--browser|<code/url>] | update | models | logout' },
      handler: ({ rawInput }) => dispatchSubcommand(rawInput),
    })
    registerCmd({
      name: 'antigravity-status',
      description: 'Check Google Antigravity CLI version and sign-in status',
      handler: () => handleStatus(),
    })
    registerCmd({
      name: 'antigravity-login',
      description: 'Sign in to Google Antigravity (1-click: returns clickable auth URL immediately)',
      handler: () => handleLogin(''),
    })
    registerCmd({
      name: 'antigravity-code',
      description: 'Complete Google Antigravity login by pasting the 4/0... auth code or callback URL',
      input: { hint: '<粘贴 4/0... 授权码或回调链接>' },
      handler: ({ rawInput }) => handleLogin(rawInput),
    })
    registerCmd({
      name: 'antigravity-logout',
      description: 'Sign out of Google Antigravity and clear local/system credentials',
      handler: () => handleLogout(),
    })
    registerCmd({
      name: 'antigravity-update',
      description: 'Check and update official Antigravity CLI to the latest version',
      handler: () => handleUpdate(),
    })
    registerCmd({
      name: 'antigravity-models',
      description: 'List discovered Google Antigravity models',
      handler: () => handleModels(),
    })
  })
}
