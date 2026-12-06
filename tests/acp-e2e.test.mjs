import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as CheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { interruptedTurnClosers, validateSessionLog } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import AntigravityPlugin from '../lib/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const mockAcpBinary = resolve(__dirname, 'helpers/mock-acp-agent.mjs')
chmodSync(mockAcpBinary, 0o755)

class StubDeepSeekAdapter extends LlmAdapter {
  constructor(delayMs = 0) {
    super()
    this.requests = []
    this.delayMs = delayMs
  }

  providerInfo(provider) {
    return { id: provider, name: 'Mock DeepSeek' }
  }

  async listModels(provider) {
    return [
      {
        provider,
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        inputModalities: ['text'],
      },
    ]
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text'],
      context: { contextWindow: 128000 },
    }
  }

  async *stream(options) {
    this.requests.push({
      model: options.model,
      messages: options.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
    })
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs))
    }
    const userMsgs = options.messages.filter((m) => m.role === 'user')
    const lastText = userMsgs.at(-1)?.content?.find((b) => b.type === 'text')?.text ?? ''
    const reply = `DS(${options.model}): seen=${options.messages.length}; last="${lastText}"`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createTestHarness(workDir, extraConfig = {}) {
  const ctx = new Context()
  const persistenceRoot = join(workDir, 'sessions')
  const geminiDir = join(workDir, 'gemini-isolated')
  const acpLogFile = join(workDir, 'acp-log.json')
  const acpStateFile = join(workDir, 'acp-state.json')

  const origStateEnv = process.env.MOCK_ACP_STATE_FILE
  const origLogEnv = process.env.MOCK_ACP_LOG_FILE
  const origDelayEnv = process.env.MOCK_ACP_STREAM_DELAY_MS
  process.env.MOCK_ACP_STATE_FILE = acpStateFile
  process.env.MOCK_ACP_LOG_FILE = acpLogFile
  process.env.MOCK_ACP_STREAM_DELAY_MS = '15'

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
  await ctx.plugin(CheckpointPolicy)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AntigravityPlugin, {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    binaryPath: mockAcpBinary,
    geminiDir,
    autoDownload: false,
    linkUserSkills: false,
    authMethod: 'oauth-personal',
    systemPromptAppend: 'Always verify changes carefully.',
    ...extraConfig,
  })

  // Trigger readiness on LlmRuntime / AgentLoop
  const deepseekAdapter = new StubDeepSeekAdapter()
  ctx.llm.registerAdapter(['deepseek'], deepseekAdapter)

  const cleanup = async () => {
    await ctx.fiber.dispose()
    if (origStateEnv === undefined) delete process.env.MOCK_ACP_STATE_FILE
    else process.env.MOCK_ACP_STATE_FILE = origStateEnv
    if (origLogEnv === undefined) delete process.env.MOCK_ACP_LOG_FILE
    else process.env.MOCK_ACP_LOG_FILE = origLogEnv
    if (origDelayEnv === undefined) delete process.env.MOCK_ACP_STREAM_DELAY_MS
    else process.env.MOCK_ACP_STREAM_DELAY_MS = origDelayEnv
  }

  return { ctx, deepseekAdapter, geminiDir, acpLogFile, cleanup }
}

