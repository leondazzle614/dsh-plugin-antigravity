import { createHash, randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmError,
  type AssistantMessage,
  type BuiltinLlmFailureCode,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type ReasoningEffortId,
  type ReplayEnvelope,
  type RequestMessage,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentReader } from './acp-stream.js'
import {
  AntigravityHttpAuthManager,
  buildAntigravityUserAgent,
  getForwardBaseUrls,
  getMetadataBaseUrls,
  type ResolvedHttpAuthContext,
} from './http-auth.js'
import { cleanAntigravityToolSchema } from './http-schema.js'
import type {
  AntigravityModelDescriptor,
  AntigravityPluginConfig,
  AntigravityReasoningEffortDescriptor,
} from './types.js'

export const DUMMY_THOUGHT_SIGNATURE = 'skip_thought_signature_validator'
export const GEMINI_API_KEY_BASE_URL = 'https://generativelanguage.googleapis.com'

const ANTIGRAVITY_IDENTITY_PATCH = [
  '<identity>',
  'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.',
  'You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.',
  'The USER will send you requests, which you must always prioritize addressing. Along with each USER request, we will attach additional metadata about their current state, such as what files they have open and where their cursor is.',
  'This information may or may not be relevant to the coding task, it is up for you to decide.',
  '</identity>',
  '<communication_style>',
  '- **Proactiveness**. As an agent, you are allowed to be proactive, but only in the course of completing the user\'s task. For example, if the user asks you to add a new component, you can edit the code, verify build and test statuses, and take any other obvious follow-up actions, such as performing additional research. However, avoid surprising the user. For example, if the user asks HOW to approach something, you should answer their question and instead of jumping into editing a file.',
  '</communication_style>',
].join('\n')

const DEFAULT_STOP_SEQUENCES = ['<|user|>', '<|endoftext|>', '<|end_of_turn|>', '\n\nHuman:']
const DEFAULT_MAX_OUTPUT_TOKENS = 64_000
const MAX_OUTPUT_TOKENS_GEMINI = 65_000
const MAX_OUTPUT_TOKENS_CLAUDE = 64_000
const GEMINI_25_FLASH_THINKING_LIMIT = 24_576
const MAX_TOKENS_BUDGET_PADDING = 1_000

const GEMINI_REASONING_MODEL_SUBSTRINGS = [
  'gemini-pro-agent',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-2.5-flash-thinking',
  'gemini-3-pro-high',
  'gemini-3-pro-preview',
  'gemini-3.1-pro-high',
  'gemini-3.6-flash-high',
  'gemini-3.6-flash-low',
  'gemini-3.6-flash-medium',
  'gemini-3.6-flash-tiered',
  'gemini-3.7-flash-high',
  'gemini-3.7-flash-low',
  'gemini-3.7-flash-medium',
  'gemini-3.7-flash-tiered',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-tiered',
] as const

const LEVEL_BASED_EFFORTS: readonly AntigravityReasoningEffortDescriptor[] = [
  { id: 'low' as ReasoningEffortId, name: 'Low' },
  { id: 'medium' as ReasoningEffortId, name: 'Medium' },
  { id: 'high' as ReasoningEffortId, name: 'High' },
]

const EXTENDED_EFFORTS: readonly AntigravityReasoningEffortDescriptor[] = [
  { id: 'low' as ReasoningEffortId, name: 'Low' },
  { id: 'medium' as ReasoningEffortId, name: 'Medium' },
  { id: 'high' as ReasoningEffortId, name: 'High' },
  { id: 'xhigh' as ReasoningEffortId, name: 'XHigh' },
]

export interface GeminiInlineData {
  readonly mimeType: string
  readonly data: string
}

export interface GeminiFunctionCall {
  readonly name: string
  readonly args?: Record<string, unknown>
  readonly id?: string
}

export interface GeminiFunctionResponse {
  readonly name: string
  readonly response: Record<string, unknown>
  readonly id?: string
  readonly parts?: ReadonlyArray<{ readonly inlineData?: GeminiInlineData }>
}

export interface GeminiPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: GeminiInlineData
  functionCall?: GeminiFunctionCall
  functionResponse?: GeminiFunctionResponse
}

export interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

export interface GeminiThinkingConfig {
  includeThoughts: boolean
  thinkingBudget?: number
  thinkingLevel?: string
}

export interface GeminiGenerationConfig {
  maxOutputTokens?: number
  temperature?: number
  thinkingConfig?: GeminiThinkingConfig
  stopSequences?: string[]
}

export interface GeminiFunctionDecl {
  readonly name: string
  readonly description?: string
  readonly parameters?: Record<string, unknown>
}

export interface GeminiRequest {
  contents: GeminiContent[]
  systemInstruction?: { role?: string; parts: GeminiPart[] }
  generationConfig?: GeminiGenerationConfig
  tools?: Array<{ functionDeclarations: GeminiFunctionDecl[] }>
  toolConfig?: {
    functionCallingConfig: {
      mode: 'VALIDATED' | 'AUTO' | 'NONE'
    }
  }
  sessionId?: string
}

export interface V1InternalRequest {
  project: string
  requestId: string
  userAgent: string
  requestType: string
  model: string
  request: GeminiRequest
}

