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
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  managedCurrentBinaryPath,
  tryResolveAntigravityPlatform,
} from './installation.js'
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

export function clearStoredAntigravityCredentials(isolatedDir: string, appDataDir: string): void {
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

export function registerAntigravityCliAccount(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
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

    const checkState = (control: CliOperationControl<AntigravityAccountState, AntigravityPhase, AntigravityCommand>): void => {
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
        program: process.platform === 'win32' ? 'agy' : 'antigravity',
        executable: resolvedBin(),
      },
      // Keep `prepare` non-downloading so passive page-load checks stay instant & offline-safe;
      // actual CLI download runs explicitly when the user starts `sign-in` or runs a turn.
      prepare: {
        phase: 'checking',
        unprepared: { state: 'not-installed' },
        ready: () => findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined,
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
          clearStoredAntigravityCredentials(isolatedDir, config.appDataDir)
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

    const initiallyInstalled = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath }) !== undefined
    const handle = accountCtx.cliAccounts.register({
      ...registration,
      account: initiallyInstalled ? { state: 'unchecked' } : { state: 'not-installed' },
    })
    if (initiallyInstalled) {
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

/**
 * Registers the `/antigravity` slash command (`status` | `login` | `logout`) when the host
 * mounts `@deepseek-ai/dsh-commands`. This provides first-class sign-in and diagnostics
 * inside chat on all DSH versions, including Desktop `0.2.2-rc.5` where `cliAccounts` is absent.
 */
export function registerAntigravitySlashCommand(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
): void {
  ;(ctx as unknown as {
    inject: (
      deps: readonly string[],
      callback: (cmdCtx: Context & { commands: HostCommandRegistry }) => void,
    ) => void
  }).inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register({
      name: 'antigravity',
      description: 'Manage Google Antigravity CLI status and sign-in (/antigravity status|login|logout)',
      input: { hint: 'status | login | logout' },
      handler: async ({ rawInput }) => {
        const sub = rawInput.trim().toLowerCase() || 'status'
        if (sub === 'status') {
          const spec = tryResolveAntigravityPlatform()
          const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
          const authed = hasStoredAntigravityCredentials(
            isolatedDir,
            config.appDataDir,
            config.authMethod,
            config.apiKeyEnv,
          )
          const lines = [
            `Google Antigravity (${config.providerId})`,
            `- Host platform: ${process.platform}/${process.arch}${spec === undefined && !bin ? ' (no native Antigravity CLI binary; use a connected macOS/Windows/Linux host)' : ''}`,
            `- Auth method: ${config.authMethod}`,
            `- CLI binary: ${bin ?? `not installed (autoDownload=${String(config.autoDownload)})`}`,
            `- Isolated GEMINI_HOME: ${isolatedDir}`,
            `- Credentials: ${authed ? 'signed in' : 'not signed in'}`,
            ...(!authed && (spec !== undefined || bin !== undefined)
              ? ['', 'Run `/antigravity login` to sign in with Google.']
              : []),
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'logout') {
          clearStoredAntigravityCredentials(isolatedDir, config.appDataDir)
          return {
            kind: 'success',
            text: `Cleared Antigravity credentials in ${isolatedDir}.`,
          }
        }

        if (sub === 'login') {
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
          text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|logout]`,
        }
      },
    })
  })
}
