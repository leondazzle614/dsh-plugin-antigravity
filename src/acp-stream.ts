import type {
  ContentBlock as AcpContentBlock,
  ToolCall as AcpToolCall,
  ToolCallContent as AcpToolCallContent,
  ToolCallUpdate as AcpToolCallUpdate,
  Usage as AcpUsage,
} from '@agentclientprotocol/sdk'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  createAssistantMessage,
  type AssistantMessage,
  type AssistantStreamRecord,
  type ContentBlock,
  type FinishReason,
  type LlmAttemptId,
  type ModelMessageSource,
  type TextBlock,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'

/**
 * Self-contained replacement for `@deepseek-ai/dsh-llm/message#extractTextContent`,
 * which was not exported until DSH 0.2.3-alpha.1 (absent in 0.2.2-rc.5).
 */
export function extractTextContent(
  blocks: readonly ContentBlock[],
  options?: { readonly separator?: string; readonly trim?: boolean },
): string {
  const separator = options?.separator ?? ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text)
    }
  }
  const joined = parts.join(separator)
  return options?.trim ? joined.trim() : joined
}

export interface AttachmentReader {
  readImage(
    ref: ImageAttachmentRef,
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly ref: { readonly mediaType: string } }>
}

interface OpenBlock {
  readonly index: number
  readonly blockType: 'text' | 'reasoning' | 'tool-call'
  textBuffer?: string
}

/**
 * Coordinates live `agent/assistant-stream` publication alongside compact durable
 * `AssistantStreamRecord[]` encoding and `BlockAssembler` message materialization.
 */
export class AcpAssistantStream {
  readonly attemptId: LlmAttemptId
  private readonly accumulator = new AssistantStreamAccumulator()
  private readonly assembler = new BlockAssembler()
  private chunkIndex = 0
  private nextBlockIndex = 0
  private activeBlock: OpenBlock | undefined
  private started = false
  private _ended = false
  private finishPushed = false

  constructor(
    sessionId: SessionId,
    attemptNumber: number,
    private readonly nextRevision: () => number,
    readonly turn: number,
    readonly step: number,
    private readonly emitFrame: (frame: AssistantStreamFrame) => void,
  ) {
    this.attemptId = brandString<LlmAttemptId>(`${sessionId}:acp:${attemptNumber}`)
  }

  get ended(): boolean {
    return this._ended
  }

  get hasContent(): boolean {
    return this.chunkIndex > 0
  }

  get usage(): TokenUsage | undefined {
    return this.assembler.usage
  }

  get finish(): FinishReason {
    return this.assembler.finish
  }