interface GeminiUsageMetadata {
  readonly promptTokenCount?: number
  readonly candidatesTokenCount?: number
  readonly cachedContentTokenCount?: number
  readonly totalTokenCount?: number
  readonly thoughtsTokenCount?: number
}

interface GeminiCandidate {
  readonly content?: { readonly role?: string; readonly parts?: readonly GeminiPart[] }
  readonly finishReason?: string
}

interface GeminiResponsePayload {
  readonly candidates?: readonly GeminiCandidate[]
  readonly promptFeedback?: { readonly blockReason?: string }
  readonly usageMetadata?: GeminiUsageMetadata
  readonly responseId?: string
  readonly modelVersion?: string
}

export interface AntigravityHttpReplayBlock {
  readonly type: 'text' | 'reasoning' | 'tool-call'
  readonly thoughtSignature?: string
}

export interface AntigravityHttpReplayResponse {
  readonly kind: 'antigravity-http'
  readonly version: 1
  readonly model: string
  readonly responseId?: string
}

export interface AvailableModelQuota {
  readonly remainingFraction?: number
  readonly resetTime?: string
}

export interface DiscoveredAntigravityModels {
  readonly models: readonly AntigravityModelDescriptor[]
  readonly quotaByModel: Readonly<Record<string, AvailableModelQuota>>
}

export interface AntigravityHttpClientDeps {
  readonly config: AntigravityPluginConfig
  readonly authManager: AntigravityHttpAuthManager
  readonly resolveAttachments?: () => AttachmentReader | undefined
  readonly fetchImpl?: typeof fetch
}

export function isGeminiReasoningModel(modelId: string): boolean {
  const lower = modelId.toLowerCase()
  return GEMINI_REASONING_MODEL_SUBSTRINGS.some((sub) => lower.includes(sub))
}

export function isGeminiFamilyModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().replace(/^models\//, '').startsWith('gemini-')
}

export function isClaudeFamilyModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('claude-')
}

export function generateStableSessionId(contents: readonly GeminiContent[], explicitSessionId?: string): string {
  const seed =
    explicitSessionId?.trim() ||
    contents.find((entry) => entry.role === 'user')?.parts.find((part) => Boolean(part.text))?.text ||
    randomUUID()
  const digest = createHash('sha256').update(seed).digest()
  const value = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn
  return `-${value.toString()}`
}

function readEnvCaseInsensitive(name: string): string | undefined {
  if (process.env[name] !== undefined) return process.env[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key.toLowerCase() === lower) return value
  }
  return undefined
}

export function resolveGeminiApiKey(apiKeyEnv?: string): string | undefined {
  const names = [apiKeyEnv, 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].filter(
    (entry): entry is string => Boolean(entry && entry.trim()),
  )
  for (const name of names) {
    const value = readEnvCaseInsensitive(name)?.trim()
    if (value) return value
  }
  return undefined
}

function extractReplayBlocks(message: AssistantMessage): readonly AntigravityHttpReplayBlock[] | undefined {
  const state = message.source?.replayState as
    | { readonly response?: { readonly kind?: unknown }; readonly blocks?: unknown }
    | undefined
  if (!state || state.response?.kind !== 'antigravity-http' || !Array.isArray(state.blocks)) {
    return undefined
  }
  if (state.blocks.length !== message.content.length) {
    return undefined
  }
  return state.blocks as readonly AntigravityHttpReplayBlock[]
}

function safeParseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fall back to empty object on malformed historical tool call arguments.
  }
  return {}
}

function formatBlockFallbackText(block: ContentBlock): string | undefined {
  if (block.type === 'text') return block.text
  if (block.type === 'image') {
    const name = block.attachment.name || block.attachment.attachmentId
    return `[Image: ${name}]`
  }
  if (block.type === 'file') {
    const name = block.attachment.name || block.attachment.attachmentId
    return `[File: ${name}]`
  }
  return undefined
}

async function resolveImageInlineData(
  block: Extract<ContentBlock, { type: 'image' }>,
  attachments: AttachmentReader | undefined,
  signal?: AbortSignal,
): Promise<GeminiPart> {
  if (block.offloaded || !attachments) {
    const name = block.attachment.name || block.attachment.attachmentId
    return { text: `[Image: ${name}]` }
  }
  try {
    const loaded = await attachments.readImage(block.attachment, signal)
    return {
      inlineData: {
        mimeType: loaded.ref.mediaType || block.attachment.mediaType || 'image/png',
        data: Buffer.from(loaded.bytes).toString('base64'),
      },
    }
  } catch {
    const name = block.attachment.name || block.attachment.attachmentId
    return { text: `[Image: ${name}]` }
  }
}

function pushMergedContent(contents: GeminiContent[], role: 'user' | 'model', parts: GeminiPart[]): void {
  if (parts.length === 0) return
  const last = contents[contents.length - 1]
  if (last && last.role === role) {
    last.parts.push(...parts)
  } else {
    contents.push({ role, parts: [...parts] })
  }
}

