#!/usr/bin/env node
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { agent as createAcpAgentApp, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const stateFile = process.env.MOCK_ACP_STATE_FILE
const delayMs = Number(process.env.MOCK_ACP_STREAM_DELAY_MS ?? '15')

const sessions = new Map()
let sessionCounter = 0

function readPersistedSessions() {
  if (!stateFile || !existsSync(stateFile)) return {}
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return {}
  }
}

function persistSession(sessionId, meta) {
  if (!stateFile) return
  const data = readPersistedSessions()
  data[sessionId] = meta
  writeFileSync(stateFile, JSON.stringify(data, null, 2), 'utf8')
}

function makeConfigOptions(model = 'gemini-4-hydrogen', effort = 'high') {
  const isRestrictedModel = model === 'gemini-3.1-pro'
  const thoughtOptions = isRestrictedModel
    ? [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ]
    : [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ]
  const effectiveEffort = thoughtOptions.some((o) => o.value === effort) ? effort : 'high'
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: model,
      options: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: 'Live mock flagship' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Live mock fast' },
        { value: 'gemini-4-platinum', name: 'Gemini 4 Platinum', description: 'Discovered extra model' },
        { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', description: 'Restricted effort model (low/high only)' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      currentValue: effectiveEffort,
      options: thoughtOptions,
    },
  ]
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function extractText(prompt) {
  return (prompt ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

const app = createAcpAgentApp({ name: 'mock-antigravity-acp' })
  .onRequest(methods.agent.initialize, async () => {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: {
          resume: {},
          load: {},
          close: {},
        },
        _meta: {
          antigravity: {
            systemPrompt: { append: true },
          },
        },
      },
      agentInfo: {
        name: 'mock-antigravity-cli',
        title: 'Mock Antigravity CLI',
        version: '1.5.24',
      },
      authMethods: [
        { id: 'oauth-personal', name: 'Sign in with Google' },
        { id: 'gemini-api-key', name: 'Gemini API key' },
      ],
    }
  })
  .onRequest(methods.agent.authenticate, async ({ params }) => {
    if (params.methodId === 'gemini-api-key' && !process.env.GEMINI_API_KEY) {
      throw new Error('401 Unauthenticated: GEMINI_API_KEY missing')
    }
    return {}
  })
  .onRequest(methods.agent.session.new, async ({ params }) => {
    const id = `acp-sess-${++sessionCounter}`
    const sess = {
      id,
      cwd: params.cwd,
      model: 'gemini-4-hydrogen',
      effort: 'high',
      turns: [],
      cancelled: false,
      systemPromptAppend: params._meta?.antigravity?.systemPrompt?.append,
    }
    sessions.set(id, sess)
    persistSession(id, { cwd: params.cwd, model: sess.model, effort: sess.effort })
    return {
      sessionId: id,
      configOptions: makeConfigOptions(sess.model, sess.effort),
    }
  })
  .onRequest(methods.agent.session.resume, async ({ params }) => {
    let sess = sessions.get(params.sessionId)
    if (!sess) {
      const persisted = readPersistedSessions()[params.sessionId]
      if (!persisted) {
        throw new Error(`Session not found: ${params.sessionId}`)
      }
      sess = {
        id: params.sessionId,
        cwd: persisted.cwd,
        model: persisted.model ?? 'gemini-4-hydrogen',
        effort: persisted.effort ?? 'high',
        turns: [],
        cancelled: false,
      }
      sessions.set(params.sessionId, sess)
    }
    return {
      configOptions: makeConfigOptions(sess.model, sess.effort),
    }
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    const sess = sessions.get(params.sessionId)
    if (!sess) throw new Error(`Unknown session: ${params.sessionId}`)
    if (params.configId === 'model') {
      sess.model = params.value
      if (sess.model === 'gemini-3.1-pro' && !['low', 'high'].includes(sess.effort)) {
        sess.effort = 'high'
      }
    }
    if (params.configId === 'thought_level') {
      if (sess.model === 'gemini-3.1-pro' && !['low', 'high'].includes(params.value)) {
        throw new Error(`Invalid thought_level "${params.value}" for model "${sess.model}"`)
      }
      sess.effort = params.value
    }
    persistSession(sess.id, { cwd: sess.cwd, model: sess.model, effort: sess.effort })
    return {
      configOptions: makeConfigOptions(sess.model, sess.effort),
    }
  })
  .onRequest(methods.agent.session.close, async ({ params }) => {
    sessions.delete(params.sessionId)
    return {}
  })
  .onNotification(methods.agent.session.cancel, async ({ params }) => {
    const sess = sessions.get(params.sessionId)
    if (sess) sess.cancelled = true
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const sess = sessions.get(params.sessionId)
    if (!sess) throw new Error(`Unknown session: ${params.sessionId}`)
    sess.cancelled = false

    const promptText = extractText(params.prompt)
    sess.turns.push({
      model: sess.model,
      effort: sess.effort,
      prompt: promptText,
      images: (params.prompt ?? []).filter((b) => b.type === 'image').length,
      geminiHome: process.env.GEMINI_HOME,
      argv: process.argv.slice(2),
    })

    if (process.env.MOCK_ACP_LOG_FILE) {
      writeFileSync(
        process.env.MOCK_ACP_LOG_FILE,
        JSON.stringify({
          argv: process.argv.slice(2),
          turns: sess.turns,
          env: {
            GEMINI_HOME: process.env.GEMINI_HOME,
            AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE,
            GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
          },
          systemPromptAppend: sess.systemPromptAppend ?? null,
        }, null, 2),
        'utf8',
      )
    }

    const sendUpdate = async (update) => {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update,
      })
    }

    if (promptText.includes('[PARALLEL_TOOLS]')) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Running two tools in parallel.' },
      })
      await sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'par-1',
        title: 'Read file A',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'a.ts' },
      })
      await sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'par-2',
        title: 'Read file B',
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'b.ts' },
      })
      // First tool completes while second is still running, AND an early message chunk arrives!
      await sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'par-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'CONTENT_A' } }],
      })
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Both files read: ' },
      })
      await sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'par-2',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'CONTENT_B' } }],
      })
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'A and B verified.' },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 } }
    }

    if (promptText.includes('[CANCEL_MID_TOOL]')) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Starting slow tool...' },
      })
      await sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'mid-cancel-tool',
        title: 'Long command',
        name: 'run_shell',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'sleep 60' },
      })
      for (let i = 0; i < 40; i++) {
        if (sess.cancelled) {
          return { stopReason: 'cancelled' }
        }
        await delay(delayMs)
      }
      return { stopReason: 'end_turn' }
    }

    if (promptText.includes('[TRIGGER_TOOL]')) {
      await sendUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Planning tool call. ' },
      })
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Inspecting project...' },
      })

      const callId = 'mock-tool-1'
      await sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'Run diagnostic command',
        name: 'run_shell',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'echo ok' },
      })

      const perm = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: callId,
          title: 'Run diagnostic command',
          name: 'run_shell',
          kind: 'execute',
          rawInput: { command: 'echo ok' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      })

      const allowed =
        perm.outcome?.outcome === 'selected' && perm.outcome.optionId === 'allow-once'

      await sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: allowed ? 'completed' : 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: allowed ? 'TOOL_OK: output=42' : 'Permission denied by user',
            },
          },
        ],
      })

      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: allowed
            ? `Finished with ${sess.model}/${sess.effort}.`
            : 'Tool was blocked by permission policy.',
        },
      })

      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 120,
          outputTokens: 35,
          totalTokens: 155,
          thoughtTokens: 8,
        },
      }
    }

    if (promptText.includes('[FAIL_AUTH]')) {
      throw new Error('401 Unauthenticated: Antigravity sign-in required')
    }

    if (promptText.includes('[SLOW_STREAM]')) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Partial prefix before interrupt. ' },
      })
      for (let i = 0; i < 40; i++) {
        if (sess.cancelled) {
          return {
            stopReason: 'cancelled',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        }
        await delay(delayMs)
      }
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Finished uncancelled.' },
      })
      return { stopReason: 'end_turn' }
    }

    await sendUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: `Thinking on ${sess.model}` },
    })
    await sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `AGY(${sess.model}/${sess.effort}): received "${promptText.trim()}"`,
      },
    })

    return {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
      },
    }
  })

const stream = ndJsonStream(
  NodeWritable.toWeb(process.stdout),
  NodeReadable.toWeb(process.stdin),
)
const conn = app.connect(stream)
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
process.stdin.once('end', () => process.exit(0))
process.stdin.once('close', () => process.exit(0))
void conn.closed?.finally(() => process.exit(0))
