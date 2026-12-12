import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgyAcpAgentController, type AntigravityDriverDeps } from './acp-agent-driver.js'
import type { AntigravityPluginConfig } from './types.js'

interface AttachedControllerEntry {
  readonly agent: Agent
  readonly controller: AgyAcpAgentController
  detachEffect?: () => void
}

/**
 * Non-destructive routing coordinator between DSH's native `@deepseek-ai/dsh-agent-loop`
 * and Google Antigravity ACP (`antigravity acp`).
 *
 * Rather than disabling or replacing the host `agent-loop` factory, this router leaves
 * `agent-loop` intact and attaches an in-place `AgyAcpAgentController` to every live
 * `Agent` (both existing agents on plugin load and every newly announced agent via
 * `agent/created`, which runs while the agent is still inside `initializeAgent`'s
 * maintenance window). If this plugin is disabled, unloaded, or fails to load, core
 * `agent-loop` continues operating normally and all hooked methods are cleanly restored.
 */
export class AntigravityAgentRouter {
  private disposed = false
  private readonly entries = new WeakMap<Agent, AttachedControllerEntry>()
  private readonly activeEntries = new Set<AttachedControllerEntry>()
  private detachCreatedListener: (() => void) | undefined

  constructor(
    private readonly ctx: Context,
    _config: AntigravityPluginConfig,
    private readonly deps: AntigravityDriverDeps,
  ) {}

  attachToHost(): void {
    if (this.disposed) return

    // Attach to any agents that were already created before this plugin mounted
    // (for example, dynamic enable / HMR reload in DSH Desktop or Web).
    for (const agent of this.ctx.agents.list()) {
      this.attachController(agent, agent.ctx)
    }

    // `AgentLoop.initializeAgent` emits `agent/created` serially inside `agent.runMaintenance`
    // before returning `{ agent, dispose }` to callers, guaranteeing hooks are installed
    // before any turn can start.
    this.detachCreatedListener = this.ctx.on('agent/created', ({ agent }) => {
      this.attachController(agent, agent.ctx)
      return undefined
    })
  }

  attachController(agent: Agent, cleanupCtx: Context): AgyAcpAgentController {
    const existing = this.entries.get(agent)
    if (existing) return existing.controller

    const controller = new AgyAcpAgentController(agent, this.deps)
    const entry: AttachedControllerEntry = { agent, controller }
    this.entries.set(agent, entry)
    this.activeEntries.add(entry)
    entry.detachEffect = cleanupCtx.effect(() => () => this.detachEntry(entry))
    return controller
  }

  private detachEntry(entry: AttachedControllerEntry): Promise<void> {
    if (!this.activeEntries.has(entry)) return Promise.resolve()
    this.activeEntries.delete(entry)
    if (this.entries.get(entry.agent) === entry) {
      this.entries.delete(entry.agent)
    }
    entry.detachEffect = undefined
    return entry.controller.dispose()
  }

  /**
   * Recycles all active `antigravity acp` child processes (e.g. after sign-in, sign-out, or
   * CLI version upgrade) without detaching the router from live or future agents.
   */
  async resetConnections(): Promise<void> {
    if (this.disposed) return
    const list = [...this.activeEntries]
    await Promise.allSettled(list.map((entry) => entry.controller.resetConnection()))
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.detachCreatedListener?.()
    this.detachCreatedListener = undefined

    const list = [...this.activeEntries]
    this.activeEntries.clear()
    await Promise.allSettled(
      list.map(async (entry) => {
        if (this.entries.get(entry.agent) === entry) {
          this.entries.delete(entry.agent)
        }
        const detachEffect = entry.detachEffect
        entry.detachEffect = undefined
        try {
          detachEffect?.()
        } catch {
          // Ignore effect cleanup error if agent scope is already disposed.
        }
        await entry.controller.dispose()
      }),
    )
  }
}

/** Backwards-compatible export alias retained from 0.1.0. */
export { AntigravityAgentRouter as AntigravityRouterFactory }