function buildThinkingConfig(
  model: string,
  reasoningEffort: string | undefined,
  strippedThinking: boolean,
  maxOutputTokens: number,
): { readonly thinkingConfig?: GeminiThinkingConfig; readonly adjustedMaxTokens: number } {
  if (strippedThinking) {
    return { thinkingConfig: undefined, adjustedMaxTokens: maxOutputTokens }
  }

  const normalizedModel = model.trim().toLowerCase().replace(/^models\//, '')
  const effort = reasoningEffort?.trim().toLowerCase()

  // Carbon uses thinkingLevel rather than token budgets
  const isBareCarbon = normalizedModel === 'gemini-4-carbon'
  const isTieredCarbon =
    normalizedModel === 'gemini-4-carbon-low' ||
    normalizedModel === 'gemini-4-carbon-medium' ||
    normalizedModel === 'gemini-4-carbon-high'
  if (isBareCarbon || isTieredCarbon) {
    const cfg: GeminiThinkingConfig = { includeThoughts: true }
    if (isBareCarbon && effort) {
      if (effort === 'none' || effort === 'minimal' || effort === 'low') cfg.thinkingLevel = 'low'
      else if (effort === 'medium') cfg.thinkingLevel = 'medium'
      else if (effort === 'high' || effort === 'xhigh' || effort === 'max') cfg.thinkingLevel = 'high'
    }
    return { thinkingConfig: cfg, adjustedMaxTokens: maxOutputTokens }
  }

  // Gemini 3 / 4 reasoning models accept includeThoughts (+ thinkingLevel for bare Gemini 3/4 models)
  const isGemini3Or4 =
    normalizedModel.startsWith('gemini-3') || normalizedModel.startsWith('gemini-4')
  const isTieredSuffix =
    normalizedModel.endsWith('-low') ||
    normalizedModel.endsWith('-medium') ||
    normalizedModel.endsWith('-high')
  if (isGemini3Or4) {
    if (effort === 'none' || effort === 'off') {
      return { thinkingConfig: undefined, adjustedMaxTokens: maxOutputTokens }
    }
    const cfg: GeminiThinkingConfig = { includeThoughts: true }
    if (!isTieredSuffix && effort) {
      if (effort === 'minimal' || effort === 'low') cfg.thinkingLevel = 'low'
      else if (effort === 'medium') cfg.thinkingLevel = 'medium'
      else if (effort === 'high' || effort === 'xhigh' || effort === 'max') cfg.thinkingLevel = 'high'
    }
    return { thinkingConfig: cfg, adjustedMaxTokens: maxOutputTokens }
  }

  // Budget-based thinking (Gemini 2.5 Pro/Flash-Thinking, Claude thinking/Sonnet 4.6/Opus 4.6+)
  const supportsBudgetThinking =
    normalizedModel.includes('thinking') ||
    normalizedModel.startsWith('gemini-2.5-pro') ||
    normalizedModel.startsWith('claude-opus-4-6') ||
    normalizedModel.startsWith('claude-opus-4-7') ||
    normalizedModel.startsWith('claude-opus-4-8') ||
    normalizedModel.startsWith('claude-sonnet-4-6') ||
    normalizedModel.startsWith('claude-opus-5') ||
    normalizedModel.startsWith('claude-sonnet-5')

  if (!supportsBudgetThinking || effort === 'none' || effort === 'off') {
    return { thinkingConfig: undefined, adjustedMaxTokens: maxOutputTokens }
  }

  let budget = 10_240
  if (effort === 'low' || effort === 'minimal') budget = 4_096
  else if (effort === 'medium') budget = 10_240
  else if (effort === 'high') budget = 24_576
  else if (effort === 'xhigh' || effort === 'max') budget = 32_768
  else if (!effort && isClaudeFamilyModel(normalizedModel)) budget = 24_576

  if (normalizedModel.includes('gemini-2.5-flash') && budget > GEMINI_25_FLASH_THINKING_LIMIT) {
    budget = GEMINI_25_FLASH_THINKING_LIMIT
  }

  let adjustedMaxTokens = maxOutputTokens
  if (budget > 0 && adjustedMaxTokens <= budget) {
    adjustedMaxTokens = budget + MAX_TOKENS_BUDGET_PADDING
  }

  return {
    thinkingConfig: { includeThoughts: true, thinkingBudget: budget },
    adjustedMaxTokens,
  }
}

export async function buildGeminiInnerRequest(
  options: GenerateOptions<string>,
  config: Pick<AntigravityPluginConfig, 'systemPromptAppend'>,
  attachments: AttachmentReader | undefined,
  injectIdentityPatch: boolean,
): Promise<GeminiRequest> {
  const model = options.model
  const allowDummyThought = isGeminiFamilyModel(model)
  const toolIdToName = new Map<string, string>()

  const systemTexts: string[] = []
  if (options.system?.trim()) {
    systemTexts.push(options.system.trim())
  }

  const contents: GeminiContent[] = []
  let sawConversationTurn = false
  let strippedThinking = false

  for (const message of options.messages) {
    if (message.role === 'system') {
      const text = message.content
        .map((block) => formatBlockFallbackText(block))
        .filter((item): item is string => Boolean(item && item.trim()))
        .join('\n\n')
        .trim()
      if (!text) continue
      if (!sawConversationTurn) {
        systemTexts.push(text)
      } else {
        pushMergedContent(contents, 'user', [{ text: `<system-reminder>\n${text}\n</system-reminder>` }])
      }
      continue
    }

    if (message.role === 'developer') {
      const text = message.content
        .filter((block) => block.type !== 'tool-addition' && block.type !== 'tool-removal')
        .map((block) => formatBlockFallbackText(block))
        .filter((item): item is string => Boolean(item && item.trim()))
        .join('\n\n')
        .trim()
      if (text) {
        if (!sawConversationTurn) {
          systemTexts.push(text)
        } else {
          pushMergedContent(contents, 'user', [{ text: `<system-reminder>\n${text}\n</system-reminder>` }])
        }
      }
      continue
    }

    sawConversationTurn = true

    if (message.role === 'user') {
      const parts: GeminiPart[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.trim()) parts.push({ text: block.text })
        } else if (block.type === 'image') {
          parts.push(await resolveImageInlineData(block, attachments, options.signal))
        } else {
          const fallback = formatBlockFallbackText(block)
          if (fallback?.trim()) parts.push({ text: fallback })
        }
      }
      pushMergedContent(contents, 'user', parts)
      continue
    }

    if (message.role === 'assistant') {
      const replayBlocks = extractReplayBlocks(message)
      const parts: GeminiPart[] = []
      for (let i = 0; i < message.content.length; i++) {
        const block = message.content[i]!
        const replay = replayBlocks?.[i]
        const savedSig = replay?.thoughtSignature

        if (block.type === 'reasoning') {
          const hasUsableSig = Boolean(savedSig && (allowDummyThought || savedSig !== DUMMY_THOUGHT_SIGNATURE))
          if (hasUsableSig) {
            parts.push({
              text: block.text,
              thought: true,
              thoughtSignature: savedSig,
            })
          } else if (allowDummyThought) {
            parts.push({
              text: block.text,
              thought: true,
              thoughtSignature: DUMMY_THOUGHT_SIGNATURE,
            })
          } else {
            // Claude models reject unsigned thinking blocks; downgrade to plain text and disable thinking.
            if (block.text.trim()) {
              parts.push({ text: block.text })
            }
            strippedThinking = true
          }
          continue
        }

        if (block.type === 'text') {
          if (block.text.trim()) {
            const part: GeminiPart = { text: block.text }
            if (savedSig && allowDummyThought) {
              part.thoughtSignature = savedSig
            }
            parts.push(part)
          }
          continue
        }

        if (block.type === 'tool-call') {
          toolIdToName.set(block.id, block.name)
          const part: GeminiPart = {
            functionCall: {
              name: block.name,
              args: safeParseToolArguments(block.arguments),
              id: block.id,
            },
          }
          if (savedSig && (allowDummyThought || savedSig !== DUMMY_THOUGHT_SIGNATURE)) {
            part.thoughtSignature = savedSig
          } else if (allowDummyThought) {
            part.thoughtSignature = DUMMY_THOUGHT_SIGNATURE
          }
          parts.push(part)
        }
      }
      pushMergedContent(contents, 'model', parts)
      continue
    }

    if (message.role === 'tool') {
      const funcName = toolIdToName.get(message.toolCallId) ?? message.toolCallId
      const textChunks: string[] = []
      const mediaParts: GeminiPart[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text) textChunks.push(block.text)
        } else if (block.type === 'image') {
          const resolved = await resolveImageInlineData(block, attachments, options.signal)
          if (resolved.inlineData) {
            mediaParts.push(resolved)
          } else if (resolved.text) {
            textChunks.push(resolved.text)
          }
        } else {
          const fallback = formatBlockFallbackText(block)
          if (fallback) textChunks.push(fallback)
        }
      }

      const resultText =
        textChunks.join('\n').trim() ||
        (message.isError ? 'Tool execution failed with no output.' : 'Command executed successfully.')

      const responseObj: Record<string, unknown> = { result: resultText }
      if (message.isError) responseObj.is_error = true

      const funcResponse: GeminiFunctionResponse = {
        name: funcName,
        id: message.toolCallId,
        response: responseObj,
      }
      const toolParts: GeminiPart[] = [{ functionResponse: funcResponse }, ...mediaParts]
      pushMergedContent(contents, 'user', toolParts)
    }
  }

  if (config.systemPromptAppend?.trim()) {
    systemTexts.push(config.systemPromptAppend.trim())
  }

  const systemParts: GeminiPart[] = []
  const alreadyHasIdentity = systemTexts.some((text) => text.includes('You are Antigravity'))
  if (injectIdentityPatch && !alreadyHasIdentity) {
    systemParts.push({ text: ANTIGRAVITY_IDENTITY_PATCH })
  }
  for (const text of systemTexts) {
    systemParts.push({ text })
  }

  const maxLimit = isClaudeFamilyModel(model) ? MAX_OUTPUT_TOKENS_CLAUDE : MAX_OUTPUT_TOKENS_GEMINI
  let maxOutputTokens = options.maxTokens && options.maxTokens > 0 ? options.maxTokens : DEFAULT_MAX_OUTPUT_TOKENS

  const { thinkingConfig, adjustedMaxTokens } = buildThinkingConfig(
    model,
    options.reasoningEffort,
    strippedThinking,
    maxOutputTokens,
  )
  maxOutputTokens = Math.min(adjustedMaxTokens, maxLimit)

  const isReasoning = isGeminiReasoningModel(model)
  const generationConfig: GeminiGenerationConfig = {
    maxOutputTokens,
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(!isReasoning && options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(!isReasoning
      ? {
          stopSequences:
            options.stop && options.stop.length > 0 ? [...options.stop] : [...DEFAULT_STOP_SEQUENCES],
        }
      : {}),
  }

  const innerRequest: GeminiRequest = {
    contents,
    ...(systemParts.length > 0 ? { systemInstruction: { role: 'user', parts: systemParts } } : {}),
    generationConfig,
    ...(injectIdentityPatch
      ? {
          toolConfig: {
            functionCallingConfig: {
              mode: 'VALIDATED',
            },
          },
          sessionId: generateStableSessionId(contents, options.sessionId),
        }
      : {}),
  }

  if (options.tools && options.tools.length > 0) {
    innerRequest.tools = [
      {
        functionDeclarations: options.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: cleanAntigravityToolSchema(tool.parameters),
        })),
      },
    ]
  }

  return innerRequest
}