  start(): void {
    if (this.started || this._ended) return
    this.started = true
    this.emitFrame({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  pushTextDelta(text: string): void {
    if (!text || this._ended) return
    this.ensureOpenTextLikeBlock('text')
    if (this.activeBlock) {
      this.activeBlock.textBuffer = (this.activeBlock.textBuffer ?? '') + text
      this.pushChunk({
        type: 'text-delta',
        index: this.activeBlock.index,
        text,
      })
    }
  }

  pushReasoningDelta(text: string): void {
    if (!text || this._ended) return
    this.ensureOpenTextLikeBlock('reasoning')
    if (this.activeBlock) {
      this.activeBlock.textBuffer = (this.activeBlock.textBuffer ?? '') + text
      this.pushChunk({
        type: 'reasoning-delta',
        index: this.activeBlock.index,
        text,
      })
    }
  }

  startToolCall(
    callId: ToolCallId,
    name: string,
    rawInput?: unknown,
  ): { readonly index: number; readonly argsEmitted: boolean } {
    this.closeActiveTextBlock()
    if (!this.started) this.start()

    const index = this.nextBlockIndex++
    this.pushChunk({
      type: 'block-start',
      index,
      blockType: 'tool-call',
    })

    let argsEmitted = false
    let initialDelta = ''
    if (rawInput !== undefined) {
      initialDelta = serializeRawInput(rawInput)
      argsEmitted = true
    }

    this.pushChunk({
      type: 'tool-call-delta',
      index,
      id: callId,
      name,
      argumentsDelta: initialDelta,
    })

    return { index, argsEmitted }
  }

  finishToolCall(
    index: number,
    callId: ToolCallId,
    name: string,
    argsJson: string,
    argsAlreadyEmitted: boolean,
  ): void {
    if (this._ended) return
    if (!argsAlreadyEmitted) {
      this.pushChunk({
        type: 'tool-call-delta',
        index,
        id: callId,
        argumentsDelta: argsJson,
      })
    }
    this.pushChunk({
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id: callId,
        name,
        arguments: argsJson,
      },
    })
  }

  pushUsage(usage: TokenUsage): void {
    if (this._ended) return
    this.closeActiveTextBlock()
    if (!this.started) this.start()
    this.pushChunk({ type: 'usage', usage })
  }

  pushFinish(reason: FinishReason): void {
    if (this._ended || this.finishPushed) return
    this.finishPushed = true
    this.closeActiveTextBlock()
    if (!this.started) this.start()
    this.pushChunk({ type: 'finish', reason })
  }

  closeActiveTextBlock(): void {
    if (!this.activeBlock) return
    const block = this.activeBlock
    this.activeBlock = undefined
    if (block.blockType === 'text') {
      this.pushChunk({
        type: 'block-end',
        index: block.index,
        block: { type: 'text', text: block.textBuffer ?? '' },
      })
    } else if (block.blockType === 'reasoning') {
      this.pushChunk({
        type: 'block-end',
        index: block.index,
        block: { type: 'reasoning', text: block.textBuffer ?? '' },
      })
    }
  }

  blocks(): ContentBlock[] {
    return this.assembler.blocks()
  }

  interruptedBlocks(): ContentBlock[] {
    return this.assembler.interruptedBlocks()
  }

  message(source: Omit<ModelMessageSource, 'kind'>): AssistantMessage {
    return this.assembler.message(source)
  }

  interruptedMessage(source: Omit<ModelMessageSource, 'kind'>): AssistantMessage {
    return createAssistantMessage({
      content: this.interruptedBlocks(),
      source,
    })
  }

  streamRecords(): AssistantStreamRecord[] {
    return [...this.accumulator.snapshot()]
  }

  settle(
    eventType: 'assistant/message' | 'assistant/attempt',
    append: () => SessionSeq,
  ): void {
    if (this._ended) return
    if (!this.started) this.start()
    this.closeActiveTextBlock()
    const seq = append()
    this._ended = true
    this.emitFrame({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex,
      outcome: {
        kind: 'committed',
        eventType,
        seq,
      },
    })
  }

  abandon(): void {
    if (!this.started || this._ended) return
    this._ended = true
    this.emitFrame({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex,
      outcome: { kind: 'abandoned' },
    })
  }

  private ensureOpenTextLikeBlock(blockType: 'text' | 'reasoning'): void {
    if (!this.started) this.start()
    if (this.activeBlock?.blockType === blockType) return
    this.closeActiveTextBlock()
    const index = this.nextBlockIndex++
    this.activeBlock = { index, blockType, textBuffer: '' }
    this.pushChunk({
      type: 'block-start',
      index,
      blockType,
    })
  }

  private pushChunk(chunk: Parameters<BlockAssembler['push']>[0]): void {
    if (this._ended) return
    const timed = this.accumulator.push({
      time: Date.now(),
      chunk,
    })
    this.assembler.push(timed.chunk)
    this.emitFrame({
      type: 'chunk',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex++,
      time: timed.time,
      chunk: timed.chunk,
    })
  }
}

function serializeRawInput(rawInput: unknown): string {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed)
        return rawInput
      } catch {
        // Fall through to safe JSON encoding when input is not valid JSON.
      }
    }
    return JSON.stringify({ input: rawInput })
  }
  try {
    return JSON.stringify(rawInput ?? {}) ?? '{}'
  } catch {
    return JSON.stringify({ input: String(rawInput) })
  }
}

