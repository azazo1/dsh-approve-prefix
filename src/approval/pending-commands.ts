/**
 * DSH 的审批事件没有执行令牌. 只让同一个 agent 上同名工具的唯一在途调用参与判定,
 * 并在 tools/result 按宿主令牌释放, 包括未发起审批和未进入工具执行体的调用.
 *
 * @module dsh-approve-prefix/approval/pending-commands
 */

import type { ApprovalRequestLike, PluginContext, ToolExecutionLike } from '../host-types.js'
import { sessionKeyOf } from '../prefix/session-key.js'

export interface PendingCall {
  /** 命令原文. */
  readonly command: string
  /** 参数里的 `approved` 是否严格等于布尔 true. */
  readonly selfApproved: boolean
}

interface Entry {
  tokens: Set<symbol>
  signal: ToolExecutionLike['signal']
  call: PendingCall | undefined
}

export class PendingCommands {
  readonly #agents = new WeakMap<object, Map<string, Entry>>()
  readonly #retained = new Set<Entry>()

  constructor(private readonly capacity: number) {}

  install(ctx: PluginContext, tools: readonly string[]): void {
    ctx.on('tools/pre-execute', async (execution, next) => {
      if (tools.includes(execution.name)) this.record(execution)
      return next()
    })
    ctx.on('tools/result', ({ agent, name, callId, token }) => {
      if (typeof agent !== 'object' || agent === null) return
      const calls = this.#agents.get(agent)
      const key = JSON.stringify([name, callId])
      const entry = calls?.get(key)
      if (!entry?.tokens.delete(token) || entry.tokens.size !== 0) return
      this.#retained.delete(entry)
      calls?.delete(key)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      for (const entry of this.#agents.get(agent)?.values() ?? []) this.#retained.delete(entry)
      this.#agents.delete(agent)
    })
  }

  private record(execution: ToolExecutionLike): void {
    const { agent, name, callId, token, arguments: args } = execution
    if (!callId || typeof agent !== 'object' || agent === null || sessionKeyOf(agent) === undefined) return
    let calls = this.#agents.get(agent)
    if (!calls) this.#agents.set(agent, calls = new Map())
    const key = JSON.stringify([name, callId])
    const existing = calls.get(key)
    // 同一身份下的并发重号无法从审批载荷消歧, 两次都不能自动放行.
    if (existing) {
      existing.tokens.add(token)
      existing.call = undefined
      this.#retained.delete(existing)
      return
    }
    const data = typeof args === 'object' && args !== null ? args as Record<string, unknown> : undefined
    const command = data?.['command']
    const call = execution.host === undefined && typeof command === 'string'
      ? { command, selfApproved: data?.['approved'] === true }
      : undefined
    const entry = { tokens: new Set([token]), signal: execution.signal, call }
    calls.set(key, entry)
    if (!call) return
    if (this.#retained.size >= this.capacity) {
      const oldest = this.#retained.values().next().value
      if (oldest) {
        oldest.call = undefined
        this.#retained.delete(oldest)
      }
    }
    this.#retained.add(entry)
  }

  consume(request: ApprovalRequestLike): PendingCall | undefined {
    const { agent, toolName, callId } = request
    if (typeof agent !== 'object' || agent === null || !callId) return
    const entry = this.#agents.get(agent)?.get(JSON.stringify([toolName, callId]))
    if (!entry) return
    const call = entry.call
    entry.call = undefined
    this.#retained.delete(entry)
    return entry.signal.aborted ? undefined : call
  }
}