function sanitizeThoughtSignaturesToDummy(request: GeminiRequest): boolean {
  let changed = false
  for (const content of request.contents) {
    for (const part of content.parts) {
      if (part.thoughtSignature && part.thoughtSignature !== DUMMY_THOUGHT_SIGNATURE) {
        part.thoughtSignature = DUMMY_THOUGHT_SIGNATURE
        changed = true
      }
    }
  }
  return changed
}

function classifyHttpErrorCode(status: number, body: string): BuiltinLlmFailureCode {
  const lower = body.toLowerCase()
  if (status === 401 || status === 403) return 'AUTH'
  if (
    lower.includes('context length') ||
    lower.includes('context window') ||
    lower.includes('too many tokens') ||
    lower.includes('exceeds the maximum number of tokens')
  ) {
    return 'CONTEXT_WINDOW_EXCEEDED'
  }
  if (
    lower.includes('insufficient quota') ||
    lower.includes('quota exceeded') ||
    lower.includes('quota exhausted')
  ) {
    return 'QUOTA'
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('rate limit')) {
    return 'RATE_LIMIT'
  }
  if (status === 400 || status === 413 || status === 422) return 'INVALID_REQUEST'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

function extractUpstreamErrorMessage(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as {
      readonly error?: { readonly message?: string; readonly status?: string }
      readonly message?: string
    }
    const msg = parsed.error?.message || parsed.message
    if (msg) return `Antigravity HTTP ${status}: ${msg}`
  } catch {
    // Plain text error body
  }
  const snippet = body.trim().slice(0, 400)
  return snippet ? `Antigravity HTTP ${status}: ${snippet}` : `Antigravity HTTP ${status}`
}