export function toLlmTokenUsage(usage: AcpUsage | null | undefined): TokenUsage | undefined {
  if (!usage) return undefined
  const out: TokenUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedReadTokens !== null && usage.cachedReadTokens !== undefined
      ? { cacheReadTokens: usage.cachedReadTokens }
      : {}),
    ...(usage.cachedWriteTokens !== null && usage.cachedWriteTokens !== undefined
      ? { cacheWriteTokens: usage.cachedWriteTokens }
      : {}),
    ...(usage.thoughtTokens !== null && usage.thoughtTokens !== undefined
      ? { reasoningTokens: usage.thoughtTokens }
      : {}),
  }
  return out
}

export function acpToolName(
  call: Pick<AcpToolCall | AcpToolCallUpdate, 'name' | 'title' | 'kind'>,
): string {
  return call.name || call.title || call.kind || 'antigravity_tool'
}

export function acpToolArgsJson(
  call: Pick<AcpToolCall | AcpToolCallUpdate, 'rawInput' | 'title' | 'kind'>,
): string {
  if (call.rawInput !== undefined) {
    return serializeRawInput(call.rawInput)
  }
  return JSON.stringify({
    ...(call.title ? { title: call.title } : {}),
    ...(call.kind ? { kind: call.kind } : {}),
  })
}

function formatAcpContentBlock(block: AcpContentBlock): TextBlock {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      return { type: 'text', text: `[image ${block.mimeType}]` }
    case 'audio':
      return { type: 'text', text: `[audio ${block.mimeType}]` }
    case 'resource_link':
      return { type: 'text', text: `[resource ${block.name}: ${block.uri}]` }
    case 'resource':
      return {
        type: 'text',
        text: 'text' in block.resource
          ? block.resource.text
          : `[resource ${block.resource.uri}]`,
      }
  }
}

export function acpToolResultContent(
  update: Pick<AcpToolCallUpdate, 'content' | 'rawOutput' | 'title' | 'status'>,
): ContentBlock[] {
  const blocks: ContentBlock[] = []

  if (update.content) {
    for (const item of update.content) {
      blocks.push(...toolContentItemToBlocks(item))
    }
  }

  if (blocks.length === 0 && update.rawOutput !== undefined && update.rawOutput !== null) {
    const formatted =
      typeof update.rawOutput === 'string'
        ? update.rawOutput
        : JSON.stringify(update.rawOutput, null, 2)
    if (formatted) {
      blocks.push({ type: 'text', text: formatted })
    }
  }

  if (blocks.length === 0) {
    const label = update.status === 'failed' ? 'Failed' : 'Completed'
    blocks.push({
      type: 'text',
      text: update.title ? `${label}: ${update.title}` : `${label}.`,
    })
  }

  return blocks
}

function toolContentItemToBlocks(item: AcpToolCallContent): ContentBlock[] {
  switch (item.type) {
    case 'content':
      return [formatAcpContentBlock(item.content)]
    case 'diff': {
      const oldLen = item.oldText?.length ?? 0
      const header = item.oldText == null ? `Created file ${item.path}` : `Updated file ${item.path} (previous ${oldLen} chars)`
      return [{ type: 'text', text: `${header}\n\`\`\`\n${item.newText}\n\`\`\`` }]
    }
    case 'terminal':
      return [{ type: 'text', text: `[terminal: ${item.terminalId}]` }]
  }
}

export function summarizeToolText(blocks: readonly ContentBlock[]): string {
  const text = extractTextContent(blocks, { separator: '\n', trim: true })
  return text || 'Tool execution failed.'
}

/**
 * Formats conversation messages created since `afterSeq` (and before `beforeSeq`)
 * so switching models mid-session—or recreating an expired/rewound ACP session—
 * preserves seamless context across backends.
 */
