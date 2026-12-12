import type { Context } from '@deepseek-ai/cordis'
import {
  AcpSessionStore,
  buildAntigravityEnv,
  clearStoredDesktopCredentials,
  ensureBrowserHelperScript,
  hasStoredDesktopCredentials,
  registerDesktopCliAccount,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  syncUserGeminiCustomizations,
  type AntigravityEnvOptions,
  type AntigravityLoginResult,
} from './desktop-auth.js'
import {
  clearStoredHttpCredentials,
  loadPendingHttpOAuthSession,
  loadStoredHttpCredentials,
  type AntigravityHttpAuthManager,
  type ResolvedHttpAuthContext,
} from './http-auth.js'
import type { AntigravityHttpClient, AvailableModelQuota } from './http-client.js'
import { registerHarmonyOsCliAccount } from './http-ui.js'
import {
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  probeAntigravityVersion,
  tryResolveAntigravityPlatform,
  updateAntigravityBinary,
} from './installation.js'
import type { AntigravityModelCatalog } from './llm-catalog.js'
import type { AntigravityAuthMethod, AntigravityPluginConfig } from './types.js'

export {
  AcpSessionStore,
  buildAntigravityEnv,
  ensureBrowserHelperScript,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  syncUserGeminiCustomizations,
}
export type { AntigravityEnvOptions, AntigravityLoginResult }

export function hasStoredAntigravityCredentials(
  isolatedDir: string,
  appDataDir: string,
  authMethod: AntigravityAuthMethod,
  apiKeyEnv?: string,
  refreshTokenOverride?: string,
  refreshTokenEnv?: string,
): boolean {
  if (authMethod === 'gemini-api-key' || authMethod === 'agent-platform') {
    return hasStoredDesktopCredentials(isolatedDir, appDataDir, authMethod, apiKeyEnv)
  }
  if (loadStoredHttpCredentials(isolatedDir)) return true
  if (refreshTokenOverride?.trim()) return true
  const rtEnvName = refreshTokenEnv?.trim() || 'ANTIGRAVITY_REFRESH_TOKEN'
  if (process.env[rtEnvName]?.trim()) return true
  return hasStoredDesktopCredentials(isolatedDir, appDataDir, authMethod, apiKeyEnv)
}

export function clearStoredAntigravityCredentials(isolatedDir: string, appDataDir: string): void {
  clearStoredHttpCredentials(isolatedDir)
  clearStoredDesktopCredentials(isolatedDir, appDataDir)
}

export interface AntigravityHttpIntegration {
  readonly effectiveTransport: 'acp' | 'http'
  readonly authManager: AntigravityHttpAuthManager
  readonly httpClient: AntigravityHttpClient
  readonly catalog: AntigravityModelCatalog
  readonly refreshModels: (signal?: AbortSignal) => Promise<Readonly<Record<string, AvailableModelQuota>>>
  readonly onStateInvalidated?: () => Promise<void> | void
}

export function registerAntigravityCliAccount(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration?: AntigravityHttpIntegration,
): void {
  if (httpIntegration?.effectiveTransport === 'http') {
    registerHarmonyOsCliAccount(ctx, 'dsh-plugin-antigravity', config, isolatedDir, httpIntegration)
    return
  }
  registerDesktopCliAccount(
    ctx,
    'dsh-plugin-antigravity',
    dshHome,
    config,
    isolatedDir,
    httpIntegration?.onStateInvalidated,
  )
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
 * Registers the `/antigravity` slash command (`status` | `login` | `update` | `models` | `probe` | `logout`)
 * when the host mounts `@deepseek-ai/dsh-commands`.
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
      description: 'Manage Google Antigravity status, OAuth sign-in, CLI update, models, and probe (/antigravity status|login|update|models|probe|logout)',
      input: { hint: 'status | login [callback-url | --refresh-token <token>] | update | models | probe [model] | logout' },
      handler: async ({ rawInput }) => {
        const trimmed = rawInput.trim()
        const spaceIdx = trimmed.search(/\s/)
        const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'
        const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

        if (sub === 'status') {
          const spec = tryResolveAntigravityPlatform()
          const bin = findAntigravityBinary({ dshHome, explicitPath: config.binaryPath })
          const cliVersion = !isHttpMode && bin ? await probeAntigravityVersion(bin) : undefined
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
              ? [
                  `- CLI binary: ${bin ?? (spec ? `not installed (autoDownload=${String(config.autoDownload)})` : 'unavailable on this platform')}`,
                  ...(cliVersion ? [`- CLI version: v${cliVersion}`] : []),
                ]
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
                    : 'Run `/antigravity login` to sign in with Google, or sign in directly from the Plugins page.',
                ]
              : isHttpMode
                ? ['', 'Run `/antigravity models` to refresh live account models & quota.']
                : ['', 'Run `/antigravity update` (or use the Plugins page button) to update Antigravity CLI.']),
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'logout') {
          httpIntegration?.authManager.clearCredentials()
          clearStoredAntigravityCredentials(isolatedDir, config.appDataDir)
          await httpIntegration?.onStateInvalidated?.()
          return {
            kind: 'success',
            text: `Cleared Antigravity credentials in ${isolatedDir}.`,
          }
        }

        if (sub === 'update') {
          if (isHttpMode) {
            return {
              kind: 'success',
              text: 'Pure-JS HTTPS mode does not require an Antigravity CLI binary.',
            }
          }
          try {
            const res = await updateAntigravityBinary(dshHome, { explicitPath: config.binaryPath })
            if (res.updated) {
              await httpIntegration?.onStateInvalidated?.()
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
                  `Antigravity login failed${result.errorMessage ? `: ${result.errorMessage}` : ` (exit code ${String(result.exitCode)})`}.` +
                  (observedUrl ? `\nAuth URL: ${observedUrl}` : ''),
              }
            }
            await httpIntegration?.onStateInvalidated?.()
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
          text: `Unknown subcommand "${sub}". Usage: /antigravity [status|login|update|models|probe|logout]`,
        }
      },
    })
  })
}
