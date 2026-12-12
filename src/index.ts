import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { AgyAcpConnection, type AgyClientCallbacks, type AgySpawnOptions } from './acp-client.js'
import { AgyAcpAgentController, type AntigravityDriverDeps } from './acp-agent-driver.js'
import {
  AcpSessionStore,
  registerAntigravityCliAccount,
  registerAntigravitySlashCommand,
  resolveIsolatedGeminiDir,
  syncUserGeminiCustomizations,
  type AntigravityHttpIntegration,
} from './auth.js'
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
  checkAntigravityUpdate,
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  probeAntigravityVersion,
  resolveEffectiveTransport,
  updateAntigravityBinary,
} from './installation.js'
import { AntigravityLlmAdapter, AntigravityModelCatalog } from './llm-catalog.js'
import { AntigravityAgentRouter, AntigravityRouterFactory } from './router-factory.js'
import {
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  type AntigravityPluginConfig,
  type AntigravityTransportMode,
  type AttachmentReader,
} from './types.js'

export const name = 'dsh-plugin-antigravity'

export const inject = [
  'agents',
  'sessions',
  'llm',
  'sessionProjections',
] as const

export const Config = z.object({
  providerId: z.string().default('antigravity').description('Provider route ID shown in DSH model selectors'),
  displayName: z.string().default('Antigravity').description('Human-readable provider name in DSH UI'),
  instanceId: z.string().default('default').description('Instance key hashed to isolate GEMINI_HOME under $DSH_HOME'),
  transport: z
    .union(['auto', 'acp', 'http'])
    .default('auto')
    .description('Transport mode: auto (native ACP on desktop, pure-JS HTTPS Cloud Code on openharmony/mobile), acp, or http'),
  binaryPath: z.string().description('Optional explicit path to the antigravity / agy binary'),
  geminiDir: z.string().description('Optional explicit GEMINI_HOME override instead of $DSH_HOME isolation'),
  appDataDir: z.string().default('antigravity').description('--app-data-dir flag passed to antigravity acp'),
  autoDownload: z.boolean().default(true).description('Download the official Antigravity CLI automatically if missing (ACP mode)'),
  linkUserSkills: z.boolean().default(true).description('Symlink ~/.gemini skills, AGENTS.md, GEMINI.md, and mcp_config.json into isolated GEMINI_HOME'),
  authMethod: z
    .union(['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'])
    .default('oauth-personal')
    .description('Authentication mechanism (Google OAuth or gemini-api-key)'),
  apiKeyEnv: z.string().description('Environment variable containing GEMINI_API_KEY when authMethod=gemini-api-key'),
  cloudCodeBaseUrls: z.array(z.string()).description('Optional override for Google Antigravity Cloud Code HTTPS endpoints'),
  userAgentVersion: z.string().description('Optional Antigravity User-Agent version (e.g. 2.23.0) for pure-JS HTTPS mode'),
  oauthClientSecret: z.string().description('Optional Google OAuth client_secret override for pure-JS HTTPS mode'),
  refreshToken: z.string().description('Optional Google Antigravity refresh_token for non-interactive pure-JS HTTPS sign-in'),
  refreshTokenEnv: z.string().description('Environment variable containing Google Antigravity refresh_token (default: ANTIGRAVITY_REFRESH_TOKEN)'),
  projectId: z.string().description('Optional explicit Google Cloud Code project ID override for pure-JS HTTPS mode'),
  disableTelemetry: z.boolean().default(true).description('Pass --disable-telemetry to antigravity acp'),
  defaultModel: z.string().default('gemini-4-hydrogen').description('Initial Antigravity model ID before live discovery'),
  systemPromptAppend: z.string().description('Optional extra instructions appended to ACP or HTTPS requests'),
  maxParallelToolCalls: z.natural().min(1).description('Deprecated legacy option (core agent-loop now manages its own config)'),
  agents: z.array(z.any()).description('Deprecated legacy option (core agent-loop now manages startup agents)'),
})

export type ResolvedAntigravityConfig = AntigravityPluginConfig

const MODEL_REFRESH_COOLDOWN_MS = 60_000

