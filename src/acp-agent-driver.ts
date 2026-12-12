import { resolve as resolvePath } from 'node:path'
import type {
  ContentBlock as AcpContentBlock,
  PermissionOption,
  PermissionOptionKind,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  StopReason,
  ToolCall as AcpToolCall,
  ToolCallUpdate as AcpToolCallUpdate,
} from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import {
  agentEvents,
  type Agent,
  type AgentCancelCause,
  type AgentStatus,
  type CancelOptions,
  type InboxTarget,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmError,
  createToolResultMessage,
  type ContentBlock,
  type LlmCallConfig,
  type LlmFailure,
  type ModelMessageSource,
  type ReasoningEffortId,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets/types'
import type {
  EpochHeader,
  RequestContext,
  Session,
  SessionEvent,
  SessionSeq,
  TurnEndReason,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-user-approval'
import { AgyAcpConnection } from './acp-client.js'
import {
  AcpAssistantStream,
  acpToolArgsJson,
  acpToolName,
  acpToolResultContent,
  buildHistoryDeltaText,
  promptBlocksFromUserMessage,
  summarizeToolText,
  toLlmTokenUsage,
  type AttachmentReader,
} from './acp-stream.js'
import {
  AcpSessionStore,
  buildAntigravityEnv,
  syncUserGeminiCustomizations,
} from './desktop-auth.js'
import { ensureAntigravityBinary } from './installation.js'
import { resolveSupportedEffort, type AntigravityModelCatalog } from './llm-catalog.js'
import type { AntigravityPluginConfig } from './types.js'

export interface AntigravityDriverDeps {
  readonly ctx: Context
  readonly config: AntigravityPluginConfig
  readonly dshHome: string
  readonly isolatedDir: string
  readonly catalog: AntigravityModelCatalog
  readonly sessionStore: AcpSessionStore
}

interface ActiveToolRecord {
  readonly callId: ToolCallId
  readonly blockIndex: number
  argsEmitted: boolean
  name: string
  title: string
  kind?: AcpToolCall['kind']
  rawInput?: unknown
  rawOutput?: unknown
  content?: AcpToolCallUpdate['content']
  status?: AcpToolCallUpdate['status']
  callSeq?: SessionSeq
  resultCommitted: boolean
}

interface OpenStepState {
  readonly step: number
  readonly stream: AcpAssistantStream
  readonly tools: ActiveToolRecord[]
  readonly toolMap: Map<string, ActiveToolRecord>
  readonly pendingAfterTools: Array<{ readonly kind: 'text' | 'thought'; readonly text: string }>
  attemptCommitted: boolean
  closed: boolean
}

function isToolTerminalStatus(status: AcpToolCallUpdate['status']): boolean {
  return status === 'completed' || status === 'failed'
}

/**
 * Self-contained implementations matching DSH's `canonicalHeader` / `headerEquals`
 * across 0.2.2-rc.5 (`@deepseek-ai/dsh-session`), 0.2.3-alpha.3, and 0.2.3-alpha.4
 * (where they moved to `@deepseek-ai/dsh-session-store`).
 */
function callConfigEquals(a: LlmCallConfig, b: LlmCallConfig): boolean {
  if (
    a.provider !== b.provider ||
    a.model !== b.model ||
    a.reasoningEffort !== b.reasoningEffort ||
    a.temperature !== b.temperature ||
    a.maxTokens !== b.maxTokens
  ) {
    return false
  }
  if (a.stop === undefined || b.stop === undefined) return a.stop === b.stop
  return a.stop.length === b.stop.length && a.stop.every((item, idx) => item === b.stop?.[idx])
}

function canonicalHeader(header: EpochHeader): EpochHeader {
  const adapterDefaults = header.adapterDefaults
  return {
    config: header.config,
    ...(adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true
      ? { adapterDefaults }
      : {}),
    ...(header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {}),
  }
}

function headerEquals(a: EpochHeader, b: EpochHeader): boolean {
  if (
    !callConfigEquals(a.config, b.config) ||
    a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort ||
    a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens
  ) {
    return false
  }
  const at = a.tools ?? []
  const bt = b.tools ?? []
  return (
    at.length === bt.length &&
    at.every((tool, idx) => JSON.stringify(tool) === JSON.stringify(bt[idx]))
  )
}

interface ClaimableInbox {
  claim?: (target: InboxTarget, turn: number) => UserMessage[]
  returnClaims?: () => void
}

function findPermissionOption(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOptionKind[],
): PermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind)
    if (match) return match
  }
  return undefined
}

function readPermissionMode(ctx: Context, session: Session): string | undefined {
  try {
    const projections = ctx.get('sessionProjections')
    if (!projections) return undefined
    const snap = projections.snapshot(session, new Set(['permissions'] as const))
    return snap.values.permissions?.currentValue
  } catch {
    return undefined
  }
}

function readCurrentConfigValue(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  configId: string,
): string | undefined {
  if (!configOptions) return undefined
  const found = configOptions.find((opt) => opt.id === configId && opt.type === 'select')
  return found && found.type === 'select' ? found.currentValue : undefined
}

function maxTurnFromEvents(events: readonly SessionEvent[]): number {
  let maxTurn = 0
  for (const event of events) {
    if (event.type === 'turn/start' && event.data.turn > maxTurn) {
      maxTurn = event.data.turn
    }
  }
  return maxTurn
}

function lastSyncedSeqForAntigravity(
  events: readonly SessionEvent[],
  providerId: string,
): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'assistant/message' && event.data.message.source.provider === providerId) {
      return (event.seq as number) + 1
    }
  }
  return 0
}

function toTurnEndReason(stopReason: StopReason, cancelCause?: AgentCancelCause): TurnEndReason {
  if (stopReason === 'cancelled') {
    return { kind: 'aborted', reason: cancelCause ?? { kind: 'user' } }
  }
  if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
    return { kind: 'max-tokens' }
  }
  if (stopReason === 'refusal') {
    return {
      kind: 'error',
      error: { message: 'Model refused to continue the response.', code: 'CONTENT_REFUSED' },
    }
  }
  return { kind: 'completed' }
}