export function buildHistoryDeltaText(
  events: readonly SessionEvent[],
  afterSeq: number,
  antigravityProviderId: string,
  options?: {
    readonly includeAllProviders?: boolean
    readonly beforeSeq?: number
  },
): string | undefined {
  const includeAll = options?.includeAllProviders === true
  const beforeSeq = options?.beforeSeq ?? Number.POSITIVE_INFINITY
  const lines: string[] = []
  let activeProvider: string | undefined

  // Seed provider context from events before `afterSeq` so failed turns on
  // unchanged Antigravity headers never look like another provider's turn.
  for (const event of events) {
    if ((event.seq as number) >= afterSeq) break
    if (event.type === 'request/context') {
      activeProvider = event.data.provider
    } else if (event.type === 'request/header') {
      activeProvider = event.data.header.config.provider
    } else if (event.type === 'assistant/message') {
      activeProvider = event.data.message.source.provider
    }
  }

  for (const event of events) {
    const seq = event.seq as number
    if (seq >= beforeSeq) break

    if (event.type === 'request/context') {
      activeProvider = event.data.provider
    } else if (event.type === 'request/header') {
      activeProvider = event.data.header.config.provider
    } else if (event.type === 'assistant/message') {
      activeProvider = event.data.message.source.provider
    }

    if (seq < afterSeq) continue

    if (event.type === 'user/message') {
      if (!includeAll && activeProvider === antigravityProviderId) continue
      const text = extractTextContent(event.data.content, { separator: '\n', trim: true })
      if (text) lines.push(`[User]: ${text}`)
      continue
    }

    if (event.type === 'assistant/message') {
      const source = event.data.message.source
      if (!includeAll && source.provider === antigravityProviderId) continue
      const text = extractTextContent(event.data.message.content, { separator: '\n', trim: true })
      const toolNames = event.data.message.content
        .filter((b): b is Extract<ContentBlock, { type: 'tool-call' }> => b.type === 'tool-call')
        .map((b) => b.name)
      const parts: string[] = []
      if (text) parts.push(text)
      if (toolNames.length > 0) parts.push(`[Called tools: ${toolNames.join(', ')}]`)
      if (parts.length > 0) {
        lines.push(`[Assistant (${source.provider}/${source.model})]: ${parts.join('\n')}`)
      }
      continue
    }

    if (event.type === 'tool/result') {
      if (!includeAll && activeProvider === antigravityProviderId) continue
      const text = extractTextContent(event.data.message.content, { separator: '\n', trim: true })
      if (text) {
        const clipped = text.length > 2000 ? `${text.slice(0, 2000)}…` : text
        lines.push(`[Tool result]: ${clipped}`)
      }
    }
  }

  if (lines.length === 0) return undefined
  const tag = includeAll ? 'conversation_history_replay' : 'conversation_context_from_other_model'
  return `<${tag}>\n${lines.join('\n\n')}\n</${tag}>`
}

export async function promptBlocksFromUserMessage(
  message: UserMessage,
  options: {
    readonly attachments?: AttachmentReader
    readonly fileRequestText?: (ref: FileAttachmentRef) => string
    readonly historyPrefix?: string
    readonly signal?: AbortSignal
  },
): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = []

  if (options.historyPrefix) {
    blocks.push({ type: 'text', text: options.historyPrefix })
  }

  for (const part of message.content) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'image') {
      if (!part.offloaded && options.attachments) {
        try {
          const stored = await options.attachments.readImage(part.attachment, options.signal)
          blocks.push({
            type: 'image',
            data: Buffer.from(stored.bytes).toString('base64'),
            mimeType: stored.ref.mediaType,
          })
          continue
        } catch {
          // Fall back to placeholder text if attachment bytes cannot be read.
        }
      }
      const label = part.attachment.name ?? part.attachment.attachmentId
      blocks.push({ type: 'text', text: `[Attached image: ${label}]` })
      continue
    }
    if (part.type === 'file') {
      const fileText =
        options.fileRequestText?.(part.attachment) ??
        `[Attached file: ${part.attachment.name} (${part.attachment.bytes} bytes)]`
      blocks.push({ type: 'text', text: fileText })
      continue
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' })
  }
  return blocks
}
