import { spawn, type ChildProcess } from 'node:child_process'
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ContentBlock as AcpContentBlock,
  type InitializeResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk'

export interface AgyClientCallbacks {
  readonly onSessionUpdate?: (notification: SessionNotification) => void | Promise<void>
  readonly onRequestPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
  readonly onExit?: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void
}

export interface AgySpawnOptions {
  readonly binaryPath: string
  readonly cwd: string
  readonly isolatedDir: string
  readonly appDataDir: string
  readonly env: Record<string, string>
  readonly disableTelemetry?: boolean
  readonly dangerouslySkipPermissions?: boolean
  readonly extraArgs?: readonly string[]
  readonly callbacks?: AgyClientCallbacks
}

type AcpConnection = ReturnType<ReturnType<typeof createAcpClientApp>['connect']>

export class AgyAcpConnection {
  private readonly child: ChildProcess
  private readonly connection: AcpConnection
  private initialized: InitializeResponse | undefined
  private closing: Promise<void> | undefined
  private exited = false
  private spawnError: Error | undefined
  private exitSummary: string | undefined
  private resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private stderrTail = ''

  constructor(private readonly options: AgySpawnOptions) {
    const args = [
      'acp',
      '--gemini-dir',
      options.isolatedDir,
      '--app-data-dir',
      options.appDataDir,
      ...(options.disableTelemetry !== false ? ['--disable-telemetry'] : []),
      ...(options.dangerouslySkipPermissions === true ? ['--dangerously-skip-permissions'] : []),
      ...(options.extraArgs ?? []),
    ]

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve
    })

    this.child = spawn(options.binaryPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const markDead = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
      if (this.exited) return
      this.exited = true
      if (err) {
        this.spawnError = err
        this.exitSummary = `Failed to launch antigravity acp (${err.message})`
      } else {
        const stderr = this.stderrTail.trim()
        this.exitSummary =
          `antigravity acp process exited unexpectedly (code=${String(code)}, signal=${String(signal)})` +
          (stderr ? `: ${stderr}` : '')
      }
      options.callbacks?.onExit?.({ code, signal })
      this.resolveExit({ code, signal })
    }

    this.child.on('error', (err) => {
      markDead(null, null, err)
    })

    if (!this.child.stdin || !this.child.stdout) {
      markDead(null, null, new Error('antigravity acp process failed to expose stdio pipes'))
      throw this.spawnError!
    }

    // Prevent unhandled EPIPE / stream errors when the child exits mid-write.
    this.child.stdin.on('error', () => {})
    this.child.stdout.on('error', () => {})
    this.child.stderr?.on('error', () => {})

    this.child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })

    this.child.once('close', (code, signal) => {
      markDead(code, signal)
    })

    const app = createAcpClientApp({ name: 'dsh-antigravity' })
      .onNotification(methods.client.session.update, async ({ params }) => {
        await options.callbacks?.onSessionUpdate?.(params)
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (options.callbacks?.onRequestPermission) {
          return options.callbacks.onRequestPermission(params)
        }
        return { outcome: { outcome: 'cancelled' } }
      })

    const stream = ndJsonStream(
      NodeWritable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      NodeReadable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    )
    this.connection = app.connect(stream)
  }

  private async runRpc<T>(fn: () => Promise<T>): Promise<T> {
    if (this.spawnError) throw this.spawnError
    if (this.exited) {
      throw new Error(this.exitSummary ?? 'antigravity acp process is not running')
    }

    let settled = false
    const rpcPromise = fn().finally(() => {
      settled = true
    })
    // Prevent unhandled rejection if exitPromise wins the race first.
    rpcPromise.catch(() => {})

    const deathPromise = this.exitPromise.then(() => {
      if (this.spawnError) throw this.spawnError
      throw new Error(this.exitSummary ?? 'antigravity acp process exited unexpectedly')
    })

    return Promise.race([
      rpcPromise,
      deathPromise.then((neverVal) => neverVal, (err) => {
        if (settled) return rpcPromise
        throw err
      }),
    ])
  }

  get recentStderr(): string {
    return this.stderrTail.trim()
  }

  get isAlive(): boolean {
    return !this.exited && this.closing === undefined
  }

  get capabilities(): InitializeResponse | undefined {
    return this.initialized
  }

  async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
    if (this.initialized !== undefined) return this.initialized
    const res = await this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: 'dsh-antigravity',
            title: 'DeepSeek Harness Antigravity Plugin',
            version: '0.1.0',
          },
        },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
    this.initialized = res
    return res
  }

  async authenticate(methodId: string, signal?: AbortSignal): Promise<void> {
    await this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.authenticate,
        { methodId },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
  }

  async newSession(params: {
    readonly cwd: string
    readonly mcpServers?: readonly McpServer[]
    readonly systemPromptAppend?: string
    readonly signal?: AbortSignal
  }): Promise<NewSessionResponse> {
    const canAppendSystemPrompt = Boolean(
      (this.initialized?.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: boolean } } } | undefined)
        ?.antigravity?.systemPrompt?.append,
    )
    const _meta = params.systemPromptAppend && canAppendSystemPrompt
      ? { antigravity: { systemPrompt: { append: params.systemPromptAppend } } }
      : undefined
    return this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.session.new,
        {
          cwd: params.cwd,
          mcpServers: [...(params.mcpServers ?? [])],
          ...(_meta ? { _meta } : {}),
        },
        params.signal ? { cancellationSignal: params.signal } : undefined,
      ),
    )
  }

  async resumeOrLoadSession(params: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly McpServer[]
    readonly signal?: AbortSignal
  }): Promise<{ readonly configOptions?: SessionConfigOption[] | null }> {
    const caps = this.initialized?.agentCapabilities?.sessionCapabilities
    if (caps?.resume !== undefined) {
      const res: ResumeSessionResponse = await this.runRpc(() =>
        this.connection.agent.request(
          methods.agent.session.resume,
          {
            sessionId: params.sessionId,
            cwd: params.cwd,
            mcpServers: [...(params.mcpServers ?? [])],
          },
          params.signal ? { cancellationSignal: params.signal } : undefined,
        ),
      )
      return { configOptions: res.configOptions }
    }
    const res: LoadSessionResponse = await this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.session.load,
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: [...(params.mcpServers ?? [])],
        },
        params.signal ? { cancellationSignal: params.signal } : undefined,
      ),
    )
    return { configOptions: res.configOptions }
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<SetSessionConfigOptionResponse> {
    return this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.session.setConfigOption,
        { sessionId, configId, value },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
  }

  async prompt(
    sessionId: string,
    prompt: AcpContentBlock[],
    signal?: AbortSignal,
  ): Promise<PromptResponse> {
    return this.runRpc(() =>
      this.connection.agent.request(
        methods.agent.session.prompt,
        { sessionId, prompt },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.isAlive) return
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId })
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.isAlive) return
    try {
      await this.connection.agent.request(methods.agent.session.close, { sessionId })
    } catch {
      // Ignore if session already closed or transport died.
    }
  }

  async dispose(eofGraceMs = 3000, killGraceMs = 2000): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      if (this.exited) return
      try {
        this.child.stdin?.end()
      } catch {
        // Ignore broken pipe.
      }
      const waitWithTimeout = async (ms: number): Promise<boolean> => {
        let timer: NodeJS.Timeout | undefined
        try {
          return await Promise.race([
            this.exitPromise.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), ms)
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      if (await waitWithTimeout(eofGraceMs)) return
      try {
        this.child.kill('SIGTERM')
      } catch {
        // Ignore if already exited.
      }
      if (await waitWithTimeout(killGraceMs)) return
      try {
        this.child.kill('SIGKILL')
      } catch {
        // Ignore if already exited.
      }
      await this.exitPromise
    })()
    return this.closing
  }
}