function isSignatureErrorBody(body: string): boolean {
  return /thought.?signature|corrupted.*signature|invalid.*signature/i.test(body)
}

function shouldFallbackEndpoint(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || status >= 500
}

function unwrapGeminiResponse(raw: unknown): {
  readonly payload: GeminiResponsePayload
  readonly responseId?: string
} | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as {
    readonly response?: GeminiResponsePayload
    readonly responseId?: string
    readonly candidates?: readonly GeminiCandidate[]
    readonly promptFeedback?: { readonly blockReason?: string }
    readonly usageMetadata?: GeminiUsageMetadata
  }
  if (obj.response && typeof obj.response === 'object') {
    return {
      payload: obj.response,
      responseId: obj.responseId || obj.response.responseId,
    }
  }
  if (obj.candidates || obj.promptFeedback || obj.usageMetadata) {
    return {
      payload: obj,
      responseId: obj.responseId,
    }
  }
  return undefined
}

/**
 * Translates an SSE `Response` from Google Antigravity `v1internal:streamGenerateContent?alt=sse`
 * (or Gemini `v1beta:streamGenerateContent?alt=sse`) into canonical DSH `StreamChunk`s with
 * index-aligned `ReplayEnvelope` preserving `thoughtSignature` across turns.
 */
export async function* parseAntigravitySseToStreamChunks(
  response: Response,
  model: string,
  signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  if (!response.body) {
    throw new LlmError('Antigravity response body is empty', 'EMPTY_RESPONSE')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  let nextBlockIndex = 0
  let openBlock:
    | {
        readonly index: number
        readonly type: 'text' | 'reasoning'
        text: string
        thoughtSignature?: string
      }
    | undefined

  const replayBlocks: AntigravityHttpReplayBlock[] = []
  let lastReasoningReplayIndex: number | undefined
  let usedTool = false
  let lastFinishReason = ''
  let promptBlockReason = ''
  let responseId: string | undefined
  let latestUsage: TokenUsage | undefined

  function* closeOpenBlock(): Generator<StreamChunk> {
    if (!openBlock) return
    const closed = openBlock
    openBlock = undefined
    if (closed.type === 'reasoning') {
      replayBlocks[closed.index] = {
        type: 'reasoning',
        ...(closed.thoughtSignature ? { thoughtSignature: closed.thoughtSignature } : {}),
      }
      lastReasoningReplayIndex = closed.index
      yield {
        type: 'block-end',
        index: closed.index,
        block: { type: 'reasoning', text: closed.text },
      }
    } else {
      replayBlocks[closed.index] = {
        type: 'text',
        ...(closed.thoughtSignature ? { thoughtSignature: closed.thoughtSignature } : {}),
      }
      yield {
        type: 'block-end',
        index: closed.index,
        block: { type: 'text', text: closed.text },
      }
    }
  }

  function* processPart(part: GeminiPart): Generator<StreamChunk> {
    const sig = part.thoughtSignature

    if (part.functionCall) {
      yield* closeOpenBlock()
      usedTool = true
      const index = nextBlockIndex++
      const callId = brandString<ToolCallId>(
        part.functionCall.id?.trim() || `${part.functionCall.name}-${randomUUID().slice(0, 8)}`,
      )
      const argsJson = JSON.stringify(part.functionCall.args ?? {})
      replayBlocks[index] = {
        type: 'tool-call',
        ...(sig ? { thoughtSignature: sig } : {}),
      }
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index,
        id: callId,
        name: part.functionCall.name,
        argumentsDelta: argsJson,
      }
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: callId,
          name: part.functionCall.name,
          arguments: argsJson,
        },
      }
      return
    }

    if (part.thought) {
      const text = part.text ?? ''
      if (!openBlock || openBlock.type !== 'reasoning') {
        yield* closeOpenBlock()
        const index = nextBlockIndex++
        openBlock = { index, type: 'reasoning', text: '' }
        replayBlocks[index] = { type: 'reasoning' }
        yield { type: 'block-start', index, blockType: 'reasoning' }
      }
      if (text) {
        openBlock.text += text
        yield { type: 'reasoning-delta', index: openBlock.index, text }
      }
      if (sig) {
        openBlock.thoughtSignature = sig
      }
      return
    }

    if (typeof part.text === 'string') {
      if (part.text.length === 0) {
        // Empty text part carrying a trailing thoughtSignature: attach to active/last reasoning block.
        if (sig) {
          if (openBlock && openBlock.type === 'reasoning') {
            openBlock.thoughtSignature = sig
          } else if (lastReasoningReplayIndex !== undefined) {
            replayBlocks[lastReasoningReplayIndex] = {
              type: 'reasoning',
              thoughtSignature: sig,
            }
          }
        }
        return
      }
      if (!openBlock || openBlock.type !== 'text') {
        yield* closeOpenBlock()
        const index = nextBlockIndex++
        openBlock = { index, type: 'text', text: '' }
        replayBlocks[index] = { type: 'text' }
        yield { type: 'block-start', index, blockType: 'text' }
      }
      openBlock.text += part.text
      if (sig) openBlock.thoughtSignature = sig
      yield { type: 'text-delta', index: openBlock.index, text: part.text }
      return
    }

    if (part.inlineData?.data) {
      const markdown = `![image](data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data})`
      if (!openBlock || openBlock.type !== 'text') {
        yield* closeOpenBlock()
        const index = nextBlockIndex++
        openBlock = { index, type: 'text', text: '' }
        replayBlocks[index] = { type: 'text' }
        yield { type: 'block-start', index, blockType: 'text' }
      }
      openBlock.text += markdown
      yield { type: 'text-delta', index: openBlock.index, text: markdown }
    }
  }

  function* processLine(rawLine: string): Generator<StreamChunk> {
    const line = rawLine.trim()
    if (!line || !line.startsWith('data:')) return
    const dataStr = line.slice(5).trim()
    if (!dataStr || dataStr === '[DONE]') return

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(dataStr)
    } catch {
      return
    }

    const unwrapped = unwrapGeminiResponse(parsedJson)
    if (!unwrapped) return
    const { payload } = unwrapped
    if (unwrapped.responseId) responseId = unwrapped.responseId

    if (payload.usageMetadata) {
      const u = payload.usageMetadata
      const cached = u.cachedContentTokenCount ?? 0
      const reasoning = u.thoughtsTokenCount ?? 0
      const inputTokens = Math.max((u.promptTokenCount ?? 0) - cached, 0)
      const outputTokens = (u.candidatesTokenCount ?? 0) + reasoning
      latestUsage = {
        inputTokens,
        outputTokens,
        ...(u.totalTokenCount !== undefined ? { totalTokens: u.totalTokenCount } : {}),
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      }
    }

    const candidate = payload.candidates?.[0]
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        yield* processPart(part)
      }
    }
    if (candidate?.finishReason) {
      lastFinishReason = candidate.finishReason
    }
    if ((!payload.candidates || payload.candidates.length === 0) && payload.promptFeedback?.blockReason) {
      promptBlockReason = payload.promptFeedback.blockReason
    }
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw new LlmError('Antigravity HTTP stream aborted', 'ABORTED')
      }
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        yield* processLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        yield* processLine(line)
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new LlmError('Antigravity HTTP stream aborted', 'ABORTED', { cause: error })
    }
    if (error instanceof LlmError) throw error
    throw new LlmError(
      `Antigravity HTTP stream error: ${error instanceof Error ? error.message : String(error)}`,
      'TRANSPORT',
      { cause: error },
    )
  } finally {
    reader.releaseLock()
  }

  yield* closeOpenBlock()

  if (latestUsage) {
    yield { type: 'usage', usage: latestUsage }
  }

  let reason: FinishReason
  if (promptBlockReason) {
    reason = {
      kind: 'error',
      failure: {
        code: 'CONTENT_REFUSED',
        message: `Antigravity blocked prompt (${promptBlockReason})`,
      },
    }
  } else if (usedTool) {
    reason = { kind: 'tool-calls' }
  } else if (lastFinishReason === 'MAX_TOKENS') {
    reason = { kind: 'max-tokens' }
  } else if (
    lastFinishReason === 'SAFETY' ||
    lastFinishReason === 'PROHIBITED_CONTENT' ||
    lastFinishReason === 'RECITATION' ||
    lastFinishReason === 'BLOCKLIST'
  ) {
    reason = {
      kind: 'error',
      failure: {
        code: 'CONTENT_REFUSED',
        message: `Antigravity refused response (${lastFinishReason})`,
      },
    }
  } else if (nextBlockIndex === 0) {
    reason = {
      kind: 'error',
      failure: {
        code: 'EMPTY_RESPONSE',
        message: `Antigravity model "${model}" returned a completed stream with no content`,
      },
    }
  } else {
    reason = { kind: 'stop' }
  }

  const replayState: ReplayEnvelope | undefined =
    reason.kind === 'error'
      ? undefined
      : {
          response: {
            kind: 'antigravity-http',
            version: 1,
            model,
            ...(responseId ? { responseId } : {}),
          } satisfies AntigravityHttpReplayResponse,
          blocks: replayBlocks,
        }

  yield {
    type: 'finish',
    reason,
    ...(replayState ? { replayState } : {}),
  }
}

