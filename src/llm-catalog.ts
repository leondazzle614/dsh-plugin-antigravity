import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmReasoningEffortInfo,
  type LlmResolvedModelInfo,
  type ModelModality,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_ANTIGRAVITY_MODELS,
  type AntigravityModelDescriptor,
  type AntigravityPluginConfig,
  type AntigravityReasoningEffortDescriptor,
} from './types.js'

export interface AcpSelectOptionItem {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

export interface AcpSelectOptionGroup {
  readonly options: readonly AcpSelectOptionItem[]
}

export type AcpSelectOptionList = readonly (AcpSelectOptionItem | AcpSelectOptionGroup)[]

export interface AcpSelectConfigOption {
  readonly type: 'select'
  readonly id: string
  readonly category?: string | null
  readonly currentValue: string
  readonly options: AcpSelectOptionList
}

export type AcpSessionConfigOption =
  | AcpSelectConfigOption
  | { readonly type: string; readonly id: string }

export interface AntigravityStreamClient {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

type SelectConfigOption = AcpSelectConfigOption

const FALLBACK_EFFORTS: readonly AntigravityReasoningEffortDescriptor[] =
  DEFAULT_ANTIGRAVITY_MODELS[0]?.efforts ?? [
    { id: 'low' as ReasoningEffortId, name: 'Low' },
    { id: 'medium' as ReasoningEffortId, name: 'Medium' },
    { id: 'high' as ReasoningEffortId, name: 'High' },
  ]

function isSelectConfigOption(opt: AcpSessionConfigOption): opt is SelectConfigOption {
  return opt.type === 'select' && 'options' in opt && 'currentValue' in opt
}

export function flattenSelectOptions(
  options: AcpSelectOptionList,
): readonly AcpSelectOptionItem[] {
  const flat: AcpSelectOptionItem[] = []
  for (const entry of options) {
    if ('options' in entry && Array.isArray(entry.options)) {
      flat.push(...entry.options)
    } else {
      flat.push(entry as AcpSelectOptionItem)
    }
  }
  return flat
}

const EFFORT_FALLBACK_ORDER: Record<string, readonly string[]> = {
  xhigh: ['xhigh', 'high', 'medium', 'low'],
  high: ['high', 'xhigh', 'medium', 'low'],
  medium: ['medium', 'high', 'low', 'xhigh'],
  low: ['low', 'medium', 'high', 'xhigh'],
}

/**
 * Resolves a requested reasoning effort against the live ACP `thought_level` option list.
 * Returns the exact match if supported, otherwise the closest supported effort, or undefined.
 */
export function resolveSupportedEffort(
  configOptions: readonly AcpSessionConfigOption[] | null | undefined,
  thoughtConfigId: string,
  requested: string,
): string | undefined {
  if (!configOptions) return undefined
  const opt = configOptions.find(
    (entry): entry is SelectConfigOption => entry.id === thoughtConfigId && isSelectConfigOption(entry),
  )
  if (!opt) return undefined
  const allowed = flattenSelectOptions(opt.options).map((item) => item.value)
  if (allowed.length === 0) return undefined
  if (allowed.includes(requested)) return requested
  const order = EFFORT_FALLBACK_ORDER[requested.toLowerCase()]
  if (order) {
    for (const candidate of order) {
      const match = allowed.find((val) => val.toLowerCase() === candidate)
      if (match !== undefined) return match
    }
  }
  return allowed.includes(opt.currentValue) ? opt.currentValue : allowed[0]
}

function parseEfforts(option: SelectConfigOption | undefined): {
  readonly efforts: readonly AntigravityReasoningEffortDescriptor[]
  readonly defaultEffort?: ReasoningEffortId
} {
  if (!option) {
    return {
      efforts: FALLBACK_EFFORTS,
      defaultEffort: 'high' as ReasoningEffortId,
    }
  }
  const items = flattenSelectOptions(option.options)
  if (items.length === 0) {
    return {
      efforts: FALLBACK_EFFORTS,
      defaultEffort: (option.currentValue || 'high') as ReasoningEffortId,
    }
  }
  return {
    efforts: items.map((item) => ({
      id: item.value as ReasoningEffortId,
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
    })),
    defaultEffort: option.currentValue as ReasoningEffortId,
  }
}

/**
 * Maintains the live catalog of Antigravity ACP models and thought/reasoning levels.
 * Seeded with known Antigravity defaults on startup and refined whenever ACP sessions
 * report live `configOptions` (`model` / `thought_level`).
 */
export class AntigravityModelCatalog {
  private models = new Map<string, AntigravityModelDescriptor>()
  private modelConfigId = 'model'
  private thoughtConfigId = 'thought_level'
  private snapshotKey = ''

