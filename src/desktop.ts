import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { AgyAcpConnection, type AgyClientCallbacks, type AgySpawnOptions } from './acp-client.js'
import { AgyAcpAgentController, type AntigravityDriverDeps } from './acp-agent-driver.js'
import {
  AcpSessionStore,
  DesktopLoginSessionManager,
  buildAntigravityEnv,
  clearStoredDesktopCredentials,
  hasStoredDesktopCredentials,
  openUrlInSystemBrowser,
  probeAntigravityAuthStatus,
  registerDesktopCliAccount,
  registerDesktopSlashCommand,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  runAntigravityLogout,
  syncUserGeminiCustomizations,
} from './desktop-auth.js'
import {
  checkAntigravityUpdate,
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  probeAntigravityVersion,
  updateAntigravityBinary,
} from './installation.js'
import { AntigravityLlmAdapter, AntigravityModelCatalog } from './llm-catalog.js'
import { AntigravityAgentRouter, AntigravityRouterFactory } from './router-factory.js'
import {
  DEFAULT_ANTIGRAVITY_MODELS,
  type AntigravityPluginConfig,
} from './types.js'

export const name = 'dsh-plugin-antigravity-desktop'

export const inject = [
  'agents',
  'sessions',
  'llm',
  'sessionProjections',
] as const

export const Config = z.object({
  providerId: z.string().default('antigravity').description('Provider route ID shown in DSH Desktop model selectors'),
  displayName: z.string().default('Antigravity').description('Human-readable provider name in DSH Desktop UI'),
  instanceId: z.string().default('default').description('Instance key hashed to isolate GEMINI_HOME under $DSH_HOME'),
  binaryPath: z.string().description('Optional explicit path to the antigravity / agy binary'),
  geminiDir: z.string().description('Optional explicit GEMINI_HOME override instead of $DSH_HOME isolation'),
  appDataDir: z.string().default('antigravity').description('--app-data-dir flag passed to antigravity acp'),
  autoDownload: z.boolean().default(true).description('Download the official Antigravity CLI automatically if missing'),
  linkUserSkills: z.boolean().default(true).description('Symlink ~/.gemini skills, AGENTS.md, GEMINI.md, and mcp_config.json into isolated GEMINI_HOME'),
  authMethod: z
    .union(['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'])
    .default('oauth-personal')
    .description('Authentication mechanism passed to antigravity acp'),
  apiKeyEnv: z.string().description('Environment variable containing GEMINI_API_KEY when authMethod=gemini-api-key'),
  disableTelemetry: z.boolean().default(true).description('Pass --disable-telemetry to antigravity acp'),
  defaultModel: z.string().default('gemini-4-hydrogen').description('Initial Antigravity model ID before live ACP discovery'),
  systemPromptAppend: z.string().description('Optional extra instructions appended via ACP _meta.antigravity.systemPrompt.append'),
})

export function apply(ctx: Context, rawConfig: Partial<AntigravityPluginConfig>): void {
  const config: AntigravityPluginConfig = {
    providerId: rawConfig.providerId || 'antigravity',
    displayName: rawConfig.displayName || 'Antigravity',
    instanceId: rawConfig.instanceId || 'default',
    transport: 'acp',
    binaryPath: rawConfig.binaryPath,
    geminiDir: rawConfig.geminiDir,
    appDataDir: rawConfig.appDataDir || 'antigravity',
    autoDownload: rawConfig.autoDownload ?? true,
    linkUserSkills: rawConfig.linkUserSkills ?? true,
    authMethod: rawConfig.authMethod ?? 'oauth-personal',
    apiKeyEnv: rawConfig.apiKeyEnv,
    disableTelemetry: rawConfig.disableTelemetry ?? true,
    defaultModel: rawConfig.defaultModel || 'gemini-4-hydrogen',
    systemPromptAppend: rawConfig.systemPromptAppend,
  }

  const dshHome = resolveDshHome()
  const isolatedDir = resolveIsolatedGeminiDir(dshHome, config.instanceId, config.geminiDir)
  if (config.linkUserSkills) {
    syncUserGeminiCustomizations(isolatedDir)
  }

  const catalog = new AntigravityModelCatalog(config.defaultModel, DEFAULT_ANTIGRAVITY_MODELS)
  const adapter = new AntigravityLlmAdapter(config, catalog, {
    effectiveTransport: 'acp',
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
    `antigravity-desktop: LlmAdapter(${config.providerId})`,
  )
  ctx.effect(
    () => () => router.disposeAll(),
    'antigravity-desktop: dispose ACP controllers',
  )

  const invalidateControllers = (): Promise<void> => router.resetConnections()

  router.attachToHost()
  registerDesktopCliAccount(ctx, name, dshHome, config, isolatedDir, invalidateControllers)
  registerDesktopSlashCommand(ctx, dshHome, config, isolatedDir, catalog, invalidateControllers)
}

export {
  AgyAcpConnection,
  AgyAcpAgentController,
  AntigravityAgentRouter,
  AntigravityLlmAdapter,
  AntigravityModelCatalog,
  AntigravityRouterFactory,
  AcpSessionStore,
  DEFAULT_ANTIGRAVITY_MODELS,
  DesktopLoginSessionManager,
  buildAntigravityEnv,
  checkAntigravityUpdate,
  clearStoredDesktopCredentials,
  ensureAntigravityBinary,
  findAntigravityBinary,
  hasStoredDesktopCredentials,
  installAntigravityBinary,
  openUrlInSystemBrowser,
  probeAntigravityAuthStatus,
  probeAntigravityVersion,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  runAntigravityLogout,
  syncUserGeminiCustomizations,
  updateAntigravityBinary,
}
export type {
  AgyClientCallbacks,
  AgySpawnOptions,
  AntigravityDriverDeps,
  AntigravityPluginConfig,
}

export default {
  name,
  inject,
  Config,
  apply,
}
