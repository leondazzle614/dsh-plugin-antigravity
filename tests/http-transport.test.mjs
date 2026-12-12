import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BlockAssembler, createToolResultMessage, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import {
  AntigravityHttpAuthManager,
  AntigravityHttpClient,
  AntigravityLlmAdapter,
  AntigravityModelCatalog,
  DEFAULT_HTTP_ANTIGRAVITY_MODELS,
  buildGeminiInnerRequest,
  cleanAntigravityToolSchema,
  hasFixedTierVariant,
  loadStoredHttpCredentials,
  neutralizeAntigravitySystemText,
  parseOAuthCallbackInput,
  relocateSystemInstructionToContents,
  resolveEffectiveTransport,
} from '../lib/index.js'
import { registerAntigravitySlashCommand } from '../lib/auth.js'

function sseResponse(events) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('resolveEffectiveTransport picks http on openharmony/android and acp on desktop platforms', () => {
  assert.equal(
    resolveEffectiveTransport({ transport: 'auto', dshHome: '/tmp', platform: 'openharmony', arch: 'arm64' }),
    'http',
  )
  assert.equal(
    resolveEffectiveTransport({ transport: 'auto', dshHome: '/tmp', platform: 'android', arch: 'arm64' }),
    'http',
  )
  assert.equal(
    resolveEffectiveTransport({ transport: 'auto', dshHome: '/tmp', platform: 'linux', arch: 'x64' }),
    'acp',
  )
  assert.equal(
    resolveEffectiveTransport({ transport: 'auto', dshHome: '/tmp', platform: 'darwin', arch: 'arm64' }),
    'acp',
  )
  assert.equal(
    resolveEffectiveTransport({ transport: 'http', dshHome: '/tmp', platform: 'linux', arch: 'x64' }),
    'http',
  )
  assert.equal(
    resolveEffectiveTransport({ transport: 'acp', dshHome: '/tmp', platform: 'openharmony', arch: 'arm64' }),
    'acp',
  )
})

test('cleanAntigravityToolSchema flattens $refs, merges unions, cleans empty objects, and coerces enums', () => {
  const cleaned = cleanAntigravityToolSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    $defs: {
      Target: {
        type: 'string',
        minLength: 1,
        pattern: '^[a-z]+$',
      },
    },
    properties: {
      target: { $ref: '#/$defs/Target' },
      mode: { const: 'fast' },
      level: { enum: [1, 2, 3] },
      maybePath: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      maybeCount: { anyOf: [{ type: 'null' }, { type: 'integer' }] },
      tuple: { type: 'array', prefixItems: [{ type: 'integer' }], items: false },
      emptyObj: { type: 'object', properties: {} },
    },
    required: ['target', 'nonExistentField'],
  })

  assert.equal(cleaned.type, 'object')
  assert.equal(cleaned.additionalProperties, undefined)
  assert.equal(cleaned.$schema, undefined)
  assert.equal(cleaned.$defs, undefined)
  assert.deepEqual(cleaned.required, ['target'])

  assert.equal(cleaned.properties.target.type, 'string')
  assert.match(cleaned.properties.target.description, /minLen: 1/)
  assert.match(cleaned.properties.target.description, /pattern: \^\[a-z\]\+\$/)

  assert.deepEqual(cleaned.properties.mode.enum, ['fast'])
  assert.equal(cleaned.properties.mode.type, 'string')

  assert.deepEqual(cleaned.properties.level.enum, ['1', '2', '3'])
  assert.equal(cleaned.properties.level.type, 'string')

  assert.equal(cleaned.properties.maybePath.type, 'string')
  assert.match(cleaned.properties.maybePath.description, /nullable/)

  assert.equal(cleaned.properties.maybeCount.type, 'integer')
  assert.match(cleaned.properties.maybeCount.description, /nullable/)

  assert.equal(cleaned.properties.tuple.type, 'array')
  assert.equal(cleaned.properties.tuple.items.type, 'integer')

  assert.equal(cleaned.properties.emptyObj.type, 'object')
  assert.ok(cleaned.properties.emptyObj.properties.reason)
  assert.deepEqual(cleaned.properties.emptyObj.required, ['reason'])
})

