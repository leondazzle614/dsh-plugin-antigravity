import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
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
import type { AntigravityModelCatalog } from './llm-catalog.js'
import type { AntigravityPluginConfig } from './types.js'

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

export function hasStoredHarmonyOsCredentials(
  isolatedDir: string,
  config: Pick<AntigravityPluginConfig, 'authMethod' | 'apiKeyEnv' | 'refreshToken' | 'refreshTokenEnv'>,
): boolean {
  if (config.authMethod === 'gemini-api-key') {
    const keyName = config.apiKeyEnv || 'GEMINI_API_KEY'
    return Boolean(process.env[keyName] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
  }
  if (loadStoredHttpCredentials(isolatedDir)) return true
  if (config.refreshToken?.trim()) return true
  const rtEnvName = config.refreshTokenEnv?.trim() || 'ANTIGRAVITY_REFRESH_TOKEN'
  return Boolean(process.env[rtEnvName]?.trim())
}

export interface HarmonyOsHttpIntegration {
  readonly authManager: AntigravityHttpAuthManager
  readonly httpClient: AntigravityHttpClient
  readonly catalog: AntigravityModelCatalog
  readonly refreshModels: (signal?: AbortSignal) => Promise<Readonly<Record<string, AvailableModelQuota>>>
}

type HarmonyOsAccountState =
  | { readonly state: 'unchecked' }
  | { readonly state: 'signed-out' }
  | { readonly state: 'connected'; readonly email?: string; readonly planType?: string }

type HarmonyOsOperation = 'check' | 'sign-in' | 'sign-out'
type HarmonyOsPhase = 'authorizing' | 'signing-out' | 'checking'
type HarmonyOsCommand = 'login' | 'logout'
type HarmonyOsTextKey =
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
  | 'unchecked'
  | 'stepAuthorizing'
  | 'stepSigningOut'
  | 'detailAuthorizing'
  | 'accountNote'
  | 'failed'
  | 'badgeConnected'
  | 'badgeConnecting'
  | 'badgeDisconnected'

const HARMONYOS_DICTIONARIES: CliAccountDictionaries<HarmonyOsTextKey> = {
  en: {
    title: 'Google Antigravity (HarmonyOS)',
    hint: 'Pure-JS HTTPS direct connection to Google Antigravity Cloud Code (no CLI binary required). On HarmonyOS DSH Go, run `/antigravity login` in chat to sign in.',
    connect: 'Sign in with Google',
    check: 'Refresh status',
    signIn: 'Sign in',
    signOut: 'Sign out',
    openAuth: 'Open sign-in page',
    cancel: 'Cancel',
    checked: 'Antigravity status refreshed',
    signedIn: 'Signed in to Google Antigravity',
    signedOut: 'Signed out of Google Antigravity',
    in: 'Connected (Pure-JS HTTPS)',
    out: 'Not signed in',
    unchecked: 'Checking…',
    stepAuthorizing: 'Waiting for Google authorization…',
    stepSigningOut: 'Signing out…',
    detailAuthorizing: 'After approving in your browser, copy the localhost:8085/callback URL and send `/antigravity login <url>` in chat.',
    accountNote: 'Account: {account} ({plan})',
    failed: 'Please run `/antigravity login` in chat to sign in on HarmonyOS, then paste the redirected callback URL.',
    badgeConnected: 'Connected',
    badgeConnecting: 'Connecting',
    badgeDisconnected: 'Not signed in',
  },
  zh: {
    title: 'Google Antigravity（鸿蒙专用版）',
    hint: '纯 JS 直连 Google Antigravity Cloud Code HTTPS（零外部依赖、无需 CLI 二进制）。鸿蒙 DSH Go 建议在对话中发送 `/antigravity login` 完成登录。',
    connect: '登录 Google 账号',
    check: '刷新状态',
    signIn: '登录',
    signOut: '退出登录',
    openAuth: '打开登录页面',
    cancel: '取消',
    checked: '已刷新 Antigravity 状态',
    signedIn: '已登录 Google Antigravity',
    signedOut: '已退出 Antigravity 登录',
    in: '已连接（纯 JS HTTPS）',
    out: '未登录',
    unchecked: '检查中…',
    stepAuthorizing: '等待浏览器完成 Google 授权…',
    stepSigningOut: '正在退出登录…',
    detailAuthorizing: '在浏览器点击允许后，复制地址栏的 http://localhost:8085/callback?... 链接，回到对话发送 `/antigravity login <回调链接>`。',
    accountNote: '账号：{account}（套餐：{plan}）',
    failed: '鸿蒙端请在对话中发送 `/antigravity login` 获取链接，在浏览器授权后将回调链接粘贴回 `/antigravity login <回调链接>`。',
    badgeConnected: '已连接',
    badgeConnecting: '连接中',
    badgeDisconnected: '未登录',
  },
}

export function registerHarmonyOsCliAccount(
  ctx: Context,
  packageName: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration: HarmonyOsHttpIntegration,
): void {
  ctx.inject(['cliAccounts'], (accountCtx) => {
    const checkState = (
      control: CliOperationControl<HarmonyOsAccountState, HarmonyOsPhase, HarmonyOsCommand>,
    ): void => {
      const authed = hasStoredHarmonyOsCredentials(isolatedDir, config)
      if (!authed) {
        control.publish({ state: 'signed-out' })
        return
      }
      const stored = loadStoredHttpCredentials(isolatedDir)
      control.publish({
        state: 'connected',
        ...(stored?.email ? { email: stored.email } : {}),
        ...(stored?.planType ? { planType: stored.planType } : {}),
      })
    }

    const registration: CliAccountRegistration<
      HarmonyOsAccountState,
      HarmonyOsOperation,
      HarmonyOsPhase,
      HarmonyOsCommand,
      HarmonyOsTextKey
    > = {
      name: 'antigravity',
      packageName,
      cli: {
        product: 'Antigravity',
        program: 'antigravity-https',
        executable: 'https://daily-cloudcode-pa.googleapis.com',
      },
      // Pure-JS HTTPS mode has no CLI binary; keep ready()=false so cliAccounts does not inject
      // a synthetic CLI path into systemPrompt runtime context on HarmonyOS.
      prepare: {
        phase: 'checking',
        unprepared: { state: 'signed-out' },
        ready: () => false,
        run: async () => {},
      },
      account: { state: 'unchecked' },
      check: 'check',
      cancellable: ['authorizing'],
      authorizationHosts: ['accounts.google.com'],
      perform: async (kind, control, signal) => {
        if (kind === 'check') {
          checkState(control)
          return
        }
        if (kind === 'sign-out') {
          control.stage('signing-out')
          httpIntegration.authManager.clearCredentials()
          clearStoredHttpCredentials(isolatedDir)
          checkState(control)
          return
        }
        control.stage('authorizing')
        const flow = await httpIntegration.authManager.startLogin(async () => {
          await httpIntegration.refreshModels().catch(() => {})
        })
        control.offer(flow.authUrl)
        const completed = await flow.waitForCallback(signal)
        if (!completed) {
          throw new Error(
            'Complete sign-in in your browser, copy the redirected http://localhost:8085/callback?code=... URL, and send `/antigravity login <callback-url>` in chat.',
          )
        }
        control.stage('checking')
        checkState(control)
      },
      dictionaries: HARMONYOS_DICTIONARIES,
      operations: (text) => [
        { kind: 'check' },
        { kind: 'sign-in', notice: text('signedIn') },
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
            return { phase: 'checking', status: text('unchecked'), buttons: [], notes: [] }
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
          return {
            phase: 'connecting',
            status: op.phase === 'signing-out' ? text('stepSigningOut') : text('stepAuthorizing'),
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
          const notes = view.account.email
            ? [
                {
                  text: text('accountNote', {
                    account: view.account.email,
                    plan: view.account.planType ?? 'Unknown',
                  }),
                },
              ]
            : []
          return {
            phase: 'connected',
            status: text('in'),
            badge: text('badgeConnected'),
            buttons: [
              { label: text('check'), command: { kind: 'start', operation: 'check' } },
              { label: text('signOut'), command: { kind: 'start', operation: 'sign-out' } },
            ],
            notes,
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

    const handle = accountCtx.cliAccounts.register(registration)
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

function formatLoginSuccess(
  resolved: ResolvedHttpAuthContext,
  modelCount: number,
  topModels: readonly string[],
): string {
  return [
    'Signed in to Google Antigravity (HarmonyOS pure-JS HTTPS edition).',
    ...(resolved.email ? [`- Account: ${resolved.email}`] : []),
    `- Project ID: ${resolved.projectId}`,
    ...(resolved.planType ? [`- Plan: ${resolved.planType}`] : []),
    `- Models available: ${modelCount}${topModels.length > 0 ? ` (${topModels.slice(0, 6).join(', ')}${topModels.length > 6 ? ', …' : ''})` : ''}`,
    '',
    'You can now select an Antigravity model directly in DSH Go.',
  ].join('\n')
}

export function registerHarmonyOsSlashCommand(
  ctx: Context,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration: HarmonyOsHttpIntegration,
): void {
  ;(ctx as unknown as {
    inject: (
      deps: readonly string[],
      callback: (cmdCtx: Context & { commands: HostCommandRegistry }) => void,
    ) => void
  }).inject(['commands'], (cmdCtx) => {
    const dispatch = async (rawInput: string): Promise<HostCommandResult> => {
        const trimmed = rawInput.trim()
        const spaceIdx = trimmed.search(/\s/)
        let sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'
        let arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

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
        } else if (
          /(?:^|[\s"'`<(:=：])(?:4\/0|4%2[fF]0)[A-Za-z0-9._~%+/@-]{8,}/.test(trimmed) ||
          /https?:\/\/(?:antigravity\.google\/oauth-callback|localhost(?::\d+)?\/|127\.0\.0\.1(?::\d+)?\/)/i.test(trimmed) ||
          /(?:^|[?&])code=/.test(trimmed)
        ) {
          // User pasted a `4/0...` auth code (or official callback URL / prompt text) directly after `/antigravity`
          sub = 'login'
          arg = trimmed
        }

        if (sub === 'status') {
          const stored = loadStoredHttpCredentials(isolatedDir)
          const authed = hasStoredHarmonyOsCredentials(isolatedDir, config)
          const pending = loadPendingHttpOAuthSession(isolatedDir)
          const modelCount = httpIntegration.catalog.list().length
          const lines = [
            `Google Antigravity HarmonyOS Edition (${config.providerId})`,
            `- Host platform: ${process.platform}/${process.arch}`,
            '- Transport: http (pure-JS direct Cloud Code HTTPS — zero binary, zero npm runtime deps)',
            `- Auth method: ${config.authMethod}`,
            ...(stored?.email ? [`- Google account: ${stored.email}`] : []),
            ...(stored?.projectId ? [`- Cloud Code project: ${stored.projectId}`] : []),
            ...(stored?.planType ? [`- Plan tier: ${stored.planType}`] : []),
            `- Advertised models: ${modelCount}`,
            `- Isolated dir: ${isolatedDir}`,
            `- Credentials: ${authed ? 'signed in' : pending ? 'awaiting OAuth callback' : 'not signed in'}`,
            '',
            authed
              ? 'Run `/antigravity models` to refresh live models & quota, or `/antigravity probe` to diagnose connectivity.'
              : 'Run `/antigravity login` to get a Google sign-in link, or `/antigravity login --refresh-token <token>`.',
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'logout') {
          httpIntegration.authManager.clearCredentials()
          clearStoredHttpCredentials(isolatedDir)
          return { kind: 'success', text: `Cleared Antigravity credentials in ${isolatedDir}.` }
        }

        if (sub === 'probe') {
          const wantsLastOnly = arg === '--last' || arg.toLowerCase() === 'last'
          const explicitModel = wantsLastOnly ? '' : arg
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
                text: 'No failed chat request captured yet in this session. Send a chat message first, then run `/antigravity probe --last`.',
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
          try {
            const quotaByModel = await httpIntegration.refreshModels()
            const stored = loadStoredHttpCredentials(isolatedDir)
            const models = [...httpIntegration.catalog.list()].sort((a, b) => {
              const qa = quotaByModel[a.id]?.remainingFraction ?? -1
              const qb = quotaByModel[b.id]?.remainingFraction ?? -1
              return qb - qa
            })
            const lines = [
              `Google Antigravity available models (${models.length}${stored?.planType ? `, plan: ${stored.planType}` : ''}):`,
              ...models.map((m) => {
                const q = quotaByModel[m.id]
                const parts: string[] = []
                if (typeof q?.remainingFraction === 'number') {
                  parts.push(`quota: ${Math.round(q.remainingFraction * 100)}%`)
                }
                if (q?.resetTime) parts.push(`reset: ${q.resetTime}`)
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

        if (sub === 'login') {
          const refreshMatch = /^(?:--refresh-token|-r)\s+(.+)$/i.exec(arg)
          if (refreshMatch) {
            try {
              const resolved = await httpIntegration.authManager.loginWithRefreshToken(refreshMatch[1]!)
              await httpIntegration.refreshModels().catch(() => {})
              const models = httpIntegration.catalog.list()
              return { kind: 'success', text: formatLoginSuccess(resolved, models.length, models.map((m) => m.id)) }
            } catch (error) {
              return {
                kind: 'error',
                text: `Antigravity refresh_token login failed: ${error instanceof Error ? error.message : String(error)}`,
              }
            }
          }

          if (arg.length > 0) {
            try {
              const resolved = await httpIntegration.authManager.completeLoginFromInput(arg)
              await httpIntegration.refreshModels().catch(() => {})
              const models = httpIntegration.catalog.list()
              return { kind: 'success', text: formatLoginSuccess(resolved, models.length, models.map((m) => m.id)) }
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
              'Google Antigravity 鸿蒙专用版 OAuth 登录（纯 JS HTTPS，无需 CLI 二进制）：',
              '',
              ...(flow.localStartUrl
                ? [
                    '【推荐】直接点击下方短链接打开授权页：',
                    flow.localStartUrl,
                    '',
                    '【备用】或整段复制下方代码块里的完整链接到浏览器打开：',
                  ]
                : [
                    '1. 请整段复制下方代码块里的完整链接，直接粘贴到浏览器地址栏打开：',
                  ]),
              '```text',
              flow.authUrl,
              '```',
              '',
              flow.loopbackListening
                ? '2. 授权完成后若提示「登录成功」即自动完成；否则复制页面中的 `4/0...` 授权码或回调链接发送：'
                : '2. 点击 Google 页面上的「允许 / 确定」后，页面会自动跳转到 Google Antigravity 官方验证页（「将此代码粘贴到您的程序中以完成身份验证」），点击复制按钮复制 `4/0...` 开头的授权码，回到这里发送：',
              '/antigravity-code <粘贴 4/0... 授权码>（或直接发送 /antigravity <粘贴 4/0... 授权码>）',
              '',
              '（如已有 refresh_token，也可直接发送：/antigravity login --refresh-token <token>）',
            ]
            return { kind: 'success', text: lines.join('\n') }
          } catch (error) {
            return {
              kind: 'error',
              text: `Failed to start Antigravity OAuth login: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }

        return {
          kind: 'error',
          text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|models|probe|logout]`,
        }
    }

    const registerCmd = (def: Parameters<HostCommandRegistry['register']>[0]): void => {
      if (typeof cmdCtx.effect === 'function') {
        cmdCtx.effect(() => cmdCtx.commands.register(def), `antigravity-harmonyos: /${def.name}`)
      } else {
        cmdCtx.commands.register(def)
      }
    }

    registerCmd({
      name: 'antigravity',
      description: 'Manage Google Antigravity (HarmonyOS edition): status, login, models, probe, logout',
      input: { hint: 'status | login [callback-url | --refresh-token <token>] | models | probe [model | --last] | logout' },
      handler: ({ rawInput }) => dispatch(rawInput),
    })
    registerCmd({
      name: 'antigravity-status',
      description: 'Check Google Antigravity sign-in status (HarmonyOS pure-JS HTTPS)',
      handler: () => dispatch('status'),
    })
    registerCmd({
      name: 'antigravity-login',
      description: 'Start Google Antigravity OAuth login and get clickable sign-in link',
      handler: () => dispatch('login'),
    })
    registerCmd({
      name: 'antigravity-code',
      description: 'Complete Google Antigravity login by pasting the 4/0... auth code or callback URL',
      input: { hint: '<粘贴 4/0... 授权码或回调链接>' },
      handler: ({ rawInput }) => dispatch(`login ${rawInput}`),
    })
    registerCmd({
      name: 'antigravity-logout',
      description: 'Sign out of Google Antigravity and clear stored OAuth credentials',
      handler: () => dispatch('logout'),
    })
    registerCmd({
      name: 'antigravity-models',
      description: 'Refresh live Google Antigravity models and remaining quota',
      handler: () => dispatch('models'),
    })
    registerCmd({
      name: 'antigravity-probe',
      description: 'Diagnose Google Antigravity Cloud Code HTTPS endpoints and last failure',
      handler: () => dispatch('probe'),
    })
  })
}
