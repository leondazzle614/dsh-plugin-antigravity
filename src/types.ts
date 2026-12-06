import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

export type AntigravityAuthMethod =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'

export type AntigravityTransportMode = 'auto' | 'acp' | 'http'

export interface AntigravityReasoningEffortDescriptor {
  readonly id: ReasoningEffortId
  readonly name: string
  readonly description?: string
}

export interface AntigravityModelDescriptor {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly defaultMaxTokens?: number
  readonly supportsImages?: boolean
  readonly efforts: readonly AntigravityReasoningEffortDescriptor[]
  readonly defaultEffort?: ReasoningEffortId
}

export interface AntigravityPluginConfig {
  /** Provider id shown in DSH model catalog & selected via agent.model.select(). */
  providerId: string
  /** Display label for the provider group in DSH UI. */
  displayName: string
  /** Logical instance id hashed to isolate GEMINI_HOME under $DSH_HOME/providers/antigravity. */
  instanceId: string
  /** Optional explicit path to the antigravity / agy executable. */
  binaryPath?: string
  /** Optional explicit GEMINI_HOME path instead of hash-derived isolation directory. */
  geminiDir?: string
  /** --app-data-dir passed to antigravity acp. */
  appDataDir: string
  /** Automatically download official antigravity CLI when missing. */
  autoDownload: boolean
  /** Symlink user ~/.gemini skills, GEMINI.md, AGENTS.md, mcp_config.json into isolated GEMINI_HOME. */
  linkUserSkills: boolean
  /** Preferred auth method for Antigravity ACP. */
  authMethod: AntigravityAuthMethod
  /** Env var name containing GEMINI_API_KEY when authMethod === 'gemini-api-key'. */
  apiKeyEnv?: string
  /** Disable telemetry flag passed to antigravity acp. */
  disableTelemetry: boolean
  /** Default model id advertised before live ACP discovery completes. */
  defaultModel: string
  /** Preferred transport: auto (ACP on desktop, pure-JS HTTPS on openharmony/mobile), acp, or http. */
  transport?: AntigravityTransportMode
  /** Optional explicit Google Antigravity Cloud Code base URLs for pure-JS HTTPS mode. */
  cloudCodeBaseUrls?: readonly string[]
  /** Optional User-Agent version override (e.g. 2.23.0) for pure-JS Cloud Code HTTPS mode. */
  userAgentVersion?: string
  /** Optional Google OAuth client_secret override for pure-JS HTTPS mode. */
  oauthClientSecret?: string
  /** Optional Google Antigravity refresh_token for non-interactive pure-JS HTTPS login. */
  refreshToken?: string
  /** Env var name containing Google Antigravity refresh_token (default: ANTIGRAVITY_REFRESH_TOKEN). */
  refreshTokenEnv?: string
  /** Optional explicit Google Cloud Code project ID override for pure-JS HTTPS mode. */
  projectId?: string
  /** Optional extra system instructions appended via ACP _meta.antigravity.systemPrompt.append or HTTP systemInstruction. */
  systemPromptAppend?: string
  /** Deprecated legacy field retained for backward compatibility with 0.1.0 configs. */
  maxParallelToolCalls?: number
  /** Deprecated legacy field retained for backward compatibility with 0.1.0 configs. */
  agents?: unknown[]
}

export interface AcpSessionMappingRecord {
  readonly acpSessionId: string
  readonly cwd: string
  readonly updatedAt: number
}

export const DEFAULT_ANTIGRAVITY_MODELS: readonly AntigravityModelDescriptor[] = [
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    description: 'Antigravity flagship coding and reasoning model',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
      { id: 'xhigh' as ReasoningEffortId, name: 'XHigh' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    description: 'Antigravity fast high-intelligence model',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
      { id: 'xhigh' as ReasoningEffortId, name: 'XHigh' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    description: 'Antigravity lightweight efficient model',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
]

/**
 * Initial model list advertised in pure-JS HTTPS Cloud Code mode (`openharmony` / `transport: 'http'`)
 * before live `v1internal:fetchAvailableModels` discovery populates account-specific models.
 */
export const DEFAULT_HTTP_ANTIGRAVITY_MODELS: readonly AntigravityModelDescriptor[] = [
  {
    id: 'gemini-3.1-pro-high',
    name: 'Gemini 3.1 Pro (High)',
    description: 'Antigravity Cloud Code high-reasoning Gemini model (pure-JS HTTPS)',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
      { id: 'xhigh' as ReasoningEffortId, name: 'XHigh' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    description: 'Antigravity Cloud Code fast Gemini model (pure-JS HTTPS)',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'medium' as ReasoningEffortId,
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    description: 'Antigravity Cloud Code Gemini 4 Carbon (pure-JS HTTPS)',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    description: 'Google Gemini 2.5 Pro via Antigravity Cloud Code (pure-JS HTTPS)',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    description: 'Google Gemini 2.5 Flash via Antigravity Cloud Code (pure-JS HTTPS)',
    contextWindow: 1_000_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'medium' as ReasoningEffortId,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    description: 'Claude Sonnet 4.6 via Antigravity Cloud Code (pure-JS HTTPS)',
    contextWindow: 200_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
  {
    id: 'claude-opus-4-6-thinking',
    name: 'Claude Opus 4.6 Thinking',
    description: 'Claude Opus 4.6 Thinking via Antigravity Cloud Code (pure-JS HTTPS)',
    contextWindow: 200_000,
    supportsImages: true,
    efforts: [
      { id: 'low' as ReasoningEffortId, name: 'Low' },
      { id: 'medium' as ReasoningEffortId, name: 'Medium' },
      { id: 'high' as ReasoningEffortId, name: 'High' },
    ],
    defaultEffort: 'high' as ReasoningEffortId,
  },
]