  constructor(
    defaultModelId?: string,
    seedModels: readonly AntigravityModelDescriptor[] = DEFAULT_ANTIGRAVITY_MODELS,
  ) {
    for (const model of seedModels) {
      this.models.set(model.id, model)
    }
    if (defaultModelId && !this.models.has(defaultModelId)) {
      this.models.set(defaultModelId, {
        id: defaultModelId,
        name: defaultModelId,
        contextWindow: 1_000_000,
        supportsImages: true,
        efforts: FALLBACK_EFFORTS,
        defaultEffort: 'high' as ReasoningEffortId,
      })
    }
    this.snapshotKey = this.computeSnapshotKey()
  }

  getModelConfigId(): string {
    return this.modelConfigId
  }

  getThoughtConfigId(): string {
    return this.thoughtConfigId
  }

  list(): readonly AntigravityModelDescriptor[] {
    return [...this.models.values()]
  }

  resolve(modelId: string): AntigravityModelDescriptor {
    const existing = this.models.get(modelId)
    if (existing) return existing
    return {
      id: modelId,
      name: modelId,
      contextWindow: 1_000_000,
      supportsImages: true,
      efforts: FALLBACK_EFFORTS,
      defaultEffort: 'high' as ReasoningEffortId,
    }
  }

  /**
   * Merge live ACP `SessionConfigOption[]` metadata into the catalog.
   * Returns true if the visible catalog changed so callers can emit `llm/models-updated`.
   */
  updateFromConfigOptions(configOptions: readonly AcpSessionConfigOption[] | null | undefined): boolean {
    if (!configOptions || configOptions.length === 0) return false

    const selects = configOptions.filter(isSelectConfigOption)
    const modelOpt = selects.find((opt) => opt.category === 'model' || opt.id === 'model')
    const thoughtOpt = selects.find(
      (opt) =>
        opt.category === 'thought_level' ||
        opt.id === 'thought_level' ||
        opt.id === 'reasoning_effort',
    )

    if (modelOpt) this.modelConfigId = modelOpt.id
    if (thoughtOpt) this.thoughtConfigId = thoughtOpt.id

    const parsedThought = parseEfforts(thoughtOpt)

    if (modelOpt) {
      const entries = flattenSelectOptions(modelOpt.options)
      const currentModelValue = modelOpt.currentValue
      if (entries.length > 0) {
        const next = new Map<string, AntigravityModelDescriptor>()
        for (const item of entries) {
          const prev = this.models.get(item.value)
          const isCurrentModel = currentModelValue !== '' && item.value === currentModelValue
          const efforts = isCurrentModel && thoughtOpt
            ? parsedThought.efforts
            : prev?.efforts ?? (thoughtOpt ? parsedThought.efforts : FALLBACK_EFFORTS)
          const defaultEffort = isCurrentModel && thoughtOpt
            ? parsedThought.defaultEffort
            : prev?.defaultEffort ?? parsedThought.defaultEffort
          next.set(item.value, {
            id: item.value,
            name: item.name || prev?.name || item.value,
            ...(item.description ? { description: item.description } : prev?.description ? { description: prev.description } : {}),
            contextWindow: prev?.contextWindow ?? 1_000_000,
            ...(prev?.defaultMaxTokens !== undefined ? { defaultMaxTokens: prev.defaultMaxTokens } : {}),
            supportsImages: prev?.supportsImages ?? true,
            efforts,
            ...(defaultEffort !== undefined ? { defaultEffort } : {}),
          })
        }
        this.models = next
      }
    } else if (thoughtOpt) {
      const next = new Map<string, AntigravityModelDescriptor>()
      for (const [id, existing] of this.models) {
        next.set(id, {
          ...existing,
          efforts: parsedThought.efforts,
          ...(parsedThought.defaultEffort !== undefined ? { defaultEffort: parsedThought.defaultEffort } : {}),
        })
      }
      this.models = next
    }

    const nextKey = this.computeSnapshotKey()
    if (nextKey === this.snapshotKey) return false
    this.snapshotKey = nextKey
    return true
  }

  /**
   * Replace or merge catalog entries from pure-JS HTTPS `fetchAvailableModels` discovery.
   * Returns true if the visible catalog changed so callers can emit `llm/models-updated`.
   */
  updateFromDescriptors(discovered: readonly AntigravityModelDescriptor[]): boolean {
    if (discovered.length === 0) return false
    const next = new Map<string, AntigravityModelDescriptor>()
    for (const item of discovered) {
      const prev = this.models.get(item.id)
      next.set(item.id, {
        id: item.id,
        name: item.name || prev?.name || item.id,
        ...(item.description ? { description: item.description } : {}),
        contextWindow: item.contextWindow ?? prev?.contextWindow ?? 1_000_000,
        ...(item.defaultMaxTokens !== undefined
          ? { defaultMaxTokens: item.defaultMaxTokens }
          : prev?.defaultMaxTokens !== undefined
            ? { defaultMaxTokens: prev.defaultMaxTokens }
            : {}),
        supportsImages: item.supportsImages ?? prev?.supportsImages ?? true,
        efforts: item.efforts,
        ...(item.defaultEffort !== undefined ? { defaultEffort: item.defaultEffort } : {}),
      })
    }
    this.models = next
    const nextKey = this.computeSnapshotKey()
    if (nextKey === this.snapshotKey) return false
    this.snapshotKey = nextKey
    return true
  }

