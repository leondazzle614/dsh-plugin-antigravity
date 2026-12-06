import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

export type AntigravityAuthMethod =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'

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
  /** Optional extra system instructions appended via ACP _meta.antigravity.systemPrompt.append. */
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
