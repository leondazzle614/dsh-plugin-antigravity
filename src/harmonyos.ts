import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import {
  AntigravityHttpAuthManager,
  buildAntigravityAuthorizationUrl,
  clearStoredHttpCredentials,
  loadStoredHttpCredentials,
  parseOAuthCallbackInput,
  type ResolvedHttpAuthContext,
  type StoredHttpOAuthCredentials,
} from './http-auth.js'
import {
  AntigravityHttpClient,
  buildGeminiInnerRequest,
  hasFixedTierVariant,
  neutralizeAntigravitySystemText,
  parseAntigravitySseToStreamChunks,
  relocateSystemInstructionToContents,
  type AvailableModelQuota,
} from './http-client.js'
import { cleanAntigravityToolSchema } from './http-schema.js'
import {
  hasStoredHarmonyOsCredentials,
  registerHarmonyOsCliAccount,
  registerHarmonyOsSlashCommand,
  resolveIsolatedGeminiDir,
  type HarmonyOsHttpIntegration,
} from './http-ui.js'
import { AntigravityLlmAdapter, AntigravityModelCatalog } from './llm-catalog.js'
import {
  DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  type AntigravityPluginConfig,
  type AttachmentReader,
} from './types.js'

export const name = 'dsh-plugin-antigravity-harmonyos'

export const inject = ['llm'] as const

export const Config = z.object({
  providerId: z.string().default('antigravity').description('Provider route ID shown in DSH Go model selectors'),
  displayName: z.string().default('Antigravity').description('Human-readable provider name in DSH Go UI'),
  instanceId: z.string().default('default').description('Instance key hashed to isolate credentials under $DSH_HOME'),
  geminiDir: z.string().description('Optional explicit credential directory override'),
  authMethod: z
    .union(['oauth-personal', 'oauth-business', 'gemini-api-key'])
    .default('oauth-personal')
    .description('Authentication mechanism (Google OAuth PKCE or gemini-api-key)'),
  apiKeyEnv: z.string().description('Environment variable containing GEMINI_API_KEY when authMethod=gemini-api-key'),
  cloudCodeBaseUrls: z.array(z.string()).description('Optional override for Google Antigravity Cloud Code HTTPS endpoints'),
  userAgentVersion: z.string().description('Optional Antigravity User-Agent version (e.g. 2.23.0)'),
  oauthClientSecret: z.string().description('Optional Google OAuth client_secret override'),
  refreshToken: z.string().description('Optional Google Antigravity refresh_token for non-interactive sign-in'),
  refreshTokenEnv: z.string().description('Environment variable containing refresh_token (default: ANTIGRAVITY_REFRESH_TOKEN)'),
  projectId: z.string().description('Optional explicit Google Cloud Code project ID override'),
  defaultModel: z.string().default('gemini-3.1-pro-high').description('Initial Antigravity model ID before live discovery'),
  systemPromptAppend: z.string().description('Optional extra instructions appended to HTTPS requests'),
})

const MODEL_REFRESH_COOLDOWN_MS = 60_000