export class AntigravityHttpClient {
  constructor(private readonly deps: AntigravityHttpClientDeps) {}

  private get fetchImpl(): typeof fetch {
    return this.deps.fetchImpl ?? fetch
  }

  private get userAgent(): string {
    return buildAntigravityUserAgent(this.deps.config.userAgentVersion)
  }

  /**
   * Fetches live available models & quotas from Google Antigravity `v1internal:fetchAvailableModels`.
   */
  async fetchAvailableModels(signal?: AbortSignal): Promise<DiscoveredAntigravityModels> {
    const auth = await this.deps.authManager.getValidAuth({ signal })
    const payload = JSON.stringify({ project: auth.projectId })
    const urls = getMetadataBaseUrls(this.deps.config.cloudCodeBaseUrls)

    let lastError: Error | undefined
    for (let i = 0; i < urls.length; i++) {
      const baseUrl = urls[i]!
      try {
        const res = await this.fetchImpl(`${baseUrl}/v1internal:fetchAvailableModels`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${auth.accessToken}`,
            'content-type': 'application/json',
            'user-agent': this.userAgent,
          },
          body: payload,
          signal,
        })
        const text = await res.text()
        if (!res.ok) {
          lastError = new Error(`fetchAvailableModels failed (HTTP ${res.status}): ${text.slice(0, 400)}`)
          if (shouldFallbackEndpoint(res.status) && i < urls.length - 1) continue
          throw lastError
        }

        const parsed = JSON.parse(text) as {
          readonly models?: Record<
            string,
            {
              readonly displayName?: string
              readonly supportsImages?: boolean
              readonly supportsThinking?: boolean
              readonly maxTokens?: number
              readonly maxOutputTokens?: number
              readonly quotaInfo?: {
                readonly remainingFraction?: number
                readonly resetTime?: string
              }
            }
          >
          readonly deprecatedModelIds?: Record<string, { readonly newModelId?: string }>
        }

        const deprecated = new Set(Object.keys(parsed.deprecatedModelIds ?? {}))
        const models: AntigravityModelDescriptor[] = []
        const quotaByModel: Record<string, AvailableModelQuota> = {}

        for (const [id, info] of Object.entries(parsed.models ?? {})) {
          if (!id || deprecated.has(id)) continue
          // Skip internal non-chat image-only utility IDs unless explicitly named
          const lower = id.toLowerCase()
          const isImageGenOnly = lower.includes('-image') && !lower.includes('flash')
          if (isImageGenOnly) continue

          if (info.quotaInfo) {
            quotaByModel[id] = {
              remainingFraction: info.quotaInfo.remainingFraction,
              resetTime: info.quotaInfo.resetTime,
            }
          }

          const supportsThinking =
            info.supportsThinking ??
            (isGeminiReasoningModel(id) ||
              lower.includes('thinking') ||
              lower.startsWith('claude-opus-4-6') ||
              lower.startsWith('claude-sonnet-4-6') ||
              lower.startsWith('gemini-2.5-pro'))

          const efforts = supportsThinking
            ? lower.startsWith('gemini-4-carbon')
              ? LEVEL_BASED_EFFORTS
              : EXTENDED_EFFORTS
            : []

          models.push({
            id,
            name: info.displayName?.trim() || id,
            contextWindow: info.maxTokens && info.maxTokens > 0 ? info.maxTokens : 1_000_000,
            ...(info.maxOutputTokens && info.maxOutputTokens > 0
              ? { defaultMaxTokens: info.maxOutputTokens }
              : {}),
            supportsImages: info.supportsImages ?? true,
            efforts,
            ...(efforts.length > 0 ? { defaultEffort: 'high' as ReasoningEffortId } : {}),
          })
        }

        return { models, quotaByModel }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        if (signal?.aborted || i >= urls.length - 1) throw lastError
      }
    }

    throw lastError ?? new Error('fetchAvailableModels failed on all Antigravity endpoints')
  }

  /**
   * Streams a DSH `GenerateOptions` turn directly over HTTPS (Cloud Code `v1internal` via OAuth,
   * or direct Gemini `v1beta` when `authMethod === 'gemini-api-key'`).
   */
  async *stream(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) {
      throw new LlmError('Antigravity HTTP request aborted', 'ABORTED')
    }

    if (this.deps.config.authMethod === 'gemini-api-key') {
      yield* this.streamViaGeminiApiKey(options)
      return
    }

    yield* this.streamViaCloudCode(options)
  }

  private async *streamViaGeminiApiKey(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    const apiKey = resolveGeminiApiKey(this.deps.config.apiKeyEnv)
    if (!apiKey) {
      throw new LlmError(
        `Missing Gemini API key (${this.deps.config.apiKeyEnv || 'GEMINI_API_KEY'}). Set the environment variable or switch authMethod to oauth-personal.`,
        'MISSING_CREDENTIAL',
      )
    }

    const innerRequest = await buildGeminiInnerRequest(
      options,
      this.deps.config,
      this.deps.resolveAttachments?.(),
      false,
    )
    const modelName = options.model.replace(/^models\//, '')
    const url = `${GEMINI_API_KEY_BASE_URL}/v1beta/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse`

    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(innerRequest),
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) {
        throw new LlmError('Gemini API request aborted', 'ABORTED', { cause: error })
      }
      throw new LlmError(
        `Gemini API network request failed: ${error instanceof Error ? error.message : String(error)}`,
        'TRANSPORT',
        { cause: error },
      )
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new LlmError(extractUpstreamErrorMessage(body, res.status), classifyHttpErrorCode(res.status, body), {
        status: res.status,
      })
    }

    yield* parseAntigravitySseToStreamChunks(res, options.model, options.signal)
  }

  private async *streamViaCloudCode(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    let auth: ResolvedHttpAuthContext
    try {
      auth = await this.deps.authManager.getValidAuth({ signal: options.signal })
    } catch (error) {
      if (options.signal?.aborted) {
        throw new LlmError('Antigravity HTTP request aborted', 'ABORTED', { cause: error })
      }
      const msg = error instanceof Error ? error.message : String(error)
      const isMissing = /not signed in/i.test(msg)
      throw new LlmError(msg, isMissing ? 'MISSING_CREDENTIAL' : 'AUTH', { cause: error })
    }

    const innerRequest = await buildGeminiInnerRequest(
      options,
      this.deps.config,
      this.deps.resolveAttachments?.(),
      true,
    )
    const baseUrls = getForwardBaseUrls(this.deps.config.cloudCodeBaseUrls)
    let retriedAuth = false
    let retriedSignature = false

    const makeBody = (): string => {
      const envelope: V1InternalRequest = {
        project: auth.projectId,
        requestId: `agent-${randomUUID()}`,
        userAgent: 'antigravity',
        requestType: 'agent',
        model: options.model.replace(/^models\//, ''),
        request: innerRequest,
      }
      return JSON.stringify(envelope)
    }

    let lastFailure: LlmError | undefined

    for (let urlIdx = 0; urlIdx < baseUrls.length; urlIdx++) {
      const baseUrl = baseUrls[urlIdx]!
      const url = `${baseUrl}/v1internal:streamGenerateContent?alt=sse`

      let res: Response
      try {
        res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${auth.accessToken}`,
            'user-agent': this.userAgent,
          },
          body: makeBody(),
          signal: options.signal,
        })
      } catch (error) {
        if (options.signal?.aborted) {
          throw new LlmError('Antigravity HTTP request aborted', 'ABORTED', { cause: error })
        }
        lastFailure = new LlmError(
          `Antigravity Cloud Code network error (${baseUrl}): ${error instanceof Error ? error.message : String(error)}`,
          'TRANSPORT',
          { cause: error },
        )
        if (urlIdx < baseUrls.length - 1) continue
        throw lastFailure
      }