function extractAcpErrorText(error: unknown): { readonly rpcCode?: number; readonly message: string } {
  if (!(error instanceof Error)) {
    return { message: String(error) }
  }
  const rpcCode =
    'code' in error && typeof (error as { code?: unknown }).code === 'number'
      ? (error as { code: number }).code
      : undefined
  const data = 'data' in error ? (error as { data?: unknown }).data : undefined
  const parts: string[] = [error.message]

  if (typeof data === 'string' && data) {
    parts.push(data)
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const key of ['details', 'message', 'reason', 'error']) {
      if (typeof obj[key] === 'string' && obj[key]) parts.push(obj[key])
    }
    if (parts.length === 1) {
      try {
        parts.push(JSON.stringify(data))
      } catch {
        // Ignore unserializable data.
      }
    }
  }

  if (error.cause instanceof Error && error.cause.message) {
    parts.push(error.cause.message)
  }

  const combined = [...new Set(parts.filter((p) => p.trim().length > 0))].join(' — ')
  return { rpcCode, message: combined || 'Antigravity ACP error' }
}

function sameCwd(left: string, right: string): boolean {
  const a = resolvePath(left)
  const b = resolvePath(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function classifyAcpFailure(error: unknown): LlmFailure {
  if (error instanceof LlmError) return error.failure
  const { rpcCode, message } = extractAcpErrorText(error)
  if (
    rpcCode === -32000 ||
    /auth|login|sign[- ]?in|unauthenticated|unauthorized|credential|401/i.test(message)
  ) {
    return {
      message:
        `Antigravity authentication required (${message}). ` +
        `Sign in via Plugins -> dsh-plugin-antigravity (DSH 0.2.3+), type \`/antigravity login\` in chat, or run \`antigravity acp --login\`.`,
      code: 'ACCOUNT_SIGN_IN_REQUIRED',
    }
  }
  if (rpcCode === -32800 || /abort|cancel/i.test(message)) {
    return { message, code: 'ABORTED' }
  }
  if (/rate[- ]?limit|429/i.test(message)) {
    return { message, code: 'RATE_LIMIT' }
  }
  if (/quota|billing/i.test(message)) {
    return { message, code: 'QUOTA' }
  }
  return { message, code: 'TRANSPORT' }
}

/**
 * Per-agent routing controller attached in-place onto a `ReactLoopAgent`.
 * Routes turns dynamically between the inner `ReactLoopAgent` (DeepSeek/HTTP adapters)
 * and `antigravity acp` according to `agent.model.current()?.provider`.
 */
export class AgyAcpAgentController {
  private readonly dispatch
  private readonly origStatus: () => AgentStatus
  private readonly origSend: Agent['send']
  private readonly origCancel: Agent['cancel']
  private readonly origWhenIdle: Agent['whenIdle']
  private readonly origRunMaintenance: Agent['runMaintenance']

  private connection: AgyAcpConnection | undefined
  private acpSessionId: string | undefined
  private acpCwd: string | undefined
  private liveConfigOptions: readonly SessionConfigOption[] | undefined
  private appliedModel: string | undefined
  private appliedEffort: ReasoningEffortId | undefined
  private lastSyncedSeq = 0
  private needsFullHistoryReplay = false
  private attemptCounter = 0
  private localStreamRevision = 0
  private headerLoggedThisLifecycle = false

  private running = false
  private disposed = false
  private wakePending = false
  private steerRequested = false
  private deferredAgyInputs: UserMessage[] = []
  private awaitingNativeIdle = false
  private activeAbort: AbortController | undefined
  private activeCancelCause: AgentCancelCause | undefined
  private activeTurnState: {
    readonly turn: number
    readonly selection: Readonly<ModelSelection>
    openStep: OpenStepState | undefined
  } | undefined
  private idlePromise: Promise<void> | undefined
  private resolveIdle: (() => void) | undefined
  private maintenancePromise: Promise<unknown> | undefined
  private detachPreStepGuard: (() => void) | undefined
  private readonly savedOwnDescriptors = new Map<
    string,
    PropertyDescriptor | undefined
  >()

  constructor(
    private readonly agent: Agent,
    private readonly deps: AntigravityDriverDeps,
  ) {
    this.dispatch = agentEvents(deps.ctx, agent)

    const proto = Object.getPrototypeOf(agent) as object
    const statusDesc =
      Object.getOwnPropertyDescriptor(agent, 'status') ??
      Object.getOwnPropertyDescriptor(proto, 'status')
    this.origStatus = () => (statusDesc?.get ? (statusDesc.get.call(agent) as AgentStatus) : 'idle')
    this.origSend = agent.send.bind(agent)
    this.origCancel = agent.cancel.bind(agent)
    this.origWhenIdle = agent.whenIdle.bind(agent)
    this.origRunMaintenance = agent.runMaintenance.bind(agent)

    this.lastSyncedSeq = lastSyncedSeqForAntigravity(
      agent.session.snapshotEvents(),
      deps.config.providerId,
    )

    this.installHooks()
  }

  get isActive(): boolean {
    return this.running
  }

  private installHooks(): void {
    const hookedKeys = [
      'status',
      'send',
      'followup',
      'steer',
      'inject',
      'cancel',
      'whenIdle',
      'runMaintenance',
    ] as const
    for (const key of hookedKeys) {
      this.savedOwnDescriptors.set(key, Object.getOwnPropertyDescriptor(this.agent, key))
    }

    Object.defineProperty(this.agent, 'status', {
      configurable: true,
      enumerable: true,
      get: (): AgentStatus => (this.running ? 'running' : this.origStatus()),
    })

    this.agent.send = (message, target, wakeup) => this.handleSend(message, target, wakeup)
    this.agent.followup = (message) => this.handleSend(message, 'next-turn', true)
    this.agent.steer = (message) => this.handleSend(message, 'next-step', true)
    this.agent.inject = (message) => this.handleSend(message, 'next-step', false)
    this.agent.cancel = (cause, options) => this.handleCancel(cause, options)
    this.agent.whenIdle = () => this.handleWhenIdle()
    this.agent.runMaintenance = <T>(task: (signal: AbortSignal) => Promise<T>) =>
      this.handleRunMaintenance(task)

    // Guard against ReactLoopAgent picking up an Antigravity turn if the model was switched
    // while native DeepSeek already had queued messages in `agent.inbox`.
    this.detachPreStepGuard = this.agent.ctx.on('agent/pre-step', (payload, next) => {
      if (
        !this.running &&
        !this.disposed &&
        payload.modelSelection.provider === this.deps.config.providerId
      ) {
        const userMsgs = payload.messages.filter(
          (msg) => (msg.source.kind as string) !== 'runtime-context',
        )
        if (userMsgs.length > 0) {
          this.deferredAgyInputs.push(...userMsgs)
          this.scheduleDeferredDrain()
        }
        return Promise.resolve({ kind: 'reject' as const })
      }
      return next()
    })
  }

  private uninstallHooks(): void {
    for (const [key, desc] of this.savedOwnDescriptors) {
      try {
        if (desc === undefined) {
          delete (this.agent as unknown as Record<string, unknown>)[key]
        } else {
          Object.defineProperty(this.agent, key, desc)
        }
      } catch {
        // Ignore if agent object is non-configurable or already frozen during shutdown.
      }
    }
    this.savedOwnDescriptors.clear()
  }

  private scheduleDeferredDrain(): void {
    if (this.awaitingNativeIdle || this.disposed) return
    this.awaitingNativeIdle = true
    void this.origWhenIdle().finally(() => {
      this.awaitingNativeIdle = false
      if (this.disposed || this.deferredAgyInputs.length === 0) return
      const queued = this.deferredAgyInputs.splice(0, this.deferredAgyInputs.length)
      for (const msg of queued) {
        this.agent.inbox.splice('next-turn', Infinity, 0, [msg])
      }
      if (this.maintenancePromise !== undefined) {
        this.wakePending = true
        return
      }
      if (this.isAntigravitySelected()) {
        this.kickTurnLoop()
      } else {
        this.handoffRemainingInboxToNative()
      }
    })
  }

  private isAntigravitySelected(): boolean {
    return this.agent.model.current()?.provider === this.deps.config.providerId
  }

  private nextStreamRevision(): number {
    const internal = this.agent as unknown as { assistantStreamRevision?: unknown }
    if (typeof internal.assistantStreamRevision === 'number') {
      internal.assistantStreamRevision += 1
      return internal.assistantStreamRevision
    }
    this.localStreamRevision += 1
    return this.localStreamRevision
  }

  private allocateTurnNumber(): number {
    const next = maxTurnFromEvents(this.agent.session.snapshotEvents()) + 1
    return next
  }

  private syncOrigLastTurn(turn: number): void {
    const internal = this.agent as unknown as {
      phase?: { kind?: string; lastTurn?: number }
    }
    if (internal.phase && internal.phase.kind === 'idle' && typeof internal.phase.lastTurn === 'number') {
      if (turn > internal.phase.lastTurn) {
        internal.phase = { kind: 'idle', lastTurn: turn }
      }
    }
  }

  private enterRunning(): void {
    if (this.running) return
    this.running = true
    this.idlePromise = new Promise<void>((resolve) => {
      this.resolveIdle = resolve
    })
    this.dispatch.emit('agent/status', { status: 'running' })
  }

  private leaveRunning(): void {
    if (!this.running) return
    this.running = false
    const resolve = this.resolveIdle
    this.resolveIdle = undefined
    this.idlePromise = undefined
    this.dispatch.emit('agent/status', { status: 'idle' })
    resolve?.()
  }

  private handleSend(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (!wakeup) {
      this.origSend(message, target, false)
      return
    }
    if (this.disposed) return

    const routeToAgy = this.isAntigravitySelected()
    const origRunning = this.origStatus() !== 'idle'

    if (!this.running && !origRunning && !routeToAgy) {
      this.origSend(message, target, true)
      return
    }

    if (this.running) {
      const wakingAfterAbort = Boolean(this.activeAbort?.signal.aborted)
      if (target === 'next-step' && !wakingAfterAbort && routeToAgy) {
        this.agent.inbox.splice('next-step', Infinity, 0, [message])
        this.requestSteerInterrupt()
        return
      }
      this.agent.inbox.splice('next-turn', Infinity, 0, [message])
      this.wakePending = true
      return
    }

    if (origRunning) {
      // Wait for in-flight native turn to finish; keep Antigravity messages out of ReactLoopAgent's
      // inbox so its internal turn loop exits cleanly instead of invoking AntigravityLlmAdapter.stream().
      if (!routeToAgy) {
        this.origSend(message, target, true)
        return
      }
      this.deferredAgyInputs.push(message)
      this.scheduleDeferredDrain()
      return
    }

    // Idle and Antigravity selected (even if maintenance is running: hold behind maintenance).
    this.agent.inbox.splice(target, Infinity, 0, [message])
    if (this.maintenancePromise !== undefined) {
      this.wakePending = true
      return
    }
    this.kickTurnLoop()
  }

  private requestSteerInterrupt(): void {
    if (!this.running || this.steerRequested) return
    this.steerRequested = true
    if (this.connection && this.acpSessionId) {
      void this.connection.cancel(this.acpSessionId).catch(() => {})
    }
  }

  private handleCancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (!options.keepInbox) {
      this.deferredAgyInputs = []
    }
    if (!this.running) {
      this.origCancel(cause, options)
      return
    }
    try {
      if (!options.keepInbox) {
        this.wakePending = false
        this.steerRequested = false
        this.agent.inbox.clear()
      }
    } finally {
      if (!this.activeCancelCause) {
        this.activeCancelCause = cause
      }
      this.activeAbort?.abort(cause)
      if (this.connection && this.acpSessionId) {
        void this.connection.cancel(this.acpSessionId).catch(() => {})
      }
      this.origCancel(cause, { ...options, keepInbox: true })
    }
  }

  private async handleWhenIdle(): Promise<void> {
    while (true) {
      await this.origWhenIdle()
      if (this.idlePromise) {
        await this.idlePromise
      }
      if (this.maintenancePromise) {
        await this.maintenancePromise.catch(() => {})
      }
      if (
        !this.running &&
        this.origStatus() === 'idle' &&
        !this.maintenancePromise &&
        !this.awaitingNativeIdle &&
        this.deferredAgyInputs.length === 0
      ) {
        return
      }
      if (this.awaitingNativeIdle) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
  }

  private handleRunMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.running || this.origStatus() !== 'idle') {
      throw new Error(`agent "${this.agent.session.id}": runMaintenance called while driver is running`)
    }
    const surfaceGenBefore = this.agent.session.surface.contentGeneration
    const promise = this.origRunMaintenance(task)
    this.maintenancePromise = promise
    void promise.finally(() => {
      if (this.maintenancePromise === promise) {
        this.maintenancePromise = undefined
      }
      // Rewind or compaction replaces the DSH session surface; invalidate cached ACP session
      // so the next Antigravity turn starts cleanly from the rewritten history.
      if (this.agent.session.surface.contentGeneration !== surfaceGenBefore) {
        this.invalidateAcpSessionForHistoryReset()
      }
      if (this.wakePending && !this.running && !this.disposed) {
        this.wakePending = false
        if (this.isAntigravitySelected()) {
          this.kickTurnLoop()
        } else {
          this.handoffRemainingInboxToNative()
        }
      }
    })
    return promise
  }

  private invalidateAcpSessionForHistoryReset(): void {
    const conn = this.connection
    this.connection = undefined
    this.acpSessionId = undefined
    this.liveConfigOptions = undefined
    this.appliedModel = undefined
    this.appliedEffort = undefined
    this.lastSyncedSeq = 0
    this.needsFullHistoryReplay = true
    this.deps.sessionStore.delete(String(this.agent.session.id))
    if (conn) {
      void conn.dispose().catch(() => {})
    }
  }

  private kickTurnLoop(): void {
    if (this.running || this.disposed) return
    this.enterRunning()
    void this.driveTurns().catch(() => {
      // Failures are emitted via agent/error & turn/end inside driveTurns.
    })
  }

  private async driveTurns(): Promise<void> {
    try {
      while (!this.disposed) {
        const hasPending =
          this.agent.inbox.nextTurn.length > 0 || this.agent.inbox.nextStep.length > 0
        if (!hasPending) break

        if (!this.isAntigravitySelected()) {
          this.leaveRunning()
          this.handoffRemainingInboxToNative()
          return
        }

        await this.runSingleTurn()
      }
    } finally {
      if (this.running) {
        this.leaveRunning()
      }
    }
  }

  /**
   * When queued turns remain in `agent.inbox` after switching away from Antigravity,
   * re-inject the next turn item through `ReactLoopAgent` so native drivers wake up cleanly.
   */
  private handoffRemainingInboxToNative(): void {
    const nextTurns = this.agent.inbox.nextTurn
    if (nextTurns.length > 0) {
      const [first] = this.agent.inbox.splice('next-turn', 0, 1, [])
      if (first) {
        this.origSend(first, 'next-turn', true)
      }
      return
    }
    const nextSteps = this.agent.inbox.nextStep
    if (nextSteps.length > 0) {
      const [first] = this.agent.inbox.splice('next-step', 0, 1, [])
      if (first) {
        this.origSend(first, 'next-step', true)
      }
    }
  }

  private async runSingleTurn(): Promise<void> {
    if (this.agent.inbox.nextTurn.length === 0 && this.agent.inbox.nextStep.length === 0) return

    const selection = this.agent.model.current()
    if (!selection) {
      throw new Error('Cannot start Antigravity turn without an active model selection')
    }

    const turn = this.allocateTurnNumber()
    this.activeCancelCause = undefined
    this.steerRequested = false
    this.activeAbort = new AbortController()
    const signal = this.activeAbort.signal

    this.agent.session.append('turn/start', { turn })
    const claimed = this.claimInboxMessages('next-turn', turn)
    if (claimed.length === 0) {
      this.agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      this.syncOrigLastTurn(turn)
      return
    }

    let stepNum = 1
    let stepOpened = false
    let turnEndReason: TurnEndReason = { kind: 'completed' }
    let pendingInputs = claimed

    try {
      while (pendingInputs.length > 0) {
        const stepState = this.openStep(turn, stepNum, selection)
        stepOpened = true
        this.activeTurnState = { turn, selection, openStep: stepState }

        if (stepNum === 1) {
          this.recordRequestEnvelope(selection)
        }

        const seqBeforeCurrentInput = this.agent.session.seq
        for (const msg of pendingInputs) {
          this.agent.session.append('user/message', msg, { surfaceOp: 'append' })
        }

        const { sessionId, fullReplayRequired } = await this.ensureConnectedSession(selection, signal)
        const historyPrefix = buildHistoryDeltaText(
          this.agent.session.snapshotEvents(),
          fullReplayRequired ? 0 : this.lastSyncedSeq,
          this.deps.config.providerId,
          {
            includeAllProviders: fullReplayRequired,
            beforeSeq: seqBeforeCurrentInput,
          },
        )

        const primaryMsg = pendingInputs[pendingInputs.length - 1]!
        const extraMsgs = pendingInputs.slice(0, -1)
        const combinedPrefixParts: string[] = []
        if (historyPrefix) combinedPrefixParts.push(historyPrefix)
        for (const extra of extraMsgs) {
          const text = extra.content
            .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
          if (text) combinedPrefixParts.push(text)
        }
        const combinedPrefix =
          combinedPrefixParts.length > 0 ? combinedPrefixParts.join('\n\n') : undefined

        const acpPrompt = await this.convertMessageToAcpPrompt(
          primaryMsg,
          combinedPrefix,
          signal,
        )

        const promptResponse = await this.connection!.prompt(sessionId, acpPrompt, signal)
        this.lastSyncedSeq = this.agent.session.seq
        this.needsFullHistoryReplay = false

        const usage = toLlmTokenUsage(promptResponse.usage)
        if (usage) {
          this.activeTurnState.openStep?.stream.pushUsage(usage)
        }

        const isCancelled = promptResponse.stopReason === 'cancelled' || signal.aborted
        this.finalizeCurrentStep(
          isCancelled ? 'cancelled' : 'completed',
          selection,
          promptResponse.stopReason,
        )

        if (this.steerRequested && !signal.aborted && this.agent.inbox.nextStep.length > 0) {
          this.steerRequested = false
          pendingInputs = this.claimInboxMessages('next-step', turn)
          stepNum = (this.activeTurnState.openStep?.step ?? stepNum) + 1
          continue
        }

        turnEndReason = toTurnEndReason(promptResponse.stopReason, this.activeCancelCause)
        break
      }
    } catch (error) {
      if (!stepOpened) {
        ;(this.agent.inbox as unknown as ClaimableInbox).returnClaims?.()
      }
      const aborted = signal.aborted && !this.steerRequested
      const currentOpen = this.activeTurnState?.openStep
      if (aborted) {
        if (currentOpen) {
          this.finalizeCurrentStep('cancelled', selection, 'cancelled')
        }
        turnEndReason = { kind: 'aborted', reason: this.activeCancelCause ?? { kind: 'user' } }
      } else {
        const failure = classifyAcpFailure(error)
        if (currentOpen) {
          this.finalizeCurrentStep('error', selection, 'end_turn', failure)
        }
        if (failure.code === 'ACCOUNT_SIGN_IN_REQUIRED' || !this.connection?.isAlive) {
          const deadConn = this.connection
          this.connection = undefined
          this.acpSessionId = undefined
          this.liveConfigOptions = undefined
          this.appliedModel = undefined
          this.appliedEffort = undefined
          if (deadConn) {
            await deadConn.dispose()
          }
        }
        this.dispatch.emit('agent/error', { turn, step: stepNum, error })
        turnEndReason = { kind: 'error', error: failure }
      }
    } finally {
      this.activeTurnState = undefined
      this.activeAbort = undefined
      this.steerRequested = false
      this.agent.session.append('turn/end', { turn, reason: turnEndReason })
      this.syncOrigLastTurn(turn)
    }
  }

  private claimInboxMessages(target: InboxTarget, turn: number): UserMessage[] {
    const claimable = this.agent.inbox as unknown as ClaimableInbox
    if (typeof claimable.claim === 'function') {
      return claimable.claim(target, turn)
    }
    const claimed: UserMessage[] = []
    if (this.agent.inbox.nextStep.length > 0) {
      claimed.push(...this.agent.inbox.splice('next-step', 0, Infinity, []))
    }
    if (target === 'next-turn' && this.agent.inbox.nextTurn.length > 0) {
      claimed.push(...this.agent.inbox.splice('next-turn', 0, 1, []))
    }
    for (const message of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message, turn })
    }
    return claimed
  }

  private openStep(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
  ): OpenStepState {
    this.agent.session.append('step/start', { turn, step })
    this.attemptCounter += 1
    const stream = new AcpAssistantStream(
      this.agent.session.id,
      this.attemptCounter,
      () => this.nextStreamRevision(),
      turn,
      step,
      (frame) => this.dispatch.emit('agent/assistant-stream', { frame }),
    )
    stream.start()
    return {
      step,
      stream,
      tools: [],
      toolMap: new Map(),
      pendingAfterTools: [],
      attemptCommitted: false,
      closed: false,
    }
  }

  private recordRequestEnvelope(selection: Readonly<ModelSelection>): void {
    const config: LlmCallConfig = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort !== undefined
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
      ...(this.agent.options.maxTokens !== undefined
        ? { maxTokens: this.agent.options.maxTokens }
        : {}),
    }
    const nextHeader: EpochHeader = canonicalHeader({ config })
    const prevHeader = this.agent.session.requestHeader()
    if (!prevHeader) {
      this.agent.session.append('request/header', { header: nextHeader, reason: 'initial' })
    } else if (!this.headerLoggedThisLifecycle) {
      this.agent.session.append('request/header', { header: nextHeader, reason: 'resume' })
    } else if (!headerEquals(prevHeader, nextHeader)) {
      this.agent.session.append('request/header', { header: nextHeader, reason: 'change' })
    }
    this.headerLoggedThisLifecycle = true

    const resolvedModel = this.deps.catalog.resolve(selection.model)
    const prevCtx = this.agent.session.requestContext()
    const nextCtx: RequestContext = {
      provider: selection.provider,
      model: selection.model,
      ...(resolvedModel.contextWindow !== undefined
        ? { contextWindow: resolvedModel.contextWindow }
        : {}),
    }
    if (
      !prevCtx ||
      prevCtx.provider !== nextCtx.provider ||
      prevCtx.model !== nextCtx.model ||
      prevCtx.contextWindow !== nextCtx.contextWindow
    ) {
      this.agent.session.append('request/context', nextCtx)
    }
  }

  private ensureMutableOpenStep(): OpenStepState | undefined {
    const state = this.activeTurnState
    if (!state) return undefined
    if (state.openStep && !state.openStep.attemptCommitted && !state.openStep.closed) {
      return state.openStep
    }
    const nextStepNum = (state.openStep?.step ?? 0) + 1
    if (state.openStep && !state.openStep.closed) {
      this.closeOpenStep(state.openStep, state.turn)
    }
    const nextStep = this.openStep(state.turn, nextStepNum, state.selection)
    state.openStep = nextStep
    return nextStep
  }

  private allToolsSettled(stepState: OpenStepState): boolean {
    return stepState.tools.length > 0 && stepState.tools.every((tool) => isToolTerminalStatus(tool.status))
  }

  private hasPendingUnsettledTools(stepState: OpenStepState | undefined): boolean {
    if (!stepState || stepState.closed || stepState.tools.length === 0) return false
    return stepState.tools.some((tool) => !isToolTerminalStatus(tool.status))
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const update = notification.update
    if (update.sessionUpdate === 'config_option_update') {
      this.liveConfigOptions = update.configOptions
      if (this.deps.catalog.updateFromConfigOptions(update.configOptions)) {
        this.deps.ctx.emit('llm/models-updated', this.deps.config.providerId)
      }
      return
    }

    if (update.sessionUpdate === 'usage_update') {
      // Usage updates on ACP carry window stats (`used` / `size`); token usage comes on PromptResponse.
      return
    }

    if (update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content.type === 'text') {
        const current = this.activeTurnState?.openStep
        if (this.hasPendingUnsettledTools(current)) {
          current!.pendingAfterTools.push({ kind: 'thought', text: update.content.text })
          return
        }
        const step = this.ensureMutableOpenStep()
        step?.stream.pushReasoningDelta(update.content.text)
      }
      return
    }

    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content.type === 'text') {
        const current = this.activeTurnState?.openStep
        if (this.hasPendingUnsettledTools(current)) {
          current!.pendingAfterTools.push({ kind: 'text', text: update.content.text })
          return
        }
        const step = this.ensureMutableOpenStep()
        step?.stream.pushTextDelta(update.content.text)
      }
      return
    }

    if (update.sessionUpdate === 'tool_call') {
      const current = this.activeTurnState?.openStep
      const existing = current && !current.closed && !current.attemptCommitted
        ? current.toolMap.get(update.toolCallId)
        : undefined
      if (existing && current) {
        if (update.name) existing.name = update.name
        if (update.title) existing.title = update.title
        if (update.kind) existing.kind = update.kind
        if (update.rawInput !== undefined) existing.rawInput = update.rawInput
        if (update.rawOutput !== undefined) existing.rawOutput = update.rawOutput
        if (update.content !== undefined) existing.content = update.content
        if (update.status !== undefined) existing.status = update.status
        if (this.allToolsSettled(current)) {
          this.commitCompletedToolBatch(current)
        }
        return
      }

      const step = this.ensureMutableOpenStep()
      if (!step) return
      const callId = brandString<ToolCallId>(update.toolCallId)
      const name = acpToolName(update)
      const started = step.stream.startToolCall(callId, name, update.rawInput)
      const record: ActiveToolRecord = {
        callId,
        blockIndex: started.index,
        argsEmitted: started.argsEmitted,
        name,
        title: update.title,
        kind: update.kind,
        rawInput: update.rawInput,
        rawOutput: update.rawOutput,
        content: update.content,
        status: update.status,
        resultCommitted: false,
      }
      step.tools.push(record)
      step.toolMap.set(update.toolCallId, record)
      if (this.allToolsSettled(step)) {
        this.commitCompletedToolBatch(step)
      }
      return
    }

    if (update.sessionUpdate === 'tool_call_update') {
      const current = this.activeTurnState?.openStep
      let record = current && !current.closed ? current.toolMap.get(update.toolCallId) : undefined
      let targetStep = current

      if (!record) {
        targetStep = this.ensureMutableOpenStep()
        if (!targetStep) return
        const callId = brandString<ToolCallId>(update.toolCallId)
        const name = acpToolName(update)
        const started = targetStep.stream.startToolCall(callId, name, update.rawInput)
        record = {
          callId,
          blockIndex: started.index,
          argsEmitted: started.argsEmitted,
          name,
          title: update.title ?? name,
          kind: update.kind ?? undefined,
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          content: update.content,
          status: update.status,
          resultCommitted: false,
        }
        targetStep.tools.push(record)
        targetStep.toolMap.set(update.toolCallId, record)
      } else {
        if (update.name) record.name = update.name
        if (update.title) record.title = update.title
        if (update.kind) record.kind = update.kind
        if (update.rawInput !== undefined) record.rawInput = update.rawInput
        if (update.rawOutput !== undefined) record.rawOutput = update.rawOutput
        if (update.content !== undefined) record.content = update.content
        if (update.status !== undefined) record.status = update.status
      }

      if (targetStep && !targetStep.closed && this.allToolsSettled(targetStep)) {
        this.commitCompletedToolBatch(targetStep)
      }
    }
  }

  private commitCompletedToolBatch(stepState: OpenStepState): void {
    const turnState = this.activeTurnState
    if (!turnState || stepState.closed) return

    if (!stepState.attemptCommitted) {
      this.commitAssistantAndToolCalls(stepState, turnState.selection, 'tool-calls')
    }
    for (const tool of stepState.tools) {
      this.commitToolCompletion(stepState, tool)
    }
    this.closeOpenStep(stepState, turnState.turn)

    if (stepState.pendingAfterTools.length > 0) {
      const buffered = stepState.pendingAfterTools.splice(0, stepState.pendingAfterTools.length)
      const nextStep = this.ensureMutableOpenStep()
      if (nextStep) {
        for (const chunk of buffered) {
          if (chunk.kind === 'thought') nextStep.stream.pushReasoningDelta(chunk.text)
          else nextStep.stream.pushTextDelta(chunk.text)
        }
      }
    }
  }

  private commitAssistantAndToolCalls(
    stepState: OpenStepState,
    selection: Readonly<ModelSelection>,
    reason: 'tool-calls' | 'stop',
  ): void {
    if (stepState.attemptCommitted || !this.activeTurnState) return
    const turn = this.activeTurnState.turn

    for (const tool of stepState.tools) {
      const argsJson = acpToolArgsJson(tool)
      stepState.stream.finishToolCall(
        tool.blockIndex,
        tool.callId,
        tool.name,
        argsJson,
        tool.argsEmitted,
      )
      tool.argsEmitted = true
    }

    stepState.stream.pushFinish({ kind: reason })
    const source: Omit<ModelMessageSource, 'kind'> = {
      provider: selection.provider,
      model: selection.model,
    }
    const message = stepState.stream.message(source)
    const usage = stepState.stream.usage

    stepState.stream.settle('assistant/message', () =>
      this.agent.session.append(
        'assistant/message',
        {
          turn,
          step: stepState.step,
          message,
          stream: stepState.stream.streamRecords(),
          ...(usage !== undefined ? { usage } : {}),
        },
        { surfaceOp: 'append' },
      ).seq,
    )

    for (const tool of stepState.tools) {
      const callEvent = this.agent.session.append('tool/call', {
        turn,
        step: stepState.step,
        callId: tool.callId,
        name: tool.name,
        arguments: acpToolArgsJson(tool),
      })
      tool.callSeq = callEvent.seq
    }

    stepState.attemptCommitted = true
  }

  private commitToolCompletion(stepState: OpenStepState, tool: ActiveToolRecord): void {
    if (tool.resultCommitted || !this.activeTurnState) return
    const turn = this.activeTurnState.turn

    if (!stepState.attemptCommitted) {
      this.commitAssistantAndToolCalls(stepState, this.activeTurnState.selection, 'tool-calls')
    }

    const blocks = acpToolResultContent(tool)
    const isError = tool.status === 'failed'
    const resultMsg = createToolResultMessage({
      callId: tool.callId,
      content: blocks,
      isError,
    })

    this.agent.session.append(
      'tool/result',
      {
        turn,
        step: stepState.step,
        message: resultMsg,
        ...(isError
          ? {
              error: {
                name: 'AcpToolError',
                code: 'TOOL_FAILED',
                reason: summarizeToolText(blocks),
              },
            }
          : {}),
      },
      {
        surfaceOp: 'append',
        ...(tool.callSeq !== undefined ? { sourceEventSeqs: [tool.callSeq] } : {}),
      },
    )
    tool.resultCommitted = true
  }

  private finalizeCurrentStep(
    outcome: 'completed' | 'cancelled' | 'error',
    selection: Readonly<ModelSelection>,
    stopReason: StopReason,
    failure?: LlmFailure,
  ): void {
    const turnState = this.activeTurnState
    const stepState = turnState?.openStep
    if (!turnState || !stepState || stepState.closed) return

    if (!stepState.attemptCommitted) {
      if (outcome === 'cancelled') {
        const prefix = stepState.stream.interruptedBlocks()
        stepState.stream.pushFinish({
          kind: 'aborted',
          failure: { message: 'Cancelled by user.', code: 'ABORTED' },
        })
        if (prefix.length > 0) {
          // Use interruptedMessage() so uncommitted tool-call blocks are never persisted without paired tool/results.
          const message = stepState.stream.interruptedMessage({
            provider: selection.provider,
            model: selection.model,
          })
          const usage = stepState.stream.usage
          stepState.stream.settle('assistant/message', () =>
            this.agent.session.append(
              'assistant/message',
              {
                turn: turnState.turn,
                step: stepState.step,
                message,
                stream: stepState.stream.streamRecords(),
                ...(usage !== undefined ? { usage } : {}),
                interrupted: true,
              },
              { surfaceOp: 'append' },
            ).seq,
          )
        } else {
          stepState.stream.settle('assistant/attempt', () =>
            this.agent.session.append('assistant/attempt', {
              turn: turnState.turn,
              step: stepState.step,
              stream: stepState.stream.streamRecords(),
            }).seq,
          )
        }
        this.closeOpenStep(stepState, turnState.turn)
        return
      }

      if (outcome === 'error') {
        stepState.stream.pushFinish({
          kind: 'error',
          failure: failure ?? { message: 'Antigravity ACP error', code: 'TRANSPORT' },
        })
        stepState.stream.settle('assistant/attempt', () =>
          this.agent.session.append('assistant/attempt', {
            turn: turnState.turn,
            step: stepState.step,
            stream: stepState.stream.streamRecords(),
          }).seq,
        )
        this.closeOpenStep(stepState, turnState.turn)
        return
      }

      // Normal completion
      if (stepState.tools.length > 0) {
        this.commitAssistantAndToolCalls(stepState, selection, 'tool-calls')
      } else {
        const blocks = stepState.stream.blocks()
        if (blocks.length > 0) {
          stepState.stream.pushFinish({
            kind: stopReason === 'max_tokens' ? 'max-tokens' : 'stop',
          })
          const message = stepState.stream.message({
            provider: selection.provider,
            model: selection.model,
          })
          const usage = stepState.stream.usage
          stepState.stream.settle('assistant/message', () =>
            this.agent.session.append(
              'assistant/message',
              {
                turn: turnState.turn,
                step: stepState.step,
                message,
                stream: stepState.stream.streamRecords(),
                ...(usage !== undefined ? { usage } : {}),
              },
              { surfaceOp: 'append' },
            ).seq,
          )
        } else {
          stepState.stream.pushFinish({ kind: 'stop' })
          stepState.stream.settle('assistant/attempt', () =>
            this.agent.session.append('assistant/attempt', {
              turn: turnState.turn,
              step: stepState.step,
              stream: stepState.stream.streamRecords(),
            }).seq,
          )
        }
      }
    }

    // Ensure every committed tool/call in this step gets a paired tool/result before step/end.
    for (const tool of stepState.tools) {
      if (tool.callSeq !== undefined && !tool.resultCommitted) {
        const aborted = outcome !== 'completed'
        const fallbackBlocks: ContentBlock[] = aborted
          ? [{ type: 'text', text: 'Tool execution interrupted before completion.' }]
          : acpToolResultContent(tool)
        const resultMsg = createToolResultMessage({
          callId: tool.callId,
          content: fallbackBlocks,
          isError: aborted || tool.status === 'failed',
        })
        this.agent.session.append(
          'tool/result',
          {
            turn: turnState.turn,
            step: stepState.step,
            message: resultMsg,
            ...(aborted || tool.status === 'failed'
              ? {
                  error: {
                    name: aborted ? 'AcpTurnInterruptedError' : 'AcpToolError',
                    code: aborted ? 'ABORTED' : 'TOOL_FAILED',
                    reason: summarizeToolText(fallbackBlocks),
                  },
                }
              : {}),
          },
          {
            surfaceOp: 'append',
            sourceEventSeqs: [tool.callSeq],
          },
        )
        tool.resultCommitted = true
      }
    }

    this.closeOpenStep(stepState, turnState.turn)

    // Flush any text/thought buffered behind an unfinished tool batch on normal completion.
    if (outcome === 'completed' && stepState.pendingAfterTools.length > 0) {
      const buffered = stepState.pendingAfterTools.splice(0, stepState.pendingAfterTools.length)
      const tailStep = this.ensureMutableOpenStep()
      if (tailStep) {
        for (const chunk of buffered) {
          if (chunk.kind === 'thought') tailStep.stream.pushReasoningDelta(chunk.text)
          else tailStep.stream.pushTextDelta(chunk.text)
        }
        this.finalizeCurrentStep('completed', selection, stopReason)
      }
    }
  }

  private closeOpenStep(stepState: OpenStepState, turn: number): void {
    if (stepState.closed) return
    stepState.closed = true
    if (!stepState.stream.ended) {
      stepState.stream.abandon()
    }
    this.agent.session.append('step/end', { turn, step: stepState.step })
  }

  private async handlePermissionRequest(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const mode = readPermissionMode(this.deps.ctx, this.agent.session)
    if (mode === 'danger-full-access') {
      const allowOpt = findPermissionOption(request.options, ['allow_always', 'allow_once'])
      if (allowOpt) {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
      }
    }

    const approval = this.deps.ctx.get('approval')
    if (!approval) {
      return { outcome: { outcome: 'cancelled' } }
    }

    const toolName = acpToolName(request.toolCall)
    const reason = request.toolCall.title || `Allow Antigravity to execute ${toolName}?`
    const outcome = await approval.request({
      agent: this.agent,
      toolName,
      callId: brandString<ToolCallId>(request.toolCall.toolCallId),
      reason,
      displayReason: { en: reason },
      signal: this.activeAbort?.signal,
    })

    if (outcome === 'allowed-once') {
      const allowOpt = findPermissionOption(request.options, ['allow_once', 'allow_always'])
      if (allowOpt) {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
      }
    }

    if (outcome === 'rejected') {
      const rejectOpt = findPermissionOption(request.options, ['reject_once', 'reject_always'])
      if (rejectOpt) {
        return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
      }
    }

    return { outcome: { outcome: 'cancelled' } }
  }

  private async ensureConnectedSession(
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<{ readonly sessionId: string; readonly fullReplayRequired: boolean }> {
    const cwd = this.agent.session.header.cwd ?? process.cwd()

    if (this.connection && this.connection.isAlive && this.acpSessionId && this.acpCwd && sameCwd(this.acpCwd, cwd)) {
      await this.syncModelAndEffort(this.connection, this.acpSessionId, selection, signal)
      return { sessionId: this.acpSessionId, fullReplayRequired: false }
    }

    if (this.connection) {
      await this.connection.dispose()
      this.connection = undefined
      this.acpSessionId = undefined
      this.liveConfigOptions = undefined
      this.appliedModel = undefined
      this.appliedEffort = undefined
    }

    const binaryPath = await ensureAntigravityBinary({
      dshHome: this.deps.dshHome,
      explicitPath: this.deps.config.binaryPath,
      autoDownload: this.deps.config.autoDownload,
      signal,
    })

    if (this.deps.config.linkUserSkills) {
      syncUserGeminiCustomizations(this.deps.isolatedDir)
    }

    const env = buildAntigravityEnv({
      isolatedDir: this.deps.isolatedDir,
      authMethod: this.deps.config.authMethod,
      apiKeyEnv: this.deps.config.apiKeyEnv,
    })

    const mode = readPermissionMode(this.deps.ctx, this.agent.session)
    const conn = new AgyAcpConnection({
      binaryPath,
      cwd,
      isolatedDir: this.deps.isolatedDir,
      appDataDir: this.deps.config.appDataDir,
      env,
      disableTelemetry: this.deps.config.disableTelemetry,
      dangerouslySkipPermissions: mode === 'danger-full-access',
      callbacks: {
        onSessionUpdate: (notification) => this.handleSessionUpdate(notification),
        onRequestPermission: (req) => this.handlePermissionRequest(req),
        onExit: () => {
          if (this.connection === conn) {
            this.connection = undefined
            this.acpSessionId = undefined
            this.liveConfigOptions = undefined
          }
        },
      },
    })

    try {
      const init = await conn.initialize(signal)
      const advertisedAuth = init.authMethods ?? []
      if (advertisedAuth.some((m) => m.id === this.deps.config.authMethod)) {
        try {
          await conn.authenticate(this.deps.config.authMethod, signal)
        } catch (authError) {
          const { rpcCode } = extractAcpErrorText(authError)
          // Ignore -32601 (Method not found) on minimal/mock ACP servers without authenticate.
          if (rpcCode !== -32601) throw authError
        }
      }

      const dshSessionId = String(this.agent.session.id)
      const stored = this.deps.sessionStore.get(dshSessionId)
      let acpSessionId: string | undefined
      let configOptions: readonly SessionConfigOption[] | null | undefined
      let fullReplayRequired = this.needsFullHistoryReplay

      if (stored && sameCwd(stored.cwd, cwd)) {
        try {
          const resumed = await conn.resumeOrLoadSession({
            sessionId: stored.acpSessionId,
            cwd,
            signal,
          })
          acpSessionId = stored.acpSessionId
          configOptions = resumed.configOptions
        } catch {
          // Persisted ACP session expired or not found; fall back to newSession + full history replay.
          this.deps.sessionStore.delete(dshSessionId)
          this.lastSyncedSeq = 0
          fullReplayRequired = true
        }
      } else if (this.lastSyncedSeq > 0) {
        // Session log has earlier Antigravity turns (e.g. forked/copied session or cwd changed)
        // with no matching ACP session mapping -> replay full conversation into fresh ACP session.
        this.lastSyncedSeq = 0
        fullReplayRequired = true
      }

      if (!acpSessionId) {
        const created = await conn.newSession({
          cwd,
          systemPromptAppend: this.deps.config.systemPromptAppend,
          signal,
        })
        acpSessionId = created.sessionId
        configOptions = created.configOptions
        this.deps.sessionStore.set(dshSessionId, {
          acpSessionId,
          cwd,
          updatedAt: Date.now(),
        })
      }

      this.connection = conn
      this.acpSessionId = acpSessionId
      this.acpCwd = cwd
      if (configOptions) {
        this.liveConfigOptions = configOptions
        if (this.deps.catalog.updateFromConfigOptions(configOptions)) {
          this.deps.ctx.emit('llm/models-updated', this.deps.config.providerId)
        }
      }

      await this.syncModelAndEffort(conn, acpSessionId, selection, signal)
      return { sessionId: acpSessionId, fullReplayRequired }
    } catch (error) {
      await conn.dispose()
      throw error
    }
  }

  private async syncModelAndEffort(
    conn: AgyAcpConnection,
    acpSessionId: string,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<void> {
    const modelConfigId = this.deps.catalog.getModelConfigId()
    const currentModel = readCurrentConfigValue(this.liveConfigOptions, modelConfigId)
    if (selection.model !== this.appliedModel && selection.model !== currentModel) {
      const res = await conn.setConfigOption(acpSessionId, modelConfigId, selection.model, signal)
      this.liveConfigOptions = res.configOptions
      this.appliedModel = selection.model
      if (this.deps.catalog.updateFromConfigOptions(res.configOptions)) {
        this.deps.ctx.emit('llm/models-updated', this.deps.config.providerId)
      }
    } else {
      this.appliedModel = selection.model
    }

    if (selection.reasoningEffort) {
      const thoughtConfigId = this.deps.catalog.getThoughtConfigId()
      const resolvedEffort = resolveSupportedEffort(
        this.liveConfigOptions,
        thoughtConfigId,
        selection.reasoningEffort,
      )
      const currentEffort = readCurrentConfigValue(this.liveConfigOptions, thoughtConfigId)
      if (
        resolvedEffort !== undefined &&
        resolvedEffort !== this.appliedEffort &&
        resolvedEffort !== currentEffort
      ) {
        const res = await conn.setConfigOption(
          acpSessionId,
          thoughtConfigId,
          resolvedEffort,
          signal,
        )
        this.liveConfigOptions = res.configOptions
        this.appliedEffort = resolvedEffort as ReasoningEffortId
        if (this.deps.catalog.updateFromConfigOptions(res.configOptions)) {
          this.deps.ctx.emit('llm/models-updated', this.deps.config.providerId)
        }
      } else if (resolvedEffort !== undefined) {
        this.appliedEffort = resolvedEffort as ReasoningEffortId
      }
    }
  }

  private async convertMessageToAcpPrompt(
    message: UserMessage,
    historyPrefix: string | undefined,
    signal: AbortSignal,
  ): Promise<AcpContentBlock[]> {
    const attachments = (this.deps.ctx.get as (name: string) => AttachmentReader | undefined)(
      'attachments',
    )
    const llm = this.deps.ctx.get('llm')
    return promptBlocksFromUserMessage(message, {
      attachments,
      fileRequestText: llm
        ? (ref: FileAttachmentRef) => llm.fileRequestText(ref)
        : undefined,
      historyPrefix,
      signal,
    })
  }

  /**
   * Recycles the underlying `antigravity acp` child process (for example after sign-in,
   * sign-out, or CLI version update) while keeping this controller hooked to the live Agent.
   */
  async resetConnection(): Promise<void> {
    if (this.disposed) return
    const conn = this.connection
    this.connection = undefined
    this.acpSessionId = undefined
    this.acpCwd = undefined
    if (conn) {
      await conn.dispose().catch(() => {})
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.detachPreStepGuard?.()
    this.detachPreStepGuard = undefined
    this.deferredAgyInputs = []
    if (this.running) {
      this.handleCancel({ kind: 'disposed' }, { keepInbox: true })
    }
    this.uninstallHooks()
    const conn = this.connection
    this.connection = undefined
    this.acpSessionId = undefined
    if (conn) {
      await conn.dispose()
    }
  }
}