  private computeSnapshotKey(): string {
    return JSON.stringify([...this.models.values()])
  }
}

export interface AntigravityLlmAdapterOptions {
  readonly effectiveTransport?: 'acp' | 'http'
  readonly httpClient?: AntigravityStreamClient
  readonly hasHttpCredentials?: () => boolean
  readonly triggerModelRefresh?: () => void
}

/**
 * Exposes `antigravity` models and reasoning/thought efforts to DSH's `LlmRuntime`,
 * making them selectable in DSH Web UI, Desktop, DSH Go (HarmonyOS), TUI `/model`,
 * and `session.selectModel()`.
 *
 * - In `acp` mode (macOS/Windows/Linux): turns run through `AntigravityAgentRouter` + `antigravity acp`.
 * - In `http` mode (automatic on HarmonyOS `openharmony/arm64` or `transport: 'http'`):
 *   turns run directly through `stream()` via pure-JS Google Antigravity Cloud Code HTTPS API.
 */
export class AntigravityLlmAdapter extends LlmAdapter {
  private readonly effectiveTransport: 'acp' | 'http'
  private readonly httpClient: AntigravityStreamClient | undefined
  private readonly hasHttpCredentials: (() => boolean) | undefined
  private readonly triggerModelRefresh: (() => void) | undefined

  constructor(
    private readonly config: Pick<AntigravityPluginConfig, 'providerId' | 'displayName'>,
    private readonly catalog: AntigravityModelCatalog,
    options?: AntigravityLlmAdapterOptions,
  ) {
    super()
    this.effectiveTransport = options?.effectiveTransport ?? 'acp'
    this.httpClient = options?.httpClient
    this.hasHttpCredentials = options?.hasHttpCredentials
    this.triggerModelRefresh = options?.triggerModelRefresh
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return {
      id: provider,
      name: this.config.displayName,
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (this.effectiveTransport === 'http' && this.hasHttpCredentials?.()) {
      this.triggerModelRefresh?.()
    }
    const badge =
      this.effectiveTransport === 'http'
        ? ({ text: 'HTTPS', tone: 'success' } as const)
        : ({ text: 'ACP', tone: 'info' } as const)

    return this.catalog.list().map((desc) => {
      const inputModalities: readonly ModelModality[] =
        desc.supportsImages !== false ? ['text', 'image'] : ['text']
      return {
        provider,
        id: desc.id,
        name: desc.name,
        ...(desc.description ? { description: desc.description } : {}),
        inputModalities,
        badge,
      }
    })
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) {
      throw new LlmError('Antigravity model lookup aborted', 'ABORTED')
    }
    const desc = this.catalog.resolve(model)
    const inputModalities: readonly ModelModality[] =
      desc.supportsImages !== false ? ['text', 'image'] : ['text']
    const efforts: readonly LlmReasoningEffortInfo[] = desc.efforts.map((effort) => ({
      id: effort.id,
      name: effort.name,
      ...(effort.description ? { description: effort.description } : {}),
    }))

    return {
      provider,
      id: desc.id,
      name: desc.name,
      ...(desc.description ? { description: desc.description } : {}),
      inputModalities,
      ...(desc.contextWindow !== undefined
        ? { context: { contextWindow: desc.contextWindow } }
        : {}),
      ...(desc.defaultMaxTokens !== undefined
        ? { defaultMaxTokens: desc.defaultMaxTokens }
        : {}),
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts,
              ...(desc.defaultEffort !== undefined ? { defaultEffort: desc.defaultEffort } : {}),
            },
          }
        : {}),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) {
      throw new LlmError('Antigravity stream aborted', 'ABORTED')
    }
    if (
      this.httpClient &&
      (this.effectiveTransport === 'http' || this.hasHttpCredentials?.() === true)
    ) {
      yield* this.httpClient.stream(options)
      return
    }
    throw new LlmError(
      `Provider "${options.provider}" uses Antigravity ACP sessions via AntigravityAgentRouter rather than stateless LlmRuntime.stream().` +
        (options.purpose
          ? ` Auxiliary request (${options.purpose}) should target a non-ACP model route.`
          : ''),
      'UNSUPPORTED_OPTION',
    )
  }
}