export function apply(ctx: Context, rawConfig: Partial<AntigravityPluginConfig>): void {
  const config: AntigravityPluginConfig = {
    providerId: rawConfig.providerId || 'antigravity',
    displayName: rawConfig.displayName || 'Antigravity',
    instanceId: rawConfig.instanceId || 'default',
    transport: 'http',
    geminiDir: rawConfig.geminiDir,
    appDataDir: rawConfig.appDataDir || 'antigravity',
    autoDownload: false,
    linkUserSkills: false,
    authMethod: rawConfig.authMethod ?? 'oauth-personal',
    apiKeyEnv: rawConfig.apiKeyEnv,
    cloudCodeBaseUrls: rawConfig.cloudCodeBaseUrls,
    userAgentVersion: rawConfig.userAgentVersion,
    oauthClientSecret: rawConfig.oauthClientSecret,
    refreshToken: rawConfig.refreshToken,
    refreshTokenEnv: rawConfig.refreshTokenEnv,
    projectId: rawConfig.projectId,
    disableTelemetry: true,
    defaultModel: rawConfig.defaultModel || 'gemini-3.1-pro-high',
    systemPromptAppend: rawConfig.systemPromptAppend,
  }

  const dshHome = resolveDshHome()
  const isolatedDir = resolveIsolatedGeminiDir(dshHome, config.instanceId, config.geminiDir)

  const catalog = new AntigravityModelCatalog(
    rawConfig.defaultModel || undefined,
    DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  )

  const authManager = new AntigravityHttpAuthManager({
    isolatedDir,
    clientSecret: config.oauthClientSecret,
    userAgentVersion: config.userAgentVersion,
    baseUrls: config.cloudCodeBaseUrls,
    explicitProjectId: config.projectId,
    refreshTokenOverride: config.refreshToken,
    refreshTokenEnv: config.refreshTokenEnv,
  })

  const resolveAttachments = (): AttachmentReader | undefined =>
    (ctx.get as (serviceName: string) => AttachmentReader | undefined)('attachments')

  const httpClient = new AntigravityHttpClient({
    config,
    authManager,
    resolveAttachments,
  })

  let refreshInFlight: Promise<Readonly<Record<string, AvailableModelQuota>>> | undefined
  let lastRefreshCompletedAt = 0

  const refreshModels = async (signal?: AbortSignal): Promise<Readonly<Record<string, AvailableModelQuota>>> => {
    if (refreshInFlight) return refreshInFlight
    const task = (async () => {
      const discovered = await httpClient.fetchAvailableModels(signal)
      lastRefreshCompletedAt = Date.now()
      if (catalog.updateFromDescriptors(discovered.models)) {
        ctx.emit('llm/models-updated', config.providerId)
      }
      return discovered.quotaByModel
    })()
    refreshInFlight = task
    try {
      return await task
    } finally {
      if (refreshInFlight === task) refreshInFlight = undefined
    }
  }

  const triggerBackgroundRefresh = (): void => {
    if (refreshInFlight) return
    if (Date.now() - lastRefreshCompletedAt < MODEL_REFRESH_COOLDOWN_MS) return
    void refreshModels().catch(() => {})
  }

  const adapter = new AntigravityLlmAdapter(config, catalog, {
    effectiveTransport: 'http',
    httpClient,
    hasHttpCredentials: () =>
      authManager.hasCredentials() || config.authMethod === 'gemini-api-key',
    triggerModelRefresh: triggerBackgroundRefresh,
  })

  ctx.effect(
    () => ctx.llm.registerAdapter([config.providerId], adapter),
    `antigravity-harmonyos: LlmAdapter(${config.providerId})`,
  )
  ctx.effect(
    () => () => {
      authManager.stopLoopbackServer()
    },
    'antigravity-harmonyos: stop OAuth listener',
  )

  if (authManager.hasCredentials()) {
    triggerBackgroundRefresh()
  }

  const integration: HarmonyOsHttpIntegration = {
    authManager,
    httpClient,
    catalog,
    refreshModels,
  }

  registerHarmonyOsCliAccount(ctx, name, config, isolatedDir, integration)
  registerHarmonyOsSlashCommand(ctx, config, isolatedDir, integration)
}

export {
  AntigravityHttpAuthManager,
  AntigravityHttpClient,
  AntigravityLlmAdapter,
  AntigravityModelCatalog,
  DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  buildAntigravityAuthorizationUrl,
  buildGeminiInnerRequest,
  cleanAntigravityToolSchema,
  clearStoredHttpCredentials,
  hasFixedTierVariant,
  hasStoredHarmonyOsCredentials,
  loadStoredHttpCredentials,
  neutralizeAntigravitySystemText,
  parseAntigravitySseToStreamChunks,
  parseOAuthCallbackInput,
  relocateSystemInstructionToContents,
  resolveIsolatedGeminiDir,
}
export type {
  AntigravityPluginConfig,
  AvailableModelQuota,
  ResolvedHttpAuthContext,
  StoredHttpOAuthCredentials,
}

export default {
  name,
  inject,
  Config,
  apply,
}
