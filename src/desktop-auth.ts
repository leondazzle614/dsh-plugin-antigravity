import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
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
const BROWSER_MARKER = '[dsh-agy-auth-url] '
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000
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
])

function collectCredentialFiles(roots: readonly string[], maxDepth = 3): string[] {
  const matches: string[] = []
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || !existsSync(dir)) return
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (
            entry.name === 'log' ||
            entry.name.startsWith('.staging-') ||
            entry.name.startsWith('.dsh-browser-shim-')
          ) {
            continue
          }
          visit(join(dir, entry.name), depth + 1)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        if (
          KNOWN_CREDENTIAL_FILES.has(entry.name) ||
          /token|oauth|cred|google_accounts/i.test(entry.name)
        ) {
          matches.push(join(dir, entry.name))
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
  for (const file of collectCredentialFiles([join(isolatedDir, appDataDir), isolatedDir])) {
    try {
      rmSync(file, { force: true })
    } catch {
      // Best-effort cleanup.
    }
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
 * Unlike `antigravity acp --login` (which uses a copy-paste callback URL and blocks forever waiting
 * for interactive stdin), ACP `authenticate` starts a localhost OAuth callback server, opens the
 * system browser (and emits the URL to `onAuthUrl` for the DSH Plugins page button), persists the
 * credentials into `isolatedDir` (`AGY_ACP_FORCE_FILE_STORAGE=1`), and resolves immediately when
 * Google redirects back to localhost.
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
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined
    let urlPollTimer: ReturnType<typeof setInterval> | undefined

    const terminateChild = (): void => {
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
        killEscalationTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }, 1200)
        killEscalationTimer.unref?.()
      }
    }

    const cleanupAll = (): void => {
      clearTimeout(timeoutTimer)
      if (urlPollTimer) clearInterval(urlPollTimer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      options.signal?.removeEventListener('abort', onAbort)
      shim.cleanup()
    }

    const finish = (result: AntigravityLoginResult): void => {
      if (settled) return
      settled = true
      terminateChild()
      cleanupAll()
      resolvePromise(result)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      terminateChild()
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

    // Kick off ACP handshake immediately
    child.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-plugin-antigravity-desktop', version: '0.4.0' },
        },
      }) + '\n',
    )
  })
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
    hint: 'Native Antigravity CLI (`antigravity acp`) with isolated GEMINI_HOME, one-click browser sign-in, and built-in CLI version updater.',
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
    failed: 'Antigravity operation failed. Check network/proxy settings and retry.',
    badgeConnected: 'Connected',
    badgeConnecting: 'Working',
    badgeDisconnected: 'Not signed in',
  },
  zh: {
    title: 'Google Antigravity（Desktop 桌面版）',
    hint: '通过官方原生 Antigravity CLI（antigravity acp）与独立隔离的 GEMINI_HOME 运行，支持在插件管理页直接浏览器登录及一键更新 Antigravity CLI 版本。',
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
    failed: 'Antigravity 操作失败，请检查网络/代理设置后重试。',
    badgeConnected: '已连接',
    badgeConnecting: '处理中',
    badgeDisconnected: '未登录',
  },
}

