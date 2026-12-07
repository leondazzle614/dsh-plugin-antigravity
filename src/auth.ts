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
  clearStoredHttpCredentials,
  loadPendingHttpOAuthSession,
  loadStoredHttpCredentials,
  type AntigravityHttpAuthManager,
  type ResolvedHttpAuthContext,
} from './http-auth.js'
import type { AntigravityHttpClient, AvailableModelQuota } from './http-client.js'
import {
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  managedCurrentBinaryPath,
  tryResolveAntigravityPlatform,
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

const AUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/
const BROWSER_MARKER = '[dsh-agy-auth-url] '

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

function linkIfMissing(source: string, destination: string): void {
  if (!existsSync(source)) return
  try {
    lstatSync(destination)
    return
  } catch {
    // Destination does not exist yet.
  }
  try {
    mkdirSync(dirname(destination), { recursive: true })
    const stat = lstatSync(source)
    if (process.platform === 'win32') {
      if (stat.isDirectory()) {
        symlinkSync(source, destination, 'junction')
      } else {
        copyFileSync(source, destination)
      }
      return
    }
    symlinkSync(source, destination, stat.isDirectory() ? 'dir' : 'file')
  } catch {
    // Non-fatal: custom skills/instructions sync is best-effort across restricted filesystems.
  }
}

export interface AntigravityEnvOptions {
  readonly isolatedDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly apiKeyEnv?: string
  readonly browserHelperPath?: string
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
    if (STRIPPED_ENV_KEYS_LOWER.has(key.toLowerCase())) continue
    env[key] = value
  }

  env.GEMINI_HOME = options.isolatedDir
  if (options.authMethod === 'oauth-personal' || options.authMethod === 'oauth-business') {
    env.AGY_ACP_FORCE_FILE_STORAGE = '1'
    env.SSH_CONNECTION = readEnvCaseInsensitive(source, 'SSH_CONNECTION') || '127.0.0.1 1 127.0.0.1 22'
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
          if (entry.name === 'log' || entry.name.startsWith('.staging-')) continue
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

export function hasStoredAntigravityCredentials(
  isolatedDir: string,
  appDataDir: string,
  authMethod: AntigravityAuthMethod,
  apiKeyEnv?: string,
  refreshTokenOverride?: string,
  refreshTokenEnv?: string,
): boolean {
  if (authMethod === 'gemini-api-key') {
    const keyName = apiKeyEnv || 'GEMINI_API_KEY'
    return Boolean(process.env[keyName] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
  }
  if (authMethod === 'agent-platform') {
    return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS)
  }
  if (loadStoredHttpCredentials(isolatedDir)) return true
  if (refreshTokenOverride?.trim()) return true
  const rtEnvName = refreshTokenEnv?.trim() || 'ANTIGRAVITY_REFRESH_TOKEN'
  if (process.env[rtEnvName]?.trim()) return true
  return collectCredentialFiles([join(isolatedDir, appDataDir), isolatedDir]).length > 0
}

export function clearStoredAntigravityCredentials(isolatedDir: string, appDataDir: string): void {
  clearStoredHttpCredentials(isolatedDir)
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

export async function runAntigravityLogin(options: {
  readonly binaryPath: string
  readonly isolatedDir: string
  readonly appDataDir: string
  readonly authMethod: AntigravityAuthMethod
  readonly openBrowser?: boolean
  readonly onAuthUrl?: (url: string) => void
  readonly signal?: AbortSignal
}): Promise<{ readonly exitCode: number | null }> {
  const helperPath = options.openBrowser ? undefined : ensureBrowserHelperScript(options.isolatedDir)
  const env = buildAntigravityEnv({
    isolatedDir: options.isolatedDir,
    authMethod: options.authMethod,
    browserHelperPath: helperPath,
  })
  const args = [
    'acp',
    '--login',
    '--gemini-dir',
    options.isolatedDir,
    '--app-data-dir',
    options.appDataDir,
  ]

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(options.binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const scanLine = (line: string): void => {
      if (line.startsWith(BROWSER_MARKER)) {
        const url = line.slice(BROWSER_MARKER.length).trim()
        if (url.startsWith('https://')) options.onAuthUrl?.(url)
        return
      }
      const match = AUTH_URL_REGEX.exec(line)
      if (match) options.onAuthUrl?.(match[0])
    }

    let stdoutBuf = ''
    let stderrBuf = ''
    const consume = (chunk: Buffer, isStderr: boolean): void => {
      const text = chunk.toString('utf8')
      if (isStderr) {
        stderrBuf += text
        const lines = stderrBuf.split(/\r?\n/)
        stderrBuf = lines.pop() ?? ''
        for (const line of lines) scanLine(line)
      } else {
        stdoutBuf += text
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() ?? ''
        for (const line of lines) scanLine(line)
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => consume(chunk, false))
    child.stderr?.on('data', (chunk: Buffer) => consume(chunk, true))

    const onAbort = (): void => {
      child.kill('SIGTERM')
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.once('error', (error) => {
      options.signal?.removeEventListener('abort', onAbort)
      rejectPromise(error)
    })
    child.once('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort)
      if (stdoutBuf) scanLine(stdoutBuf)
      if (stderrBuf) scanLine(stderrBuf)
      resolvePromise({ exitCode: code })
    })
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
      writeFileSync(tmpPath, payload, 'utf8')
      try {
        renameSync(tmpPath, this.filePath)
      } catch {
        // Fallback if Windows holds a transient reader lock on target path.
        writeFileSync(this.filePath, payload, 'utf8')
      }
    } finally {
      rmSync(tmpPath, { force: true })
    }
  }
}

type AntigravityAccountState =
  | { readonly state: 'unchecked' }
  | { readonly state: 'not-installed' }
  | { readonly state: 'signed-out' }
  | { readonly state: 'connected' }

type AntigravityOperation = 'check' | 'sign-in' | 'sign-out'
type AntigravityPhase = 'downloading' | 'authorizing' | 'signing-out' | 'checking'
type AntigravityCommand = 'install' | 'login' | 'logout'
type AntigravityTextKey =
  | 'title'
  | 'hint'
  | 'connect'
  | 'check'
  | 'signIn'
  | 'signOut'
  | 'openAuth'
  | 'cancel'
  | 'checked'
  | 'signedIn'
  | 'signedOut'
  | 'in'
  | 'out'
  | 'missing'
  | 'unchecked'
  | 'stepDownloading'
  | 'stepAuthorizing'
  | 'stepSigningOut'
  | 'detailAuthorizing'
  | 'failed'
  | 'badgeConnected'
  | 'badgeConnecting'
  | 'badgeDisconnected'

const DICTIONARIES: CliAccountDictionaries<AntigravityTextKey> = {
  en: {
    title: 'Google Antigravity',
    hint: 'Uses the official Antigravity CLI (agy acp) with an isolated GEMINI_HOME profile shared across Desktop and CLI.',
    connect: 'Sign in with Google',
    check: 'Check status',
    signIn: 'Sign in',
    signOut: 'Sign out',
    openAuth: 'Open sign-in page',
    cancel: 'Cancel',
    checked: 'Antigravity status refreshed',
    signedIn: 'Signed in to Google Antigravity',
    signedOut: 'Signed out of Google Antigravity',
    in: 'Connected',
    out: 'Not signed in',
    missing: 'Antigravity CLI not installed yet (will download on sign-in)',
    unchecked: 'Checking…',
    stepDownloading: 'Downloading Antigravity CLI…',
    stepAuthorizing: 'Waiting for Google authorization…',
    stepSigningOut: 'Signing out…',
    detailAuthorizing: 'Complete Google sign-in in your browser, then return here.',
    failed: 'Antigravity account operation failed. Check network/proxy settings or run `antigravity acp --login` manually.',
    badgeConnected: 'Connected',
    badgeConnecting: 'Connecting',
    badgeDisconnected: 'Not signed in',
  },
  zh: {
    title: 'Google Antigravity',
    hint: '通过官方 Antigravity CLI（agy acp）和隔离的 GEMINI_HOME 运行原生 Gemini 模型，桌面端与 CLI 自动共享凭据。',
    connect: '登录 Google 账号',
    check: '刷新状态',
    signIn: '登录',
    signOut: '退出登录',
    openAuth: '打开登录页面',
    cancel: '取消',
    checked: '已刷新 Antigravity 状态',
    signedIn: '已登录 Google Antigravity',
    signedOut: '已退出 Antigravity 登录',
    in: '已连接',
    out: '未登录',
    missing: '尚未安装 Antigravity CLI（点击登录时自动下载）',
    unchecked: '检查中…',
    stepDownloading: '正在下载 Antigravity CLI…',
    stepAuthorizing: '等待浏览器完成 Google 授权…',
    stepSigningOut: '正在退出登录…',
    detailAuthorizing: '请在系统浏览器中完成 Google 登录授权后返回。',
    failed: 'Antigravity 账号操作失败，请检查网络/代理或手动运行 `antigravity acp --login`。',
    badgeConnected: '已连接',
    badgeConnecting: '连接中',
    badgeDisconnected: '未登录',
  },
}

export interface AntigravityHttpIntegration {
  readonly effectiveTransport: 'acp' | 'http'
  readonly authManager: AntigravityHttpAuthManager
  readonly httpClient: AntigravityHttpClient
  readonly catalog: AntigravityModelCatalog
  readonly refreshModels: (signal?: AbortSignal) => Promise<Readonly<Record<string, AvailableModelQuota>>>
}

export function registerAntigravityCliAccount(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration?: AntigravityHttpIntegration,
): void {
  ctx.inject(['cliAccounts'], (accountCtx) => {
    const isHttpMode = httpIntegration?.effectiveTransport === 'http'

    const resolvedBin = (): string => {
      const found = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
      if (found !== undefined) return found
      const spec = tryResolveAntigravityPlatform()
      return spec !== undefined
        ? managedCurrentBinaryPath(dshHome, spec)
        : join(dshHome, 'tools', 'antigravity-acp', `${process.platform}-${process.arch}`, 'antigravity')
    }

    const checkState = (control: CliOperationControl<AntigravityAccountState, AntigravityPhase, AntigravityCommand>): void => {
      if (isHttpMode) {
        const authed = hasStoredAntigravityCredentials(
          isolatedDir,
          config.appDataDir,
          config.authMethod,
          config.apiKeyEnv,
          config.refreshToken,
          config.refreshTokenEnv,
        )
        control.publish({ state: authed ? 'connected' : 'signed-out' })
        return
      }
      const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
      if (!bin) {
        control.publish({ state: 'not-installed' })
        return
      }
      const authed = hasStoredAntigravityCredentials(
        isolatedDir,
        config.appDataDir,
        config.authMethod,
        config.apiKeyEnv,
        config.refreshToken,
        config.refreshTokenEnv,
      )
      control.publish({ state: authed ? 'connected' : 'signed-out' })
    }

    const registration: CliAccountRegistration<
      AntigravityAccountState,
      AntigravityOperation,
      AntigravityPhase,
      AntigravityCommand,
      AntigravityTextKey
    > = {
      name: 'antigravity',
      packageName: 'dsh-plugin-antigravity',
      cli: {
        product: 'Antigravity',
        program: isHttpMode ? 'antigravity-https' : process.platform === 'win32' ? 'agy' : 'antigravity',
        executable: isHttpMode ? 'https://cloudcode-pa.googleapis.com' : resolvedBin(),
      },
      // Keep `prepare` non-downloading so passive page-load checks stay instant & offline-safe;
      // actual CLI download runs explicitly when the user starts `sign-in` or runs a turn.
      // In pure-JS HTTPS mode (e.g. HarmonyOS openharmony/arm64), no binary is required.
      prepare: {
        phase: 'checking',
        unprepared: { state: 'not-installed' },
        ready: () => isHttpMode || findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined,
        run: async () => {},
      },
      account: { state: 'unchecked' },
      check: 'check',
      cancellable: ['downloading', 'authorizing'],
      authorizationHosts: ['accounts.google.com'],
      perform: async (kind, control, signal) => {
        if (kind === 'check') {
          checkState(control)
          return
        }
        if (kind === 'sign-out') {
          control.stage('signing-out')
          httpIntegration?.authManager.clearCredentials()
          clearStoredAntigravityCredentials(isolatedDir, config.appDataDir)
          checkState(control)
          return
        }
        if (isHttpMode && httpIntegration) {
          control.stage('authorizing')
          const flow = await httpIntegration.authManager.startLogin(async () => {
            await httpIntegration.refreshModels().catch(() => {})
          })
          control.offer(flow.authUrl)
          const completed = await flow.waitForCallback(signal)
          if (!completed) {
            throw new Error(
              'OAuth loopback did not receive the callback. Complete sign-in in your browser, copy the redirected http://localhost:8085/callback?code=... URL, and run `/antigravity login <callback-url>` in chat.',
            )
          }
          control.stage('checking')
          checkState(control)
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
          onAuthUrl: (url) => { control.offer(url) },
          signal,
        })
        if (result.exitCode !== 0) {
          throw new Error(`antigravity login exited with code ${String(result.exitCode)}`)
        }
        control.stage('checking')
        checkState(control)
      },
      dictionaries: DICTIONARIES,
      operations: text => [
        { kind: 'check' },
        { kind: 'sign-in', notice: text('signedIn') },
        { kind: 'sign-out', notice: text('signedOut') },
      ],
      copy: text => ({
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

        if (view.account.state === 'connected') {
          return {
            phase: 'connected',
            status: text('in'),
            badge: text('badgeConnected'),
            buttons: [
              { label: text('check'), command: { kind: 'start', operation: 'check' } },
              { label: text('signOut'), command: { kind: 'start', operation: 'sign-out' } },
            ],
            notes: [],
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
              { label: text('check'), command: { kind: 'start', operation: 'check' } },
            ],
            notes: [],
            ...failure,
          }
        }
        return {
          phase: 'disconnected',
          status: view.account.state === 'unchecked' ? text('unchecked') : text('out'),
          badge: text('badgeDisconnected'),
          connect: { kind: 'start', operation: 'sign-in' },
          buttons: [
            { label: text('signIn'), command: { kind: 'start', operation: 'sign-in' }, variant: 'primary' },
            { label: text('check'), command: { kind: 'start', operation: 'check' } },
          ],
          notes: [],
          ...failure,
        }
      },
    }

    const initiallyReady =
      isHttpMode || findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined
    const handle = accountCtx.cliAccounts.register({
      ...registration,
      account: initiallyReady ? { state: 'unchecked' } : { state: 'not-installed' },
    })
    if (initiallyReady) {
      handle.refresh()
    }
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

function formatHttpLoginSuccess(
  resolved: ResolvedHttpAuthContext,
  modelCount: number,
  topModels: readonly string[],
): string {
  const lines = [
    `Signed in to Google Antigravity (pure-JS HTTPS mode).`,
    ...(resolved.email ? [`- Account: ${resolved.email}`] : []),
    `- Project ID: ${resolved.projectId}`,
    ...(resolved.planType ? [`- Plan: ${resolved.planType}`] : []),
    `- Models available: ${modelCount}${topModels.length > 0 ? ` (${topModels.slice(0, 6).join(', ')}${topModels.length > 6 ? ', …' : ''})` : ''}`,
    '',
    'You can now select an Antigravity model directly in DSH / DSH Go.',
  ]
  return lines.join('\n')
}

/**
 * Registers the `/antigravity` slash command (`status` | `login` | `models` | `logout`) when the host
 * mounts `@deepseek-ai/dsh-commands`. Works on Desktop, CLI/Web, and HarmonyOS DSH Go (pure-JS HTTPS).
 */
export function registerAntigravitySlashCommand(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration?: AntigravityHttpIntegration,
): void {
  ;(ctx as unknown as {
    inject: (
      deps: readonly string[],
      callback: (cmdCtx: Context & { commands: HostCommandRegistry }) => void,
    ) => void
  }).inject(['commands'], (cmdCtx) => {
    const isHttpMode = httpIntegration?.effectiveTransport === 'http'

    cmdCtx.commands.register({
      name: 'antigravity',
      description: 'Manage Google Antigravity status, OAuth sign-in, models, and probe (/antigravity status|login|models|probe|logout)',
      input: { hint: 'status | login [callback-url | --refresh-token <token>] | models | probe [model] | logout' },
      handler: async ({ rawInput }) => {
        const trimmed = rawInput.trim()
        const spaceIdx = trimmed.search(/\s/)
        const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'
        const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

        if (sub === 'status') {
          const spec = tryResolveAntigravityPlatform()
          const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
          const storedHttp = loadStoredHttpCredentials(isolatedDir)
          const authed = hasStoredAntigravityCredentials(
            isolatedDir,
            config.appDataDir,
            config.authMethod,
            config.apiKeyEnv,
            config.refreshToken,
            config.refreshTokenEnv,
          )
          const pending = loadPendingHttpOAuthSession(isolatedDir)
          const modelCount = httpIntegration?.catalog.list().length
          const lines = [
            `Google Antigravity (${config.providerId})`,
            `- Host platform: ${process.platform}/${process.arch}`,
            `- Transport: ${isHttpMode ? 'http (pure-JS direct Cloud Code HTTPS — no binary required)' : 'acp (native Antigravity CLI)'}`,
            `- Auth method: ${config.authMethod}`,
            ...(!isHttpMode
              ? [`- CLI binary: ${bin ?? (spec ? `not installed (autoDownload=${String(config.autoDownload)})` : 'unavailable on this platform')}`]
              : []),
            ...(storedHttp?.email ? [`- Google account: ${storedHttp.email}`] : []),
            ...(storedHttp?.projectId ? [`- Cloud Code project: ${storedHttp.projectId}`] : []),
            ...(storedHttp?.planType ? [`- Plan tier: ${storedHttp.planType}`] : []),
            ...(modelCount !== undefined ? [`- Advertised models: ${modelCount}`] : []),
            `- Isolated dir: ${isolatedDir}`,
            `- Credentials: ${authed ? 'signed in' : pending ? 'awaiting OAuth callback' : 'not signed in'}`,
            ...(!authed
              ? [
                  '',
                  isHttpMode
                    ? 'Run `/antigravity login` to get a Google sign-in link, or `/antigravity login --refresh-token <token>` to sign in directly.'
                    : 'Run `/antigravity login` to sign in with Google.',
                ]
              : isHttpMode
                ? ['', 'Run `/antigravity models` to refresh live account models & quota.']
                : []),
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'logout') {
          httpIntegration?.authManager.clearCredentials()
          clearStoredAntigravityCredentials(isolatedDir, config.appDataDir)
          return {
            kind: 'success',
            text: `Cleared Antigravity credentials in ${isolatedDir}.`,
          }
        }

        if (sub === 'probe') {
          if (!httpIntegration) {
            return { kind: 'error', text: 'HTTP transport integration is not initialized.' }
          }
          const wantsLastOnly = arg.trim() === '--last' || arg.trim().toLowerCase() === 'last'
          const explicitModel = wantsLastOnly ? '' : arg.trim()
          const lines: string[] = []
          let anyOk = false

          try {
            if (!wantsLastOnly) {
              await httpIntegration.refreshModels().catch(() => {})
              const targetModel = explicitModel || httpIntegration.catalog.list()[0]?.id || config.defaultModel
              const report = await httpIntegration.httpClient.probeEndpoints(targetModel)
              if (report.results.some((r) => r.ok)) anyOk = true
              const modelHeader =
                report.requestedModel !== report.model
                  ? `${report.requestedModel} -> ${report.model}`
                  : report.model
              lines.push(
                `Google Antigravity HTTP Probe (${modelHeader}):`,
                ...(report.email ? [`- Account: ${report.email}`] : []),
                `- Plan: ${report.planType ?? 'unknown'}`,
                `- Project: ${report.projectId}`,
                `- User-Agent: ${report.userAgent}`,
                '',
                ...report.results.map((r) => {
                  const modeTag = r.mode === 'chat' ? ' [chat+tools]' : ' [minimal]'
                  const creditsTag = r.usedCreditsOverage ? ' [+GOOGLE_ONE_AI credits]' : ''
                  return `- ${r.endpoint}${modeTag}${creditsTag} -> HTTP ${r.status} (${r.ok ? 'OK' : 'FAIL'}): ${r.preview}`
                }),
              )
            }

            if (httpIntegration.httpClient.hasLastFailedRequest()) {
              const ablation = await httpIntegration.httpClient.probeLastFailure()
              if (ablation) {
                if (ablation.steps.some((s) => s.ok)) anyOk = true
                if (lines.length > 0) lines.push('')
                lines.push(
                  `Last Failed Chat Ablation (${ablation.model} @ ${ablation.endpoint}, orig HTTP ${ablation.originalStatus}):`,
                  `- Payload: ${ablation.payloadBytes}B | system: ${ablation.systemPartsCount} parts (${ablation.systemChars}c) | contents: ${ablation.contentsCount} turns [${ablation.contentRoles}] (${ablation.contentsChars}c, img=${ablation.hasImages}, tool=${ablation.hasToolCalls}, thought=${ablation.hasThoughts})`,
                  `- Tools: ${ablation.toolsCount} (${ablation.toolsBytes}B): ${ablation.toolNames.join(', ') || '(none)'}`,
                  `- generationConfig: ${ablation.generationConfigJson}`,
                  ...ablation.systemPartDetails.map((d) => `- sys ${d}`),
                  '',
                  ...ablation.steps.map(
                    (s) => `- [${s.label}] -> HTTP ${s.status} (${s.ok ? 'OK' : 'FAIL'}): ${s.preview}`,
                  ),
                )
              }
            } else if (wantsLastOnly) {
              return {
                kind: 'error',
                text: 'No failed chat request captured yet in this session. Send a chat message first, then run `/antigravity probe`.',
              }
            }

            return { kind: anyOk ? 'success' : 'error', text: lines.join('\n') }
          } catch (error) {
            return {
              kind: 'error',
              text: `Antigravity probe failed: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }

        if (sub === 'models') {
          if (!httpIntegration) {
            return { kind: 'error', text: 'Model catalog service is not initialized.' }
          }
          if (isHttpMode || httpIntegration.authManager.hasCredentials()) {
            try {
              const quotaByModel = await httpIntegration.refreshModels()
              const storedHttp = loadStoredHttpCredentials(isolatedDir)
              const models = [...httpIntegration.catalog.list()].sort((a, b) => {
                const qa = quotaByModel[a.id]?.remainingFraction ?? -1
                const qb = quotaByModel[b.id]?.remainingFraction ?? -1
                return qb - qa
              })
              const lines = [
                `Google Antigravity available models (${models.length}${storedHttp?.planType ? `, plan: ${storedHttp.planType}` : ''}):`,
                ...models.map((m) => {
                  const q = quotaByModel[m.id]
                  const parts: string[] = []
                  if (typeof q?.remainingFraction === 'number') {
                    parts.push(`quota: ${Math.round(q.remainingFraction * 100)}%`)
                  }
                  if (q?.resetTime) {
                    parts.push(`reset: ${q.resetTime}`)
                  }
                  const suffix = parts.length > 0 ? ` [${parts.join(', ')}]` : ''
                  return `- ${m.id} (${m.name})${suffix}`
                }),
              ]
              return { kind: 'success', text: lines.join('\n') }
            } catch (error) {
              return {
                kind: 'error',
                text: `Failed to refresh Antigravity models: ${error instanceof Error ? error.message : String(error)}`,
              }
            }
          }
          const models = httpIntegration.catalog.list()
          return {
            kind: 'success',
            text: [
              `Antigravity models (${models.length}):`,
              ...models.map((m) => `- ${m.id} (${m.name})`),
            ].join('\n'),
          }
        }

        if (sub === 'login') {
          // 1. Direct refresh_token login (works in both HTTP and ACP modes)
          const refreshMatch = /^(?:--refresh-token|-r)\s+(.+)$/i.exec(arg)
          if (refreshMatch && httpIntegration) {
            try {
              const resolved = await httpIntegration.authManager.loginWithRefreshToken(refreshMatch[1]!)
              await httpIntegration.refreshModels().catch(() => {})
              const models = httpIntegration.catalog.list()
              return {
                kind: 'success',
                text: formatHttpLoginSuccess(
                  resolved,
                  models.length,
                  models.map((m) => m.id),
                ),
              }
            } catch (error) {
              return {
                kind: 'error',
                text: `Antigravity refresh_token login failed: ${error instanceof Error ? error.message : String(error)}`,
              }
            }
          }

          // 2. Pure-JS HTTPS OAuth flow (default on openharmony/mobile or transport='http',
          //    or when completing a pending HTTP OAuth callback with a pasted URL/code)
          if (httpIntegration && (isHttpMode || arg.length > 0)) {
            if (arg.length > 0) {
              try {
                const resolved = await httpIntegration.authManager.completeLoginFromInput(arg)
                await httpIntegration.refreshModels().catch(() => {})
                const models = httpIntegration.catalog.list()
                return {
                  kind: 'success',
                  text: formatHttpLoginSuccess(
                    resolved,
                    models.length,
                    models.map((m) => m.id),
                  ),
                }
              } catch (error) {
                return {
                  kind: 'error',
                  text: `Antigravity OAuth callback failed: ${error instanceof Error ? error.message : String(error)}`,
                }
              }
            }

            try {
              const flow = await httpIntegration.authManager.startLogin(async () => {
                await httpIntegration.refreshModels().catch(() => {})
              })
              const lines = [
                'Google Antigravity 纯 JS OAuth 登录（无需 CLI 二进制）：',
                '',
                ...(flow.localStartUrl
                  ? [
                      '【推荐方式】直接点下方短链接（由本机 302 自动跳转到完整 Google 授权页，避免手机聊天框截断或把 & 转义导致 400 response_type 错误）：',
                      flow.localStartUrl,
                      '',
                      '【备用方式】如果手机浏览器打不开 localhost，请复制下方代码块里的完整链接，直接粘贴到浏览器地址栏打开：',
                    ]
                  : [
                      '1. 请整段复制下方代码块里的完整链接，直接粘贴到浏览器地址栏打开（勿使用可能截断 & 参数的预览跳转）：',
                    ]),
                '```text',
                flow.authUrl,
                '```',
                '',
                flow.loopbackListening
                  ? '2. 完成 Google 授权后，若页面显示「登录成功」即自动完成；若浏览器提示无法打开 localhost:8085，请复制地址栏完整的 http://localhost:8085/callback?code=... 链接并发送：'
                  : '2. 点击 Google 页面上的「允许 / 确定」后，浏览器会立刻跳转到 http://localhost:8085/callback?state=...&code=... 并提示「无法访问此网站 / 连接被拒绝」（这是正常现象，不会卡死）。直接复制此时浏览器地址栏里的完整链接，回到这里发送：',
                '/antigravity login <粘贴回调链接或授权码>',
                '',
                '（如已有 Antigravity refresh_token，也可直接发送：/antigravity login --refresh-token <token>）',
              ]
              return { kind: 'success', text: lines.join('\n') }
            } catch (error) {
              return {
                kind: 'error',
                text: `Failed to start Antigravity OAuth login: ${error instanceof Error ? error.message : String(error)}`,
              }
            }
          }

          // 3. Native CLI ACP login flow (macOS / Windows / Linux)
          try {
            let bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
            if (!bin) {
              if (config.autoDownload) {
                bin = await installAntigravityBinary(dshHome)
              } else {
                bin = await ensureAntigravityBinary({
                  dshHome,
                  explicitPath: config.binaryPath,
                  autoDownload: false,
                })
              }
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
                  `Antigravity login exited with code ${String(result.exitCode)}.` +
                  (observedUrl ? `\nAuth URL: ${observedUrl}` : ''),
              }
            }
            const authed = hasStoredAntigravityCredentials(
              isolatedDir,
              config.appDataDir,
              config.authMethod,
              config.apiKeyEnv,
              config.refreshToken,
              config.refreshTokenEnv,
            )
            return {
              kind: 'success',
              text: authed
                ? `Signed in to Google Antigravity (${isolatedDir}). You can now select an Antigravity model.`
                : `Antigravity login command finished. Verify credentials in ${isolatedDir}.`,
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
          text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|models|probe|logout]`,
        }
      },
    })
  })
}
