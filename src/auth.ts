import type { Context } from '@deepseek-ai/cordis'
import {
  AcpSessionStore,
  DesktopLoginSessionManager,
  buildAntigravityEnv,
  clearStoredDesktopCredentials,
  ensureBrowserHelperScript,
  hasStoredDesktopCredentials,
  openUrlInSystemBrowser,
  probeAntigravityAuthStatus,
  registerDesktopCliAccount,
  registerDesktopSlashCommand,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  runAntigravityLogout,
  syncUserGeminiCustomizations,
  type AntigravityEnvOptions,
  type AntigravityLoginResult,
} from './desktop-auth.js'
import {
  clearStoredHttpCredentials,
  loadStoredHttpCredentials,
  type AntigravityHttpAuthManager,
} from './http-auth.js'
import type { AntigravityHttpClient, AvailableModelQuota } from './http-client.js'
import { registerHarmonyOsCliAccount, registerHarmonyOsSlashCommand } from './http-ui.js'
import type { AntigravityModelCatalog } from './llm-catalog.js'
import type { AntigravityAuthMethod, AntigravityPluginConfig } from './types.js'

export {
  AcpSessionStore,
  DesktopLoginSessionManager,
  buildAntigravityEnv,
  ensureBrowserHelperScript,
  openUrlInSystemBrowser,
  probeAntigravityAuthStatus,
  resolveIsolatedGeminiDir,
  runAntigravityLogin,
  runAntigravityLogout,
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

/**
 * Registers the `/antigravity` and shortcut slash commands (`/antigravity-status`,
 * `/antigravity-login`, `/antigravity-code`, `/antigravity-logout`, `/antigravity-models`,
 * plus `/antigravity-update` in ACP mode or `/antigravity-probe` in HTTP mode).
 */
export function registerAntigravitySlashCommand(
  ctx: Context,
  dshHome: string,
  config: AntigravityPluginConfig,
  isolatedDir: string,
  httpIntegration?: AntigravityHttpIntegration,
): void {
  if (httpIntegration?.effectiveTransport === 'http') {
    registerHarmonyOsSlashCommand(ctx, config, isolatedDir, httpIntegration)
    return
  }
  if (!httpIntegration) {
    throw new Error('Antigravity catalog integration is required to register slash commands')
  }
  registerDesktopSlashCommand(
    ctx,
    dshHome,
    config,
    isolatedDir,
    httpIntegration.catalog,
    httpIntegration.onStateInvalidated,
  )
}