export function apply(ctx: Context, rawConfig: Partial<AntigravityPluginConfig>): void {
  const config: AntigravityPluginConfig = {
    providerId: rawConfig.providerId || 'antigravity',
    displayName: rawConfig.displayName || 'Antigravity',
    instanceId: rawConfig.instanceId || 'default',
    transport: rawConfig.transport ?? 'auto',
    binaryPath: rawConfig.binaryPath,
    geminiDir: rawConfig.geminiDir,
    appDataDir: rawConfig.appDataDir || 'antigravity',
    autoDownload: rawConfig.autoDownload ?? true,
    linkUserSkills: rawConfig.linkUserSkills ?? true,
    authMethod: rawConfig.authMethod ?? 'oauth-personal',
    apiKeyEnv: rawConfig.apiKeyEnv,
    cloudCodeBaseUrls: rawConfig.cloudCodeBaseUrls,
    userAgentVersion: rawConfig.userAgentVersion,
    oauthClientSecret: rawConfig.oauthClientSecret,
    refreshToken: rawConfig.refreshToken,
    refreshTokenEnv: rawConfig.refreshTokenEnv,
    projectId: rawConfig.projectId,
    disableTelemetry: rawConfig.disableTelemetry ?? true,
    defaultModel: rawConfig.defaultModel || 'gemini-4-hydrogen',
    systemPromptAppend: rawConfig.systemPromptAppend,
    maxParallelToolCalls: rawConfig.maxParallelToolCalls,
    agents: rawConfig.agents,
  }

  const dshHome = resolveDshHome()
  const isolatedDir = resolveIsolatedGeminiDir(dshHome, config.instanceId, config.geminiDir)
  if (config.linkUserSkills) {
    syncUserGeminiCustomizations(isolatedDir)
  }

  const effectiveTransport = resolveEffectiveTransport({
    transport: config.transport,
    dshHome,
    explicitPath: config.binaryPath,
  })

  const isHttpMode = effectiveTransport === 'http'
  const seedDefaultModel =
    isHttpMode && (!rawConfig.defaultModel || rawConfig.defaultModel === 'gemini-4-hydrogen')
      ? undefined
      : config.defaultModel

  const catalog = new AntigravityModelCatalog(
    seedDefaultModel,
    isHttpMode ? DEFAULT_HTTP_ANTIGRAVITY_MODELS : DEFAULT_ANTIGRAVITY_MODELS,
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
    (ctx.get as (name: string) => AttachmentReader | undefined)('attachments')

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
    void refreshModels().catch(() => {
      // Passive catalog refresh is best-effort; explicit `/antigravity models` surfaces errors.
    })
  }

  const adapter = new AntigravityLlmAdapter(config, catalog, {
    effectiveTransport,
    httpClient,
    hasHttpCredentials: () =>
      authManager.hasCredentials() || config.authMethod === 'gemini-api-key',
    triggerModelRefresh: triggerBackgroundRefresh,
  })

  const sessionStore = new AcpSessionStore(isolatedDir)
  const deps: AntigravityDriverDeps = {
    ctx,
    config,
    dshHome,
    isolatedDir,
    catalog,
    sessionStore,
  }

  const router = new AntigravityAgentRouter(ctx, config, deps)

  ctx.effect(
    () => ctx.llm.registerAdapter([config.providerId], adapter),
    `antigravity: LlmAdapter(${config.providerId})`,
  )
  ctx.effect(
    () => () => {
      authManager.stopLoopbackServer()
      return router.disposeAll()
    },
    'antigravity: dispose controllers & OAuth listener',
  )

  if (effectiveTransport === 'acp') {
    router.attachToHost()
  } else if (authManager.hasCredentials()) {
    triggerBackgroundRefresh()
  }

  const httpIntegration: AntigravityHttpIntegration = {
    effectiveTransport,
    authManager,
    httpClient,
    catalog,
    refreshModels,
    onStateInvalidated: () => router.resetConnections(),
  }

  registerAntigravityCliAccount(ctx, dshHome, config, isolatedDir, httpIntegration)
  registerAntigravitySlashCommand(ctx, dshHome, config, isolatedDir, httpIntegration)
}

export {
  AgyAcpConnection,
  AgyAcpAgentController,
  AntigravityAgentRouter,
  AntigravityHttpAuthManager,
  AntigravityHttpClient,
  AntigravityLlmAdapter,
  AntigravityModelCatalog,
  AntigravityRouterFactory,
  AcpSessionStore,
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  buildAntigravityAuthorizationUrl,
  buildGeminiInnerRequest,
  checkAntigravityUpdate,
  cleanAntigravityToolSchema,
  clearStoredHttpCredentials,
  ensureAntigravityBinary,
  findAntigravityBinary,
  hasFixedTierVariant,
  installAntigravityBinary,
  loadStoredHttpCredentials,
  neutralizeAntigravitySystemText,
  parseAntigravitySseToStreamChunks,
  parseOAuthCallbackInput,
  probeAntigravityVersion,
  relocateSystemInstructionToContents,
  resolveEffectiveTransport,
  resolveIsolatedGeminiDir,
  syncUserGeminiCustomizations,
  updateAntigravityBinary,
}
export type {
  AgyClientCallbacks,
  AgySpawnOptions,
  AntigravityDriverDeps,
  AntigravityPluginConfig,
  AntigravityTransportMode,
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