test('parseOAuthCallbackInput parses full callback URL, query string, bare code, and surfaces errors', () => {
  assert.deepEqual(
    parseOAuthCallbackInput('http://localhost:8085/callback?state=abc123&code=4%2F0TestCode&scope=email'),
    { code: '4/0TestCode', state: 'abc123' },
  )
  assert.deepEqual(
    parseOAuthCallbackInput('code=my_code&state=s1'),
    { code: 'my_code', state: 's1' },
  )
  assert.deepEqual(
    parseOAuthCallbackInput('bare-auth-code-999'),
    { code: 'bare-auth-code-999' },
  )
  assert.deepEqual(
    parseOAuthCallbackInput('将此代码粘贴到您的程序中以完成身份验证：\n4/0ABCO_test-Code.12345'),
    { code: '4/0ABCO_test-Code.12345' },
  )
  assert.deepEqual(
    parseOAuthCallbackInput('Paste this code into your application: `4%2F0ABCO_encoded-999`'),
    { code: '4/0ABCO_encoded-999' },
  )
  assert.deepEqual(
    parseOAuthCallbackInput('https://antigravity.google/oauth-callback?state=st1&code=4%2F0ABCO_official'),
    { code: '4/0ABCO_official', state: 'st1' },
  )
  assert.throws(
    () => parseOAuthCallbackInput('http://localhost:8085/callback?error=access_denied'),
    /access_denied/,
  )
})

