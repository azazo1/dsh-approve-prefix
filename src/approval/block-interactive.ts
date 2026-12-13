/**
 * night 期间硬拦下交互类工具.
 *
 * 拦在 `tools/pre-execute` 最外层: 本插件的监听器注册得早, 在不调用 `next()` 时
 * 直接结束整条瀑布, 命令记录与其它 pre-execute 监听器都不会再跑, 工具体也不会执行.
 *
 * 拦截是确定性的, 不依赖模型是否读懂了提示词; 取不到会话时一律不拦 (fail-open 到
 * 普通行为), 免得把别的会话或没有 agent 的调用一起挡掉.
 *
 * @module dsh-approve-prefix/approval/block-interactive
 */

import type { PluginContext, ToolExecutionLike } from '../host-types.js'
import { isNightBlocked } from '../night/blocked.js'
import type { NightStates } from '../night/state.js'
import { sessionKeyOf } from '../prefix/session-key.js'
import { NIGHT_REJECTION_GUIDANCE } from './rejection-feedback.js'

/** 拦截器需要的宿主状态. */
export interface InteractiveToolGuardDeps {
  /** 会话级 night 开关表. */
  readonly states: NightStates
  /** 被拦名单. */
  readonly blocked: readonly string[]
  /** 免拦名单. */
  readonly exempt: readonly string[]
}

/**
 * 把 night 的交互工具拦截接到 `tools/pre-execute` 上.
 *
 * 命中时不调 `next()`, 整条瀑布就此结束, 命令记录之类的下游监听器不会跑, 工具体也不会执行.
 * 使用 prepend, 避免在 Night 模式下先触发下游的交互式策略.
 * @param ctx - dsh 的 Cordis Context.
 * @param deps - 拦截器需要的宿主状态.
 */
export function installInteractiveToolGuard(
  ctx: PluginContext,
  deps: InteractiveToolGuardDeps,
): void {
  const check = (execution: ToolExecutionLike): string | undefined => {
    if (!isNightBlocked(execution.name, deps.blocked, deps.exempt)) return
    if (!deps.states.isOn(sessionKeyOf(execution.agent))) return
    return `Rejected automatically by dsh-approve-prefix: tool "${execution.name}" requires user interaction. ${NIGHT_REJECTION_GUIDANCE} This is not a human rejection.`
  }
  ctx.on('tools/pre-execute', async (execution, next) => {
    const reason = check(execution)
    return reason === undefined ? next() : { kind: 'deny', reason }
  }, { prepend: true })
  // 审批期间可切换 Night, 而其它前置策略也可能直接返回 allow.
  ctx.inject(['tools'], scope => { scope.tools?.guard(check) })
}