function makeUserInput(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

test('AgentFactory router dynamically switches deepseek <-> antigravity in one session with streaming, tools, and approvals', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-e2e-'))
  const harness = await createTestHarness(workDir)
  const { ctx, deepseekAdapter, geminiDir, acpLogFile } = harness

  try {
    // 1. Check initial catalog before ACP connection starts
    const providers = ctx.llm.listProviders()
    assert.equal(providers.some((p) => p.id === 'antigravity'), true)
    assert.equal(providers.some((p) => p.id === 'deepseek'), true)

    const initialModels = await ctx.llm.listModels('antigravity')
    assert.equal(initialModels.some((m) => m.id === 'gemini-4-hydrogen'), true)
    const resolved = await ctx.llm.resolveModelInfo('antigravity', 'gemini-4-hydrogen')
    assert.equal(resolved.context?.contextWindow, 1_000_000)
    assert.equal(resolved.reasoning?.efforts.some((e) => e.id === 'high'), true)

    // Watch live frames, catalog updates, and approval asks
    const streamFrames = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      streamFrames.push(frame)
    })

    let modelsUpdatedCount = 0
    ctx.on('llm/models-updated', (provider) => {
      if (provider === 'antigravity') modelsUpdatedCount += 1
    })

    const approvalAsks = []
    ctx.on('approval/request', async (req) => {
      approvalAsks.push({ toolName: req.toolName, callId: req.callId, reason: req.reason })
      return 'allowed-once'
    })

    // 2. Create live Agent starting on DeepSeek (exact pattern of dsh web)
    const sessionId = brandString('sess-e2e-routing')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir },
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const { agent } = handle

    // Wait briefly for inner AgentLoop initialization if async, then run Turn 1 on DeepSeek
    agent.followup(makeUserInput('Hello DeepSeek on Turn 1'))
    await agent.whenIdle()
    assert.equal(deepseekAdapter.requests.length, 1)
    assert.equal(agent.status, 'idle')

    // 3. Switch live model to Antigravity WITHOUT recreating the Agent!
    agent.model.select({
      provider: 'antigravity',
      model: brandString('gemini-4-neon'),
      reasoningEffort: brandString('high'),
    })

    agent.followup(makeUserInput('Now inspect the workspace [TRIGGER_TOOL]'))
    await agent.whenIdle()
    assert.equal(agent.status, 'idle')

    // Verify ACP child process received isolated env & prior DeepSeek conversation history
    assert.equal(existsSync(acpLogFile), true)
    const acpLog = JSON.parse(readFileSync(acpLogFile, 'utf8'))
    assert.equal(acpLog.env.GEMINI_HOME, geminiDir)
    assert.equal(acpLog.env.AGY_ACP_FORCE_FILE_STORAGE, '1')
    assert.equal(acpLog.systemPromptAppend, 'Always verify changes carefully.')
    assert.equal(acpLog.turns.length, 1)
    assert.equal(acpLog.turns[0].model, 'gemini-4-neon')
    assert.equal(acpLog.turns[0].effort, 'high')
    assert.match(acpLog.turns[0].prompt, /<conversation_context_from_other_model>/)
    assert.match(acpLog.turns[0].prompt, /Hello DeepSeek on Turn 1/)
    assert.match(acpLog.turns[0].prompt, /Now inspect the workspace \[TRIGGER_TOOL\]/)

    // Verify permission request flowed through ApprovalService
    assert.equal(approvalAsks.length, 1)
    assert.equal(approvalAsks[0].toolName, 'run_shell')
    assert.equal(approvalAsks[0].callId, 'mock-tool-1')

    // Verify live model catalog refreshed from mock ACP session's configOptions
    assert.equal(modelsUpdatedCount >= 1, true)
    const liveModels = await ctx.llm.listModels('antigravity')
    assert.equal(liveModels.some((m) => m.id === 'gemini-4-platinum'), true)

    // Verify real-time streaming frames & paired tool/call + tool/result events
    assert.equal(streamFrames.some((f) => f.type === 'start'), true)
    assert.equal(streamFrames.some((f) => f.type === 'end' && f.outcome.kind === 'committed'), true)

    const eventsAfterAgy = agent.session.snapshotEvents()
    validateSessionLog(agent.session.header, eventsAfterAgy)
    assert.deepEqual(interruptedTurnClosers(eventsAfterAgy), [])

    const toolResults = eventsAfterAgy.filter((e) => e.type === 'tool/result')
    assert.equal(toolResults.length, 1)
    assert.equal(toolResults[0].data.message.content[0].text, 'TOOL_OK: output=42')

    const agyAssistantMsgs = eventsAfterAgy.filter(
      (e) => e.type === 'assistant/message' && e.data.message.source.provider === 'antigravity',
    )
    assert.equal(agyAssistantMsgs.length, 2) // Step 1 (pre-tool + tool-call) & Step 2 (post-tool answer)
    assert.match(
      agyAssistantMsgs[1].data.message.content.find((b) => b.type === 'text').text,
      /Finished with gemini-4-neon\/high/,
    )

    // 4. Switch BACK to DeepSeek in the SAME session and verify monotonic turn numbers & history
    agent.model.select({
      provider: brandString('deepseek'),
      model: brandString('deepseek-chat'),
    })
    agent.followup(makeUserInput('Summarize what Antigravity did'))
    await agent.whenIdle()

    assert.equal(deepseekAdapter.requests.length, 2)
    const dsRequestMsgs = deepseekAdapter.requests[1].messages
    assert.equal(
      dsRequestMsgs.some(
        (m) =>
          m.role === 'assistant' &&
          m.content.some((b) => b.type === 'text' && b.text.includes('Finished with gemini-4-neon/high')),
      ),
      true,
    )

    const turnStarts = agent.session.snapshotEvents().filter((e) => e.type === 'turn/start').map((e) => e.data.turn)
    assert.deepEqual(turnStarts, [1, 2, 3])
    validateSessionLog(agent.session.header, agent.session.snapshotEvents())

    await handle.dispose()
  } finally {
    await harness.cleanup()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Antigravity ACP cancellation & mid-turn steering preserve session invariants', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-ctrl-'))
  const harness = await createTestHarness(workDir)
  const { ctx } = harness

  try {
    const handle = await ctx.agents.create({
      sessionId: brandString('sess-e2e-cancel-steer'),
      meta: { cwd: workDir },
      agentOptions: { provider: 'antigravity', model: 'gemini-4-hydrogen' },
    })
    const { agent } = handle

    // 1. Mid-stream cancel on Antigravity
    const waitFirstDelta = new Promise((resolveFirst) => {
      const off = ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
          off()
          resolveFirst()
        }
      })
    })

    agent.followup(makeUserInput('Run long task [SLOW_STREAM]'))
    await waitFirstDelta
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    assert.equal(agent.status, 'idle')

    const eventsAfterCancel = agent.session.snapshotEvents()
    const turnEnds = eventsAfterCancel.filter((e) => e.type === 'turn/end')
    assert.equal(turnEnds.at(-1).data.reason.kind, 'aborted')
    const interruptedAssistant = eventsAfterCancel
      .filter((e) => e.type === 'assistant/message')
      .at(-1)
    assert.equal(interruptedAssistant.data.interrupted, true)
    assert.deepEqual(interruptedTurnClosers(eventsAfterCancel), [])

    // 2. Mid-turn steer on Antigravity opens a second step in the same turn
    const waitSecondTurnDelta = new Promise((resolveDelta) => {
      let turn2AttemptId
      let resolved = false
      const off = ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame.type === 'start' && frame.turn === 2) {
          turn2AttemptId = frame.attemptId
          return
        }
        if (
          !resolved &&
          frame.attemptId === turn2AttemptId &&
          frame.type === 'chunk' &&
          frame.chunk.type === 'text-delta'
        ) {
          resolved = true
          off()
          resolveDelta()
        }
      })
    })

    agent.followup(makeUserInput('Initial slow task [SLOW_STREAM]'))
    await waitSecondTurnDelta
    agent.steer(makeUserInput('Stop that and answer steer immediately'))
    await agent.whenIdle()

    const finalEvents = agent.session.snapshotEvents()
    const turn2End = finalEvents.filter((e) => e.type === 'turn/end').at(-1)
    assert.equal(turn2End.data.turn, 2)
    assert.equal(turn2End.data.reason.kind, 'completed')

    const turn2Steps = finalEvents.filter((e) => e.type === 'step/start' && e.data.turn === 2)
    assert.equal(turn2Steps.length, 2)
    assert.match(
      finalEvents
        .filter((e) => e.type === 'assistant/message')
        .at(-1)
        .data.message.content.find((b) => b.type === 'text').text,
      /answer steer immediately/,
    )
    validateSessionLog(agent.session.header, finalEvents)
    assert.deepEqual(interruptedTurnClosers(finalEvents), [])

    await handle.dispose()
  } finally {
    await harness.cleanup()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Persisted session resume & ACP auth/transport failure recovery maintain invariants', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-resume-err-'))
  const sessionId = brandString('sess-e2e-resume-recovery')

  // Host 1: Turn 1 (DeepSeek) + Turn 2 (Antigravity creates acpSessionId)
  const h1 = await createTestHarness(workDir)
  try {
    const firstHandle = await h1.ctx.agents.create({
      sessionId,
      meta: { cwd: workDir },
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    firstHandle.agent.followup(makeUserInput('Host1 Turn 1 DeepSeek'))
    await firstHandle.agent.whenIdle()

    firstHandle.agent.model.select({
      provider: 'antigravity',
      model: brandString('gemini-4-hydrogen'),
    })
    firstHandle.agent.followup(makeUserInput('Host1 Turn 2 Antigravity'))
    await firstHandle.agent.whenIdle()
    await firstHandle.dispose()
  } finally {
    await h1.cleanup()
  }

  // Host 2: Resume persisted session, hit auth failure, recover cleanly, then switch back to DeepSeek
  const h2 = await createTestHarness(workDir)
  try {
    const observedErrors = []
    h2.ctx.on('agent/error', (ev) => {
      observedErrors.push(ev)
    })

    const resumed = await h2.ctx.agents.resume({
      resumeSessionId: sessionId,
    })
    const { agent } = resumed
    assert.equal(agent.model.current()?.provider, 'antigravity')

    // Turn 3: trigger ACP auth failure & ensure clean error recording + idle transition
    agent.followup(makeUserInput('Should trigger [FAIL_AUTH]'))
    await agent.whenIdle()
    assert.equal(agent.status, 'idle')
    assert.equal(observedErrors.length, 1)

    const eventsAfterErr = agent.session.snapshotEvents()
    const turn3End = eventsAfterErr.filter((e) => e.type === 'turn/end').at(-1)
    assert.equal(turn3End.data.turn, 3)
    assert.equal(turn3End.data.reason.kind, 'error')
    assert.equal(turn3End.data.reason.error.code, 'ACCOUNT_SIGN_IN_REQUIRED')

    // Turn 4: recovery on Antigravity (resumed ACP session still works!)
    agent.followup(makeUserInput('Recovered on Host2'))
    await agent.whenIdle()
    const afterRecovery = agent.session.snapshotEvents()
    assert.equal(afterRecovery.filter((e) => e.type === 'turn/end').at(-1).data.reason.kind, 'completed')

    // Turn 5: switch back to DeepSeek on resumed session
    agent.model.select({
      provider: brandString('deepseek'),
      model: brandString('deepseek-chat'),
    })
    agent.followup(makeUserInput('Host2 Turn 5 DeepSeek'))
    await agent.whenIdle()

    const allEvents = agent.session.snapshotEvents()
    const turns = allEvents.filter((e) => e.type === 'turn/start').map((e) => e.data.turn)
    assert.deepEqual(turns, [1, 2, 3, 4, 5])
    validateSessionLog(agent.session.header, allEvents)
    assert.deepEqual(interruptedTurnClosers(allEvents), [])

    await resumed.dispose()
  } finally {
    await h2.cleanup()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Parallel tools, mid-tool cancel, restricted effort clamp, inbox claim, queued DeepSeek->Antigravity handoff, and expired-session replay', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-critical-bugs-'))
  const harness = await createTestHarness(workDir)
  const { ctx, deepseekAdapter, acpLogFile } = harness
  deepseekAdapter.delayMs = 80

  try {
    const discardedEvents = []
    ctx.on('agent/inbox/discarded', (ev) => {
      discardedEvents.push(ev)
    })

    const sessionId = brandString('sess-e2e-critical-regressions')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workDir },
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const { agent } = handle

    // 1. Bug #5: Start slow DeepSeek turn, switch model to Antigravity WHILE DeepSeek is running,
    // and queue a followup — must NOT hit AntigravityLlmAdapter.stream() UNSUPPORTED_OPTION!
    agent.followup(makeUserInput('DeepSeek slow turn 1'))
    agent.model.select({
      provider: 'antigravity',
      model: brandString('gemini-3.1-pro'),
      // Bug #7: xhigh is unsupported on gemini-3.1-pro (only low/high) — must clamp cleanly!
      reasoningEffort: brandString('xhigh'),
    })
    agent.followup(makeUserInput('Queued Antigravity turn 2 [PARALLEL_TOOLS]'))
    await agent.whenIdle()

    // Verify zero inbox/discarded events (Bug #8: claim() used instead of canceled splice!)
    assert.equal(discardedEvents.length, 0)
    const canceledSplices = agent.session
      .snapshotEvents()
      .filter((e) => e.type === 'agent/inbox/spliced' && e.data.outcome === 'canceled')
    assert.equal(canceledSplices.length, 0)

    // Verify both turns completed cleanly with zero errors
    const eventsAfterPar = agent.session.snapshotEvents()
    validateSessionLog(agent.session.header, eventsAfterPar)
    const turnEndsAfterPar = eventsAfterPar.filter((e) => e.type === 'turn/end')
    assert.equal(turnEndsAfterPar.length, 2)
    assert.equal(turnEndsAfterPar[0].data.reason.kind, 'completed')
    assert.equal(turnEndsAfterPar[1].data.reason.kind, 'completed')

    // Bug #3: Verify parallel tools par-1 & par-2 both paired in step 1 with zero duplicate callIds,
    // and buffered text appeared cleanly in step 2!
    const toolCalls = eventsAfterPar.filter((e) => e.type === 'tool/call')
    const toolResults = eventsAfterPar.filter((e) => e.type === 'tool/result')
    assert.deepEqual(
      toolCalls.map((e) => e.data.callId),
      ['par-1', 'par-2'],
    )
    assert.deepEqual(
      toolResults.map((e) => e.data.message.toolCallId),
      ['par-1', 'par-2'],
    )
    assert.equal(toolCalls[0].data.step, toolCalls[1].data.step)
    const finalTextBlock = eventsAfterPar
      .filter((e) => e.type === 'assistant/message')
      .at(-1)
      .data.message.content.find((b) => b.type === 'text')
    assert.match(finalTextBlock.text, /Both files read: A and B verified\./)

    // Bug #7: Verify effort clamped to 'high' on gemini-3.1-pro
    const acpLog1 = JSON.parse(readFileSync(acpLogFile, 'utf8'))
    assert.equal(acpLog1.turns.at(-1).model, 'gemini-3.1-pro')
    assert.equal(acpLog1.turns.at(-1).effort, 'high')

    // 2. Bug #4: Cancel mid-tool-call — persisted interrupted message must NOT contain unpaired tool-call block!
    const waitToolStart = new Promise((resolveStart) => {
      const off = ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame.type === 'chunk' && frame.chunk.type === 'tool-call-delta') {
          off()
          resolveStart()
        }
      })
    })
    agent.followup(makeUserInput('Run cancelable tool [CANCEL_MID_TOOL]'))
    await waitToolStart
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()

    const eventsAfterMidCancel = agent.session.snapshotEvents()
    validateSessionLog(agent.session.header, eventsAfterMidCancel)
    const lastAssistant = eventsAfterMidCancel.filter((e) => e.type === 'assistant/message').at(-1)
    assert.equal(lastAssistant.data.interrupted, true)
    assert.equal(
      lastAssistant.data.message.content.some((b) => b.type === 'tool-call'),
      false,
      'Interrupted message must omit uncommitted tool-call blocks',
    )

    // Switch back to DeepSeek after mid-tool cancel to prove derived history is 100% clean
    deepseekAdapter.delayMs = 0
    agent.model.select({ provider: brandString('deepseek'), model: brandString('deepseek-chat') })
    agent.followup(makeUserInput('DeepSeek turn 4 after mid-tool cancel'))
    await agent.whenIdle()
    assert.equal(deepseekAdapter.requests.length, 2)

    await handle.dispose()
  } finally {
    await harness.cleanup()
  }

  // 3. Bug #6: Wipe mock ACP server state (simulating expired ACP session) and resume in Host 2 —
  // must fall back to newSession AND replay full prior history (including Antigravity turns)!
  rmSync(join(workDir, 'acp-state.json'), { force: true })
  const h2 = await createTestHarness(workDir)
  try {
    const resumed = await h2.ctx.agents.resume({ resumeSessionId: brandString('sess-e2e-critical-regressions') })
    resumed.agent.model.select({
      provider: 'antigravity',
      model: brandString('gemini-4-hydrogen'),
    })
    resumed.agent.followup(makeUserInput('Turn 5 after ACP session expiry'))
    await resumed.agent.whenIdle()

    const acpLog2 = JSON.parse(readFileSync(h2.acpLogFile, 'utf8'))
    const replayPrompt = acpLog2.turns.at(-1).prompt
    assert.match(replayPrompt, /<conversation_history_replay>/)
    assert.match(replayPrompt, /DeepSeek slow turn 1/)
    assert.match(replayPrompt, /Both files read: A and B verified\./)
    assert.match(replayPrompt, /Turn 5 after ACP session expiry/)

    validateSessionLog(resumed.agent.session.header, resumed.agent.session.snapshotEvents())
    await resumed.dispose()
  } finally {
    await h2.cleanup()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Non-destructive hot-load, hot-unload hook restoration, safe agent-loop fallback, and /antigravity command', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-hot-'))
  const persistenceRoot = join(workDir, 'sessions')
  const geminiDir = join(workDir, 'gemini-isolated')
  const acpLogFile = join(workDir, 'acp-log.json')
  const acpStateFile = join(workDir, 'acp-state.json')

  const origStateEnv = process.env.MOCK_ACP_STATE_FILE
  const origLogEnv = process.env.MOCK_ACP_LOG_FILE
  const origDelayEnv = process.env.MOCK_ACP_STREAM_DELAY_MS
  process.env.MOCK_ACP_STATE_FILE = acpStateFile
  process.env.MOCK_ACP_LOG_FILE = acpLogFile
  process.env.MOCK_ACP_STREAM_DELAY_MS = '10'

  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
    await ctx.plugin(CheckpointPolicy)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    await ctx.plugin(AgentLoop, { agents: [] })

    // Register a lightweight stub commands service matching @deepseek-ai/dsh-commands contract
    const registeredCommands = new Map()
    ctx.provide('commands', {
      register(def) {
        registeredCommands.set(def.name, def)
        return () => {
          registeredCommands.delete(def.name)
        }
      },
    })

    const deepseekAdapter = new StubDeepSeekAdapter()
    ctx.llm.registerAdapter(['deepseek'], deepseekAdapter)

    // 1. Create a live agent BEFORE AntigravityPlugin is even mounted!
    const handle = await ctx.agents.create({
      sessionId: brandString('sess-hot-lifecycle'),
      meta: { cwd: workDir },
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const { agent } = handle
    const originalSend = agent.send

    agent.followup(makeUserInput('Turn 1 before plugin mount'))
    await agent.whenIdle()
    assert.equal(deepseekAdapter.requests.length, 1)

    // 2. Dynamically mount AntigravityPlugin while agent is already live
    const pluginFiber = ctx.plugin(AntigravityPlugin, {
      providerId: 'antigravity',
      displayName: 'Antigravity',
      binaryPath: mockAcpBinary,
      geminiDir,
      autoDownload: false,
      linkUserSkills: false,
      authMethod: 'oauth-personal',
    })
    await pluginFiber.await()

    // Verify /antigravity slash command was registered and works
    assert.equal(registeredCommands.has('antigravity'), true)
    const statusRes = await registeredCommands.get('antigravity').handler({ rawInput: 'status' })
    assert.equal(statusRes.kind, 'success')
    assert.match(statusRes.text, /Google Antigravity/)
    assert.match(statusRes.text, /Auth method: oauth-personal/)

    // Switch the ALREADY-LIVE agent to Antigravity and run Turn 2
    assert.notEqual(agent.send, originalSend)
    agent.model.select({
      provider: 'antigravity',
      model: brandString('gemini-4-hydrogen'),
    })
    agent.followup(makeUserInput('Turn 2 after dynamic plugin mount'))
    await agent.whenIdle()

    const agyMsgs = agent.session
      .snapshotEvents()
      .filter((e) => e.type === 'assistant/message' && e.data.message.source.provider === 'antigravity')
    assert.equal(agyMsgs.length, 1)

    // 3. Dynamically unload AntigravityPlugin — original methods & core agent-loop must remain intact!
    await pluginFiber.dispose()
    assert.equal(agent.send, originalSend, 'Unloading plugin must cleanly restore agent.send')
    assert.equal(ctx.llm.listProviders().some((p) => p.id === 'antigravity'), false)

    // Switch back to DeepSeek on the SAME agent and prove native agent-loop keeps working seamlessly
    agent.model.select({ provider: brandString('deepseek'), model: brandString('deepseek-chat') })
    agent.followup(makeUserInput('Turn 3 after plugin unload'))
    await agent.whenIdle()
    assert.equal(deepseekAdapter.requests.length, 2)
    validateSessionLog(agent.session.header, agent.session.snapshotEvents())

    await handle.dispose()
  } finally {
    await ctx.fiber.dispose()
    if (origStateEnv === undefined) delete process.env.MOCK_ACP_STATE_FILE
    else process.env.MOCK_ACP_STATE_FILE = origStateEnv
    if (origLogEnv === undefined) delete process.env.MOCK_ACP_LOG_FILE
    else process.env.MOCK_ACP_LOG_FILE = origLogEnv
    if (origDelayEnv === undefined) delete process.env.MOCK_ACP_STREAM_DELAY_MS
    else process.env.MOCK_ACP_STREAM_DELAY_MS = origDelayEnv
    rmSync(workDir, { recursive: true, force: true })
  }
})