function buildVersionNotes(
  account: DesktopAccountState,
  text: (key: DesktopTextKey, params?: Readonly<Record<string, string>>) => ReturnType<Parameters<CliAccountRegistration<DesktopAccountState, DesktopOperation, DesktopPhase, DesktopCommand, DesktopTextKey>['present']>[1]>,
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
  let installedVersion = bin ? await probeAntigravityVersion(bin, signal) : undefined
  let latestVersion: string | undefined
  let updateAvailable = false

  try {
    const checkController = new AbortController()
    const timer = setTimeout(() => checkController.abort(), UPDATE_CHECK_TIMEOUT_MS)
    timer.unref?.()
    const onParentAbort = (): void => checkController.abort()
    signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      const status = await checkAntigravityUpdate({
        dshHome,
        explicitPath: config.binaryPath,
        signal: checkController.signal,
      })
      installedVersion = status.installedVersion ?? installedVersion
      latestVersion = status.latestVersion
      updateAvailable = status.updateAvailable
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onParentAbort)
    }
  } catch {
    // Offline or timeout: keep local version info without failing status check.
  }

  if (!bin) {
    return {
      state: 'not-installed',
      ...(latestVersion ? { latestVersion } : {}),
    }
  }
  const authed = hasStoredDesktopCredentials(isolatedDir, config.appDataDir, config.authMethod, config.apiKeyEnv)
  return {
    state: authed ? 'connected' : 'signed-out',
    ...(installedVersion ? { installedVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    updateAvailable,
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
          clearStoredDesktopCredentials(isolatedDir, config.appDataDir)
          await onStateInvalidated?.()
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
        const result = await runAntigravityLogin({
          binaryPath: bin,
          isolatedDir,
          appDataDir: config.appDataDir,
          authMethod: config.authMethod,
          openBrowser: true,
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
  ;(ctx as unknown as {
    inject: (
      deps: readonly string[],
      callback: (cmdCtx: Context & { commands: HostCommandRegistry }) => void,
    ) => void
  }).inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register({
      name: 'antigravity',
      description: 'Manage Google Antigravity (Desktop ACP): status, login, update, models, logout',
      input: { hint: 'status | login | update | models | logout' },
      handler: async ({ rawInput }) => {
        const trimmed = rawInput.trim()
        const spaceIdx = trimmed.search(/\s/)
        const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'

        if (sub === 'status') {
          const state = await probeDesktopAccountState(dshHome, config, isolatedDir)
          const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
          const versionLine =
            state.state === 'connected' || state.state === 'signed-out'
              ? state.installedVersion
                ? state.latestVersion
                  ? state.updateAvailable
                    ? `v${state.installedVersion} (update available: v${state.latestVersion} — run /antigravity update)`
                    : `v${state.installedVersion} (up to date)`
                  : `v${state.installedVersion}`
                : 'unknown'
              : state.state === 'not-installed' && state.latestVersion
                ? `not installed (latest: v${state.latestVersion})`
                : 'not installed'
          const lines = [
            `Google Antigravity Desktop Edition (${config.providerId})`,
            `- Host platform: ${process.platform}/${process.arch}`,
            '- Transport: acp (native official Antigravity CLI)',
            `- Auth method: ${config.authMethod}`,
            `- CLI binary: ${bin ?? `not installed (autoDownload=${String(config.autoDownload)})`}`,
            `- CLI version: ${versionLine}`,
            `- Isolated dir: ${isolatedDir}`,
            `- Credentials: ${state.state === 'connected' ? 'signed in' : 'not signed in'}`,
            '',
            'Tip: You can also sign in and update Antigravity CLI directly from DSH Desktop -> Plugins -> dsh-plugin-antigravity-desktop.',
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'logout') {
          clearStoredDesktopCredentials(isolatedDir, config.appDataDir)
          await onStateInvalidated?.()
          return { kind: 'success', text: `Cleared Antigravity credentials in ${isolatedDir}.` }
        }

        if (sub === 'models') {
          const models = catalog.list()
          return {
            kind: 'success',
            text: [
              `Antigravity Desktop models (${models.length}):`,
              ...models.map((m) => `- ${m.id} (${m.name})`),
            ].join('\n'),
          }
        }

        if (sub === 'update') {
          try {
            const res = await updateAntigravityBinary(dshHome, { explicitPath: config.binaryPath })
            if (res.updated) {
              await onStateInvalidated?.()
            }
            const note = config.binaryPath
              ? `\nNote: explicit binaryPath (${config.binaryPath}) is set in config; remove it to use the managed binary.`
              : ''
            return {
              kind: 'success',
              text: res.updated
                ? `Updated Antigravity CLI: ${res.previousVersion ? `v${res.previousVersion} -> ` : ''}v${res.version} (${res.binaryPath}).${note}`
                : `Antigravity CLI is already up to date: v${res.version} (${res.binaryPath}).${note}`,
            }
          } catch (error) {
            return {
              kind: 'error',
              text: `Antigravity CLI update failed: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }

        if (sub === 'login') {
          try {
            let bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
            if (!bin) {
              bin = config.autoDownload
                ? await installAntigravityBinary(dshHome)
                : await ensureAntigravityBinary({ dshHome, explicitPath: config.binaryPath, autoDownload: false })
            }
            if (config.linkUserSkills) syncUserGeminiCustomizations(isolatedDir)
            let observedUrl: string | undefined
            const result = await runAntigravityLogin({
              binaryPath: bin,
              isolatedDir,
              appDataDir: config.appDataDir,
              authMethod: config.authMethod,
              openBrowser: true,
              onAuthUrl: (url) => {
                observedUrl = url
              },
            })
            if (result.exitCode !== 0) {
              return {
                kind: 'error',
                text:
                  `Antigravity login failed${result.errorMessage ? `: ${result.errorMessage}` : ` (exit code ${String(result.exitCode)})`}.` +
                  (observedUrl ? `\nAuth URL: ${observedUrl}` : ''),
              }
            }
            await onStateInvalidated?.()
            return {
              kind: 'success',
              text: `Signed in to Google Antigravity (${isolatedDir}). You can now select an Antigravity model in DSH Desktop.`,
            }
          } catch (error) {
            return {
              kind: 'error',
              text: `Antigravity login failed: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }

        return {
          kind: 'error',
          text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|update|models|logout]`,
        }
      },
    })
  })
}