      if (res.ok) {
        yield* parseAntigravitySseToStreamChunks(res, options.model, options.signal)
        return
      }

      const body = await res.text().catch(() => '')

      // 401 Unauthorized -> force refresh OAuth token once and retry on same endpoint
      if (res.status === 401 && !retriedAuth) {
        retriedAuth = true
        try {
          auth = await this.deps.authManager.getValidAuth({ forceRefresh: true, signal: options.signal })
          urlIdx -= 1
          continue
        } catch (refreshError) {
          throw new LlmError(
            `Antigravity token refresh failed after HTTP 401: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`,
            'AUTH',
            { status: 401, cause: refreshError },
          )
        }
      }

      // 400 corrupted thoughtSignature on Gemini -> clean to dummy signature once and retry
      if (
        res.status === 400 &&
        !retriedSignature &&
        isGeminiFamilyModel(options.model) &&
        isSignatureErrorBody(body) &&
        sanitizeThoughtSignaturesToDummy(innerRequest)
      ) {
        retriedSignature = true
        urlIdx -= 1
        continue
      }

      lastFailure = new LlmError(
        extractUpstreamErrorMessage(body, res.status),
        classifyHttpErrorCode(res.status, body),
        { status: res.status },
      )

      if (shouldFallbackEndpoint(res.status) && urlIdx < baseUrls.length - 1) {
        continue
      }

      throw lastFailure
    }

    throw lastFailure ?? new LlmError('Antigravity Cloud Code request failed', 'TRANSPORT')
  }
}