test('AntigravityHttpAuthManager completes PKCE login, runs onboardUser fallback, and coalesces concurrent refreshes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-auth-'))
  let tokenCalls = 0
  let onboardCalls = 0

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://oauth2.googleapis.com/token') {
      tokenCalls += 1
      const body = new URLSearchParams(String(init?.body ?? ''))
      if (body.get('grant_type') === 'authorization_code') {
        assert.ok(body.get('code_verifier'))
        assert.equal(body.get('code'), 'auth-code-xyz')
        return new Response(
          JSON.stringify({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      assert.equal(body.get('grant_type'), 'refresh_token')
      assert.equal(body.get('refresh_token'), 'refresh-1')
      return new Response(
        JSON.stringify({
          access_token: `access-refreshed-${tokenCalls}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      return new Response(JSON.stringify({ email: 'dev@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({
          cloudaicompanionProject: '',
          paidTier: { id: 'g1-pro-tier', name: 'Pro' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.endsWith('/v1internal:onboardUser')) {
      onboardCalls += 1
      return new Response(
        JSON.stringify({
          done: true,
          response: { cloudaicompanionProject: { id: 'proj-onboarded-42' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error(`Unexpected fetch URL: ${u}`)
  }

  const manager = new AntigravityHttpAuthManager({
    isolatedDir: dir,
    fetchImpl: mockFetch,
  })

  try {
    const mobileFlow = await manager.startLogin({ enableLoopback: false })
    assert.equal(mobileFlow.loopbackListening, false)
    assert.equal(mobileFlow.localStartUrl, undefined)
    assert.equal(mobileFlow.redirectUri, 'https://antigravity.google/oauth-callback')
    assert.match(mobileFlow.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?response_type=code&/)
    assert.match(mobileFlow.authUrl, /redirect_uri=https%3A%2F%2Fantigravity\.google%2Foauth-callback/)

    const flow = await manager.startLogin({ enableLoopback: true })
    assert.match(flow.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?response_type=code&/)
    assert.match(flow.authUrl, /code_challenge_method=S256/)
    assert.ok(!flow.authUrl.includes('+'), 'OAuth URL should use %20 rather than + for scope spaces')
    if (flow.loopbackListening && flow.localStartUrl) {
      const redirectRes = await fetch(flow.localStartUrl, { redirect: 'manual' })
      assert.equal(redirectRes.status, 302)
      assert.equal(redirectRes.headers.get('location'), flow.authUrl)
    }
    flow.stopListener()

    const completed = await manager.completeLoginFromInput(
      `http://localhost:8085/callback?state=${encodeURIComponent(flow.state)}&code=auth-code-xyz`,
    )
    assert.equal(completed.email, 'dev@example.com')
    assert.equal(completed.projectId, 'proj-onboarded-42')
    assert.equal(completed.planType, 'Pro')
    assert.equal(onboardCalls, 1)

    const stored = loadStoredHttpCredentials(dir)
    assert.equal(stored?.refreshToken, 'refresh-1')
    assert.equal(stored?.projectId, 'proj-onboarded-42')

    // Force concurrent refresh — should coalesce into exactly ONE token endpoint call
    const beforeCalls = tokenCalls
    const [a, b] = await Promise.all([
      manager.getValidAuth({ forceRefresh: true }),
      manager.getValidAuth({ forceRefresh: true }),
    ])
    assert.equal(a.accessToken, b.accessToken)
    assert.equal(tokenCalls, beforeCalls + 1)
  } finally {
    manager.stopLoopbackServer()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AntigravityHttpClient streams thinking, tools, usage, replayState, 401 refresh, 429 failover, and multi-turn signature replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-client-'))
  const capturedBodies = []
  let streamAttempts = 0
  let tokenRefreshes = 0

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://oauth2.googleapis.com/token') {
      tokenRefreshes += 1
      return new Response(
        JSON.stringify({ access_token: `fresh-token-${tokenRefreshes}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      return new Response(JSON.stringify({ email: 'user@example.com' }), { status: 200 })
    }
    if (u.endsWith('/v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({ cloudaicompanionProject: 'proj-live-99', currentTier: 'g1-ultra-tier' }),
        { status: 200 },
      )
    }
    if (u.endsWith('/v1internal:fetchAvailableModels')) {
      return new Response(
        JSON.stringify({
          models: {
            'gemini-3.1-pro-high': {
              displayName: 'Gemini 3.1 Pro (High)',
              supportsImages: true,
              supportsThinking: true,
              maxTokens: 1048576,
              maxOutputTokens: 65536,
              quotaInfo: { remainingFraction: 0.92 },
            },
            'claude-sonnet-4-6': {
              displayName: 'Claude Sonnet 4.6',
              supportsImages: true,
              supportsThinking: true,
              maxTokens: 200000,
              quotaInfo: { remainingFraction: 0.75 },
            },
          },
        }),
        { status: 200 },
      )
    }
    if (u.includes('/v1internal:streamGenerateContent?alt=sse')) {
      streamAttempts += 1
      const parsedBody = JSON.parse(String(init?.body ?? '{}'))
      capturedBodies.push({ url: u, auth: init?.headers?.authorization, body: parsedBody })

      // Attempt 1: simulate 401 -> should force token refresh and retry
      if (streamAttempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'token expired' } }), { status: 401 })
      }
      // Attempt 2: simulate transient 429 on daily endpoint -> paid Ultra stays pinned on daily and retries there
      if (streamAttempts === 2) {
        assert.match(u, /^https:\/\/daily-cloudcode-pa\.googleapis\.com\//)
        return new Response(JSON.stringify({ error: { message: 'rate limited on daily' } }), { status: 429 })
      }
      // Attempt 3 (Turn 1 success on daily endpoint after transient retry): return thinking + signature + parallel tool calls + usage
      if (streamAttempts === 3) {
        assert.match(u, /^https:\/\/daily-cloudcode-pa\.googleapis\.com\//)
        return sseResponse([
          {
            responseId: 'resp-turn-1',
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: 'Let me inspect both files.', thought: true, thoughtSignature: 'sig-think-1' }],
                  },
                },
              ],
            },
          },
          {
            response: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: { id: 'call_1', name: 'read_file', args: { path: 'a.ts' } },
                        thoughtSignature: 'sig-tool-1',
                      },
                      {
                        functionCall: { id: 'call_2', name: 'read_file', args: { path: 'b.ts' } },
                        thoughtSignature: 'sig-tool-2',
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: {
                promptTokenCount: 120,
                cachedContentTokenCount: 20,
                candidatesTokenCount: 30,
                thoughtsTokenCount: 15,
                totalTokenCount: 165,
              },
            },
          },
        ])
      }
      // Attempt 4 (Turn 2 success): final text answer
      return sseResponse([
        {
          responseId: 'resp-turn-2',
          response: {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Both files look great!' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 10,
              totalTokenCount: 210,
            },
          },
        },
      ])
    }
    throw new Error(`Unexpected fetch URL: ${u}`)
  }

  const authManager = new AntigravityHttpAuthManager({
    isolatedDir: dir,
    fetchImpl: mockFetch,
  })
  const config = {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    instanceId: 'default',
    transport: 'http',
    appDataDir: 'antigravity',
    autoDownload: true,
    linkUserSkills: false,
    authMethod: 'oauth-personal',
    disableTelemetry: true,
    defaultModel: 'gemini-3.1-pro-high',
  }
  const client = new AntigravityHttpClient({ config, authManager, fetchImpl: mockFetch })
  const catalog = new AntigravityModelCatalog(undefined, DEFAULT_HTTP_ANTIGRAVITY_MODELS)
  const adapter = new AntigravityLlmAdapter(config, catalog, {
    effectiveTransport: 'http',
    httpClient: client,
    hasHttpCredentials: () => authManager.hasCredentials(),
  })

  try {
    await authManager.loginWithRefreshToken('initial-refresh-token')

    // Live model discovery
    const discovered = await client.fetchAvailableModels()
    assert.equal(discovered.models.length, 2)
    assert.equal(discovered.quotaByModel['gemini-3.1-pro-high']?.remainingFraction, 0.92)
    assert.equal(catalog.updateFromDescriptors(discovered.models), true)

    const listed = await adapter.listModels('antigravity')
    assert.equal(listed.length, 2)
    assert.equal(listed[0]?.badge?.text, 'HTTPS')

    // Turn 1: stream with thinking + 2 parallel tool calls
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: 'Inspect a.ts and b.ts' }],
      source: { kind: 'user' },
    })
    const turn1Assembler = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.1-pro-high',
      reasoningEffort: 'high',
      system: 'You are a helpful coding assistant.',
      messages: [userMsg],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
      ],
    })) {
      turn1Assembler.push(chunk)
    }

    assert.equal(turn1Assembler.finish.kind, 'tool-calls')
    assert.deepEqual(turn1Assembler.usage, {
      inputTokens: 100,
      outputTokens: 45,
      totalTokens: 165,
      cacheReadTokens: 20,
      reasoningTokens: 15,
    })

    const turn1Blocks = turn1Assembler.blocks()
    assert.equal(turn1Blocks.length, 3)
    assert.equal(turn1Blocks[0]?.type, 'reasoning')
    assert.equal(turn1Blocks[1]?.type, 'tool-call')
    assert.equal(turn1Blocks[2]?.type, 'tool-call')
    assert.ok(turn1Assembler.replayState)
    assert.equal(turn1Assembler.replayState.blocks?.length, 3)

    // Verify Turn 1 outgoing v1internal envelope
    const turn1Envelope = capturedBodies[2].body
    assert.equal(turn1Envelope.project, 'proj-live-99')
    assert.equal(turn1Envelope.userAgent, 'antigravity')
    assert.equal(turn1Envelope.requestType, 'agent')
    assert.equal(turn1Envelope.request.toolConfig.functionCallingConfig.mode, 'VALIDATED')
    assert.match(turn1Envelope.request.systemInstruction.parts[0].text, /You are Antigravity/)
    assert.equal(turn1Envelope.request.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined)

    // Turn 2: replay Turn 1 assistant message + 2 parallel tool results
    const assistantMsg = turn1Assembler.message({
      provider: 'antigravity',
      model: 'gemini-3.1-pro-high',
      replayState: turn1Assembler.replayState,
    })
    const toolRes1 = createToolResultMessage({
      callId: turn1Blocks[1].id,
      content: [{ type: 'text', text: 'export const a = 1' }],
      isError: false,
    })
    const toolRes2 = createToolResultMessage({
      callId: turn1Blocks[2].id,
      content: [{ type: 'text', text: 'export const b = 2' }],
      isError: false,
    })

    const turn2Assembler = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.1-pro-high',
      messages: [userMsg, assistantMsg, toolRes1, toolRes2],
    })) {
      turn2Assembler.push(chunk)
    }

    assert.equal(turn2Assembler.finish.kind, 'stop')
    assert.equal(turn2Assembler.blocks()[0]?.text, 'Both files look great!')

    // Verify Turn 2 replayed exact thoughtSignatures and merged parallel tool results into ONE user turn
    const turn2Contents = capturedBodies[3].body.request.contents
    assert.equal(turn2Contents.length, 3) // user -> model -> merged user(2 functionResponses)
    assert.equal(turn2Contents[1].role, 'model')
    assert.equal(turn2Contents[1].parts[0].thoughtSignature, 'sig-think-1')
    assert.equal(turn2Contents[1].parts[1].thoughtSignature, 'sig-tool-1')
    assert.equal(turn2Contents[1].parts[2].thoughtSignature, 'sig-tool-2')
    assert.equal(turn2Contents[2].role, 'user')
    assert.equal(turn2Contents[2].parts.length, 2)
    assert.equal(turn2Contents[2].parts[0].functionResponse.name, 'read_file')
    assert.equal(turn2Contents[2].parts[1].functionResponse.name, 'read_file')

    // Cross-provider history replay onto Claude degrades unsigned reasoning cleanly without thinking error
    const unsignedAssistant = {
      id: 'msg-unsigned',
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'DeepSeek chain of thought' },
        { type: 'text', text: 'Earlier answer' },
      ],
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
    }
    const claudeReq = await buildGeminiInnerRequest(
      {
        provider: 'antigravity',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        messages: [userMsg, unsignedAssistant, userMsg],
      },
      config,
      undefined,
      true,
    )
    assert.equal(claudeReq.generationConfig?.thinkingConfig, undefined)
    assert.equal(claudeReq.contents[1]?.parts[0]?.thought, undefined)
    assert.equal(claudeReq.contents[1]?.parts[0]?.text, 'DeepSeek chain of thought')
  } finally {
    authManager.stopLoopbackServer()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AntigravityHttpClient supports direct gemini-api-key mode and /antigravity HTTP slash commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-cmd-'))
  const prevKey = process.env.TEST_AGY_GEMINI_KEY
  process.env.TEST_AGY_GEMINI_KEY = 'fake-gemini-key'

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u.startsWith('https://generativelanguage.googleapis.com/v1beta/models/')) {
      assert.equal(init?.headers?.['x-goog-api-key'], 'fake-gemini-key')
      return sseResponse([
        {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Hello from Gemini v1beta!' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 },
        },
      ])
    }
    throw new Error(`Unexpected URL: ${u}`)
  }

  const config = {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    instanceId: 'default',
    transport: 'http',
    appDataDir: 'antigravity',
    autoDownload: true,
    linkUserSkills: false,
    authMethod: 'gemini-api-key',
    apiKeyEnv: 'TEST_AGY_GEMINI_KEY',
    disableTelemetry: true,
    defaultModel: 'gemini-2.5-flash',
  }
  const authManager = new AntigravityHttpAuthManager({ isolatedDir: dir, fetchImpl: mockFetch })
  const client = new AntigravityHttpClient({ config, authManager, fetchImpl: mockFetch })
  const catalog = new AntigravityModelCatalog(undefined, DEFAULT_HTTP_ANTIGRAVITY_MODELS)

  try {
    const asm = new BlockAssembler()
    for await (const chunk of client.stream({
      provider: 'antigravity',
      model: 'gemini-2.5-flash',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) {
      asm.push(chunk)
    }
    assert.equal(asm.finish.kind, 'stop')
    assert.equal(asm.blocks()[0]?.text, 'Hello from Gemini v1beta!')

    // Test `/antigravity` + shortcut commands registration in HTTP mode
    const registeredHandlers = new Map()
    const fakeCtx = {
      inject(deps, cb) {
        if (deps.includes('commands')) {
          cb({
            commands: {
              register(def) {
                registeredHandlers.set(def.name, def.handler)
                return () => {}
              },
            },
          })
        }
      },
    }
    registerAntigravitySlashCommand(fakeCtx, dir, config, dir, {
      effectiveTransport: 'http',
      authManager,
      httpClient: client,
      catalog,
      refreshModels: async () => ({}),
    })
    const registeredHandler = registeredHandlers.get('antigravity')
    assert.ok(registeredHandler)
    assert.ok(registeredHandlers.get('antigravity-logout'))
    assert.ok(registeredHandlers.get('antigravity-login'))

    const statusRes = await registeredHandler({ rawInput: 'status' })
    assert.equal(statusRes.kind, 'success')
    assert.match(statusRes.text, /pure-JS direct Cloud Code HTTPS/)

    const loginRes = await registeredHandler({ rawInput: 'login' })
    assert.equal(loginRes.kind, 'success')
    assert.match(loginRes.text, /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/)
    authManager.stopLoopbackServer()

    const logoutRes = await registeredHandler({ rawInput: 'logout' })
    assert.equal(logoutRes.kind, 'success')

    // Missing credential surfaces MISSING_CREDENTIAL LlmError cleanly
    delete process.env.TEST_AGY_GEMINI_KEY
    await assert.rejects(
      async () => {
        for await (const _ of client.stream({
          provider: 'antigravity',
          model: 'gemini-2.5-flash',
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
        })) {
          // noop
        }
      },
      (err) => err instanceof LlmError && err.code === 'MISSING_CREDENTIAL',
    )
  } finally {
    authManager.stopLoopbackServer()
    if (prevKey === undefined) delete process.env.TEST_AGY_GEMINI_KEY
    else process.env.TEST_AGY_GEMINI_KEY = prevKey
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixed-tier models hide redundant effort picker, avoid overriding thinkingConfig, forward deprecatedModelIds, and probe endpoints', async () => {
  assert.equal(hasFixedTierVariant('gemini-3.1-pro-high'), true)
  assert.equal(hasFixedTierVariant('gemini-4-hydrogen-xhigh'), true)
  assert.equal(hasFixedTierVariant('claude-opus-5-5-low'), true)
  assert.equal(hasFixedTierVariant('claude-sonnet-5-5-high'), true)
  assert.equal(hasFixedTierVariant('MODEL_PLACEHOLDER_M1', 'Gemini 4 Hydrogen (XHigh)'), true)
  assert.equal(hasFixedTierVariant('gemini-3-flash', 'Gemini 3 Flash'), false)
  assert.equal(hasFixedTierVariant('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'), false)
  assert.equal(hasFixedTierVariant('claude-sonnet-4-6', 'Claude Sonnet 4.6'), false)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-v034-'))
  const requestedModelsUrls = []
  const probeCalls = []
  const streamCalls = []

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({ access_token: 'tok-pro', expires_in: 3600, refresh_token: 'rt-pro' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('userinfo')) {
      return new Response(JSON.stringify({ email: 'pro@example.com' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({
          cloudaicompanionProject: 'proj-pro-1',
          paidTier: { id: 'g1-pro-tier' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.endsWith('/v1internal:fetchAvailableModels')) {
      requestedModelsUrls.push(u)
      return new Response(
        JSON.stringify({
          models: {
            'gemini-4-hydrogen-xhigh': {
              displayName: 'Gemini 4 Hydrogen (XHigh)',
              supportsThinking: true,
              recommended: true,
              quotaInfo: { remainingFraction: 1.0 },
            },
            'MODEL_PLACEHOLDER_INTERNAL': {
              displayName: 'Gemini 4 Hydrogen (XHigh)',
              isInternal: true,
              supportsThinking: true,
              quotaInfo: { remainingFraction: 1.0 },
            },
            'claude-opus-5-5-low': {
              displayName: 'Claude Opus 5.5 (Low)',
              supportsThinking: true,
              quotaInfo: { remainingFraction: 1.0 },
            },
            'gemini-3-flash': {
              displayName: 'Gemini 3 Flash',
              supportsThinking: true,
              quotaInfo: { remainingFraction: 1.0 },
            },
            'gemini-3.5-flash-lite': {
              displayName: 'Gemini 3.5 Flash Lite',
              supportsThinking: false,
              quotaInfo: { remainingFraction: 1.0 },
            },
            'old-gemini-pro': {
              displayName: 'Old Gemini Pro',
              supportsThinking: true,
            },
          },
          deprecatedModelIds: {
            'old-gemini-pro': { newModelId: 'gemini-4-hydrogen-xhigh' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('/v1internal:streamGenerateContent')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const userText = body.request?.contents?.[0]?.parts?.[0]?.text
      if (userText === 'hi' || userText === 'Reply with OK.') {
        probeCalls.push({
          url: u,
          model: body.model,
          mode: userText === 'hi' ? 'minimal' : 'chat',
          credits: body.enabledCreditTypes ?? null,
        })
        if (u.startsWith('https://daily-cloudcode-pa.googleapis.com') && !body.enabledCreditTypes) {
          return new Response(
            JSON.stringify({
              error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).' },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          )
        }
        return sseResponse([
          {
            response: {
              candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
            },
          },
        ])
      }
      streamCalls.push({ url: u, body })
      return sseResponse([
        {
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          },
        },
      ])
    }
    throw new Error(`Unexpected URL: ${u}`)
  }

  const config = {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    instanceId: 'default',
    transport: 'http',
    appDataDir: 'antigravity',
    autoDownload: true,
    linkUserSkills: false,
    authMethod: 'oauth-personal',
    disableTelemetry: true,
    defaultModel: 'gemini-4-hydrogen-xhigh',
  }
  const authManager = new AntigravityHttpAuthManager({ isolatedDir: dir, fetchImpl: mockFetch })
  const client = new AntigravityHttpClient({ config, authManager, fetchImpl: mockFetch })
  const catalog = new AntigravityModelCatalog(undefined, DEFAULT_HTTP_ANTIGRAVITY_MODELS)

  try {
    await authManager.loginWithRefreshToken('rt-pro')
    const discovered = await client.fetchAvailableModels()

    // Paid Pro account queries daily endpoint FIRST for fetchAvailableModels (aligned with streamGenerateContent)
    assert.equal(requestedModelsUrls[0], 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels')

    // Internal duplicate & deprecated models are excluded
    const ids = discovered.models.map((m) => m.id)
    assert.equal(ids.includes('MODEL_PLACEHOLDER_INTERNAL'), false)
    assert.equal(ids.includes('old-gemini-pro'), false)

    // Fixed-tier models hide the redundant secondary effort selector; bare thinking model keeps it
    const hydrogen = discovered.models.find((m) => m.id === 'gemini-4-hydrogen-xhigh')
    const claudeLow = discovered.models.find((m) => m.id === 'claude-opus-5-5-low')
    const flash = discovered.models.find((m) => m.id === 'gemini-3-flash')
    const flashLite = discovered.models.find((m) => m.id === 'gemini-3.5-flash-lite')
    assert.deepEqual(hydrogen?.efforts, [])
    assert.equal(hydrogen?.description, 'gemini-4-hydrogen-xhigh')
    assert.deepEqual(claudeLow?.efforts, [])
    assert.equal(flash?.efforts.length, 3)
    assert.equal(flash?.description, 'gemini-3-flash')
    assert.deepEqual(flashLite?.efforts, [])

    // Updating catalog replaces stale hardcoded seed description on gemini-3-flash
    catalog.updateFromDescriptors(discovered.models)
    assert.equal(catalog.resolve('gemini-3-flash').description, 'gemini-3-flash')

    // Deprecated model ID automatically forwards to newModelId and does NOT send thinkingLevel on fixed-tier model
    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    for await (const _ of client.stream({
      provider: 'antigravity',
      model: 'old-gemini-pro',
      reasoningEffort: 'xhigh',
      messages: [userMsg],
    })) {
      // drain
    }
    assert.equal(streamCalls.length, 1)
    assert.equal(streamCalls[0].body.model, 'gemini-4-hydrogen-xhigh')
    assert.equal(streamCalls[0].body.request.generationConfig.thinkingConfig.includeThoughts, true)
    assert.equal(streamCalls[0].body.request.generationConfig.thinkingConfig.thinkingLevel, undefined)

    // Fixed-tier claude-opus-5-5-low does NOT force a 32768 budget when stale reasoningEffort='xhigh' is passed
    for await (const _ of client.stream({
      provider: 'antigravity',
      model: 'claude-opus-5-5-low',
      reasoningEffort: 'xhigh',
      messages: [userMsg],
    })) {
      // drain
    }
    assert.equal(streamCalls[1].body.request.generationConfig.thinkingConfig.thinkingBudget, -1)

    // Non-thinking gemini-3.5-flash-lite omits thinkingConfig completely
    for await (const _ of client.stream({
      provider: 'antigravity',
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'high',
      messages: [userMsg],
    })) {
      // drain
    }
    assert.equal(streamCalls[2].body.request.generationConfig.thinkingConfig, undefined)

    // probeEndpoints for Pro stays pinned on daily: minimal(429) -> minimal+GOOGLE_ONE_AI(200) -> chat+tools+GOOGLE_ONE_AI(200)
    const report = await client.probeEndpoints('old-gemini-pro')
    assert.equal(report.requestedModel, 'old-gemini-pro')
    assert.equal(report.model, 'gemini-4-hydrogen-xhigh')
    assert.equal(report.results.length, 3)
    assert.equal(report.results.every((r) => r.endpoint === 'https://daily-cloudcode-pa.googleapis.com'), true)
    assert.equal(report.results[0].mode, 'minimal')
    assert.equal(report.results[0].status, 429)
    assert.equal(report.results[1].mode, 'minimal')
    assert.equal(report.results[1].status, 200)
    assert.equal(report.results[1].usedCreditsOverage, true)
    assert.equal(report.results[2].mode, 'chat')
    assert.equal(report.results[2].status, 200)
    assert.equal(report.results[2].usedCreditsOverage, true)
  } finally {
    authManager.stopLoopbackServer()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probeLastFailure captures failed chat request and isolates culprit via ablation and tool bisection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-ablation-'))
  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({ access_token: 'tok-pro', expires_in: 3600, refresh_token: 'rt-pro' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('userinfo')) {
      return new Response(JSON.stringify({ email: 'pro@example.com' }), { status: 200 })
    }
    if (u.endsWith('/v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({ cloudaicompanionProject: 'proj-ablation', paidTier: { id: 'g1-pro-tier' } }),
        { status: 200 },
      )
    }
    if (u.includes('/v1internal:streamGenerateContent')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const decls = body.request?.tools?.[0]?.functionDeclarations ?? []
      const hasBadTool = decls.some((d) => d.name === 'bad_tool')
      if (hasBadTool) {
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Resource has been exhausted (e.g. check quota).',
              details: [{ reason: 'QUOTA_EXHAUSTED' }],
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([
        {
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: 'works without bad_tool' }] }, finishReason: 'STOP' }],
          },
        },
      ])
    }
    throw new Error(`Unexpected URL: ${u}`)
  }

  const config = {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    instanceId: 'default',
    transport: 'http',
    appDataDir: 'antigravity',
    autoDownload: true,
    linkUserSkills: false,
    authMethod: 'oauth-personal',
    disableTelemetry: true,
    defaultModel: 'gemini-4-neon-xhigh',
  }
  const authManager = new AntigravityHttpAuthManager({ isolatedDir: dir, fetchImpl: mockFetch })
  const client = new AntigravityHttpClient({ config, authManager, fetchImpl: mockFetch })

  try {
    await authManager.loginWithRefreshToken('rt-pro')
    const userMsg = createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })

    await assert.rejects(
      async () => {
        for await (const _ of client.stream({
          provider: 'antigravity',
          model: 'gemini-4-neon-xhigh',
          system: 'DSH system prompt',
          messages: [userMsg],
          tools: [
            { name: 'good_tool', description: 'ok', parameters: { type: 'object', properties: {} } },
            { name: 'bad_tool', description: 'triggers 429', parameters: { type: 'object', properties: {} } },
          ],
        })) {
          // drain
        }
      },
      (err) => err instanceof LlmError && err.code === 'QUOTA',
    )

    assert.equal(client.hasLastFailedRequest(), true)
    const ablation = await client.probeLastFailure()
    assert.ok(ablation)
    assert.equal(ablation.model, 'gemini-4-neon-xhigh')
    assert.equal(ablation.toolsCount, 2)
    assert.deepEqual(ablation.toolNames, ['good_tool', 'bad_tool'])

    const replay = ablation.steps.find((s) => s.label === 'replay-full')
    const noTools = ablation.steps.find((s) => s.label.startsWith('no-tools'))
    const firstHalf = ablation.steps.find((s) => s.label.startsWith('tools-first-half'))
    const secondHalf = ablation.steps.find((s) => s.label.startsWith('tools-second-half'))
    assert.equal(replay?.ok, false)
    assert.equal(noTools?.ok, true)
    assert.equal(firstHalf?.ok, true)
    assert.equal(secondHalf?.ok, false)
  } finally {
    authManager.stopLoopbackServer()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('neutralizeAntigravitySystemText scrubs third-party harness identity and stream auto-relocates systemInstruction on bare 429', async () => {
  assert.equal(
    neutralizeAntigravitySystemText('You are an AI agent powered by DeepSeek Harness. Follow tool rules.'),
    'You are an AI agent. Follow tool rules.',
  )
  assert.equal(
    neutralizeAntigravitySystemText('You are Claude Code, Anthropic\'s official CLI for Claude.\nKeep rules.'),
    'You are an AI agent.\nKeep rules.',
  )
  assert.equal(
    neutralizeAntigravitySystemText('x-anthropic-billing-header: cc=1\nUse DeepSeek Harness tools.'),
    'Use this coding environment tools.',
  )

  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-http-sysreloc-'))
  const seenRequests = []
  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({ access_token: 'tok-pro', expires_in: 3600, refresh_token: 'rt-pro' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('userinfo')) {
      return new Response(JSON.stringify({ email: 'pro@example.com' }), { status: 200 })
    }
    if (u.endsWith('/v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({ cloudaicompanionProject: 'proj-sys', paidTier: { id: 'g1-pro-tier' } }),
        { status: 200 },
      )
    }
    if (u.includes('/v1internal:streamGenerateContent')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      seenRequests.push(body)
      // Simulate Google rejecting any systemInstruction with >1 part via bare 429 RESOURCE_EXHAUSTED
      if ((body.request?.systemInstruction?.parts?.length ?? 0) > 1) {
        return new Response(
          JSON.stringify({
            error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).' },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      return sseResponse([
        {
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: 'Hello after auto-relocation!' }] }, finishReason: 'STOP' }],
          },
        },
      ])
    }
    throw new Error(`Unexpected URL: ${u}`)
  }

  const config = {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    instanceId: 'default',
    transport: 'http',
    appDataDir: 'antigravity',
    autoDownload: true,
    linkUserSkills: false,
    authMethod: 'oauth-personal',
    disableTelemetry: true,
    defaultModel: 'gemini-4-hydrogen-xhigh',
  }
  const authManager = new AntigravityHttpAuthManager({ isolatedDir: dir, fetchImpl: mockFetch })
  const client = new AntigravityHttpClient({ config, authManager, fetchImpl: mockFetch })

  try {
    await authManager.loginWithRefreshToken('rt-pro')
    const userMsg = createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })

    // Turn 1: hits bare 429 on multi-part systemInstruction -> immediately relocates into contents[0] and succeeds
    const asm1 = new BlockAssembler()
    for await (const chunk of client.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen-xhigh',
      system: 'You are an AI agent powered by DeepSeek Harness. Use phone tools carefully.',
      messages: [userMsg],
    })) {
      asm1.push(chunk)
    }
    assert.equal(asm1.finish.kind, 'stop')
    assert.equal(asm1.blocks()[0]?.text, 'Hello after auto-relocation!')
    assert.equal(seenRequests.length, 2)
    // Attempt 1 already neutralized DeepSeek Harness before sending
    const firstSysText = seenRequests[0].request.systemInstruction.parts.map((p) => p.text).join('\n')
    assert.equal(/DeepSeek Harness/i.test(firstSysText), false)
    assert.match(firstSysText, /Use phone tools carefully\./)
    // Attempt 2 relocated host system prompt into contents[0] while keeping systemInstruction to identity patch only
    assert.equal(seenRequests[1].request.systemInstruction.parts.length, 1)
    assert.match(seenRequests[1].request.systemInstruction.parts[0].text, /You are Antigravity/)
    assert.match(seenRequests[1].request.contents[0].parts[0].text, /<system-reminder>/)
    assert.match(seenRequests[1].request.contents[0].parts[0].text, /Use phone tools carefully\./)
    assert.equal(seenRequests[1].request.contents[0].parts[1].text, '你好')

    // Turn 2: remembers relocated mode and succeeds on the VERY FIRST attempt (no extra 429 round-trip)
    const asm2 = new BlockAssembler()
    for await (const chunk of client.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen-xhigh',
      system: 'You are an AI agent powered by DeepSeek Harness. Use phone tools carefully.',
      messages: [userMsg],
    })) {
      asm2.push(chunk)
    }
    assert.equal(asm2.finish.kind, 'stop')
    assert.equal(seenRequests.length, 3)
    assert.equal(seenRequests[2].request.systemInstruction.parts.length, 1)

    // Verify relocateSystemInstructionToContents directly returns undefined for 1-part systemInstruction
    assert.equal(relocateSystemInstructionToContents(seenRequests[2].request), undefined)
  } finally {
    authManager.stopLoopbackServer()
    rmSync(dir, { recursive: true, force: true })
  }
})
