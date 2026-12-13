/**
 * dsh-approve-prefix: 在审批瀑布上按 "单命令前缀" 自动放行沙箱提权请求, 并提供会话级 night 模式.
 *
 * 插件做这些事:
 * 1. 在 `tools/pre-execute` 记录在途调用, `tools/result` 按执行令牌释放;
 * 2. 以 `{ prepend: true }` 把应答器插到 `approval/request` 瀑布最前面, 命令命中放行前缀时
 *    返回 `allowed-once`; 前缀未命中且参数里有 `approved: true` 时返回 `rejected`;
 *    其余 `next()` 交回人工审批 (见 approval/answerer.ts);
 * 3. 在 ToolStep 捕获前同步全局和各 agent 根注册表的 `approved` 声明;
 * 4. 有 systemPrompt 服务时, 注册一段系统提示词, 每次组装时列出当前放行前缀, 并简短说明
 *    `approved` 与前缀匹配条件; night 打开时另有一段说明夜里的行为规则;
 * 5. 有 webServer 时挂仅限 owner 的 HTTP 路由, 给会话视图 tab 管理当前会话的临时前缀与 night 开关;
 * 6. 有 commands 服务时注册 `/night` 命令, 与对话视图 tab 写同一份会话状态;
 * 7. 前缀或 night 实际变更后, 向受影响的已加载 agent 注入完整审批状态快照, 不唤醒空闲会话.
 *
 * 放行前缀来自三处, 全部由用户显式给出: profile 装配层的静态 `prefixes`, settings 里由配置页
 * 维护的持久前缀, 以及只在当前会话生效的临时前缀. 插件不从审批结果里学任何东西:
 * dsh 的审批接缝只有 `allowed-once` 一个放行结果, 无法区分 "允许一次" 与更长期的授权.
 *
 * night 是会话级开关, 只存进程内存: 打开期间交互类工具在 `tools/pre-execute` 最外层被拒,
 * 只有命中放行前缀的提权会放行, 其余提权 (以及别的插件发起的审批询问) 直接拒绝而不弹人工卡片.
 * 重启后开关全部归零, 提示词明确报告 Night mode 已关闭.
 *
 * 判定失败, 命令取不回或配置非法时都按 "不自动放行" 处理 (fail-closed).
 *
 * @module dsh-approve-prefix
 */

import { installApprovalAnswerer } from './approval/answerer.js'
import { installApprovedSchema, lookupTool } from './approval/approved-schema.js'
import { installInteractiveToolGuard } from './approval/block-interactive.js'
import { PendingCommands } from './approval/pending-commands.js'
import { RejectionFeedback } from './approval/rejection-feedback.js'
import { installNightCommand } from './command/night.js'
import {
  DEFAULT_PREFIXES,
  DEFAULT_TOOLS,
  normalizeConfig,
  presentToolNames,
} from './config.js'
import type { AgentLike, AgentsServiceLike, AssembleContextLike, PluginContext, ToolsServiceLike } from './host-types.js'
import { DEFAULT_NIGHT_BLOCKED_TOOLS, DEFAULT_NIGHT_EXEMPT_TOOLS } from './night/blocked.js'
import { NightStates } from './night/state.js'
import { PersistentPrefixes } from './prefix/persistent.js'
import { sessionKeyOf } from './prefix/session-key.js'
import { TemporaryPrefixes } from './prefix/temporary.js'
import {
  ALLOW_PREFIX_SECTION_NAME,
  ALLOW_PREFIX_SECTION_ORDER,
  renderAllowPrefixSection,
} from './prompt/allow-prefixes.js'
import {
  NIGHT_SECTION_NAME,
  NIGHT_SECTION_ORDER,
  renderNightSection,
} from './prompt/night-mode.js'
import { injectApprovalStateUpdate, prefixEntriesKey } from './prompt/prefix-updates.js'
import { mountSessionPrefixRoutes } from './session-api/routes.js'
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PersistentPrefixEntry } from './prefix/settings.js'

export interface Config {
  prefixes: string[]
  tools: string[]
  allowedEscalationModes: string[]
  extraDeniedCharacters: string[]
  onlyEscalations: boolean
  temporaryPrefixLimit: number
  debug: boolean
  pendingCapacity: number
  nightBlockedTools: string[]
  nightExemptTools: string[]
  nightCommand: boolean
  persistentPrefixes: Volatile<PersistentPrefixEntry[]>
}

interface ConfigInput {
  prefixes?: string[]
  tools?: string[]
  allowedEscalationModes?: string[]
  extraDeniedCharacters?: string[]
  onlyEscalations?: boolean
  temporaryPrefixLimit?: number
  debug?: boolean
  pendingCapacity?: number
  nightBlockedTools?: string[]
  nightExemptTools?: string[]
  nightCommand?: boolean
  persistentPrefixes?: PersistentPrefixEntry[]
}

export const Config: z<ConfigInput, Config> = z.object({
  prefixes: z.array(z.string()).default([...DEFAULT_PREFIXES]),
  tools: z.array(z.string()).default([...DEFAULT_TOOLS]),
  allowedEscalationModes: z.array(z.string()).default(['danger-full-access']),
  extraDeniedCharacters: z.array(z.string()).default([]),
  onlyEscalations: z.boolean().default(true),
  temporaryPrefixLimit: z.number().step(1).min(1).default(32),
  debug: z.boolean().default(false),
  pendingCapacity: z.number().step(1).min(1).default(128),
  nightBlockedTools: z.array(z.string()).default([...DEFAULT_NIGHT_BLOCKED_TOOLS]),
  nightExemptTools: z.array(z.string()).default([...DEFAULT_NIGHT_EXEMPT_TOOLS]),
  nightCommand: z.boolean().default(true),
  persistentPrefixes: z.array(z.object({
    tool: z.string(),
    prefix: z.string(),
  })).default([]).volatile(),
})

/** 插件模块名. */
export const name = 'approve-prefix'

/**
 * 从 `ctx.get('tools')` 取出按名查找.
 * @param value - 可能还没就绪的 tools 服务.
 * @returns 查得到工具时的查找函数, 否则 undefined. 第二参是 agent / scope, 用来看见 preset 平面上的 bash.
 */
function toolLookup(value: unknown): ((name: string, scope?: unknown) => unknown) | undefined {
  if (typeof value !== 'object' || value === null || !('get' in value)) return undefined
  if (typeof value.get !== 'function') return undefined
  return (name: string, scope?: unknown) => lookupTool(value as ToolsServiceLike, name, scope)
}

/**
 * 安装插件.
 * @param ctx - dsh 的 Cordis Context.
 * @param rawConfig - profile 装配层的 config, 缺省时使用代码默认值.
 */
export function apply(ctx: PluginContext, configInput: Config): void {
  const config = normalizeConfig(configInput)
  const pending = new PendingCommands(config.pendingCapacity)
  const feedback = new RejectionFeedback(config.pendingCapacity)
  feedback.install(ctx)
  const temporary = new TemporaryPrefixes(config.temporaryPrefixLimit)
  const night = new NightStates()
  const persistent = new PersistentPrefixes(configInput.persistentPrefixes)
  const renderPrefixes = (context: AssembleContextLike): string => {
    const lookup = toolLookup(ctx.get('tools'))
    const scope = context.scope ?? context.agent
    return renderAllowPrefixSection({
      tools: presentToolNames(
        config.tools,
        lookup === undefined ? undefined : name => lookup(name, scope),
      ),
      staticPrefixes: config.prefixes,
      persistent: persistent.list(),
      temporary: temporary.list(sessionKeyOf(context.agent)),
      allowedEscalationModes: config.allowedEscalationModes,
      extraDeniedCharacters: config.extraDeniedCharacters,
      onlyEscalations: config.onlyEscalations,
    })
  }
  const renderNight = (context: AssembleContextLike): string => renderNightSection({
    on: night.isOn(sessionKeyOf(context.agent)),
    blockedTools: config.nightBlockedTools,
    exemptTools: config.nightExemptTools,
    allowedEscalationModes: config.allowedEscalationModes,
  })
  const injectState = (agent: AgentLike): void => {
    injectApprovalStateUpdate(agent, renderPrefixes({ agent }), renderNight({ agent }))
  }
  let agents: AgentsServiceLike | undefined
  const notifySession = (sessionKey: string): void => {
    const agent = agents?.get(sessionKey)
    if (agent === undefined) return
    injectState(agent)
    ctx.logger.info(`dsh-approve-prefix: approval state changed; injected context into ${sessionKey}`)
  }
  ctx.inject(['agents'], (agentCtx) => {
    const registry = agentCtx.agents
    if (registry === undefined) return
    agentCtx.effect(() => {
      agents = registry
      return () => { agents = undefined }
    })
  })
  // Loader 在提交 Volatile 值后只通知所属插件 fiber, 监听器必须注册在主 ctx 上.
  let previousPersistent = prefixEntriesKey(persistent.list())
  ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some(path => path[0] === 'persistentPrefixes')) return
    const current = prefixEntriesKey(persistent.list())
    if (current === previousPersistent) return
    previousPersistent = current
    const liveAgents = agents?.list() ?? []
    for (const agent of liveAgents) injectState(agent)
    ctx.logger.info(`dsh-approve-prefix: persistent prefixes changed; injected context into ${liveAgents.length} live agents`)
  })

  installInteractiveToolGuard(ctx, {
    states: night,
    blocked: config.nightBlockedTools,
    exempt: config.nightExemptTools,
  })

  pending.install(ctx, config.tools)
  installApprovalAnswerer(ctx, { config, pending, temporary, night, feedback, persistent })
  installApprovedSchema(ctx, config.tools)

  /*
   * systemPrompt 同样可选: 没有提示词服务时审批照常, 只是模型看不到当前前缀表.
   * 文本闭包每次组装都重读持久表, 当前会话的临时表, 以及这个会话的 night 状态.
   */
  ctx.inject(['systemPrompt'], (promptCtx) => {
    const systemPrompt = promptCtx.systemPrompt
    if (systemPrompt === undefined) return
    systemPrompt.section({
      name: ALLOW_PREFIX_SECTION_NAME,
      order: ALLOW_PREFIX_SECTION_ORDER,
      interpolate: false,
      text: renderPrefixes,
    })
    systemPrompt.section({
      name: NIGHT_SECTION_NAME,
      order: NIGHT_SECTION_ORDER,
      interpolate: false,
      text: renderNight,
    })
  })

  /*
   * commands 是可选的: 没有命令注册表时对话视图 tab 照样能开关 night, 只是没有 /night.
   * 注册用 inject 等命令服务就绪, 因为 apply 阶段它可能还没 provide.
   */
  if (config.nightCommand) {
    ctx.inject(['commands'], (commandCtx) => {
      const registered = installNightCommand(commandCtx, { states: night, onChange: notifySession })
      if (!registered) {
        commandCtx.logger.warn('dsh-approve-prefix: commands service is present but has no register(); /night is unavailable')
      }
    })
  }

  // WebServer 在分派前执行认证. 无 WebServer 的环境仍可使用审批功能.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    if (webServer === undefined) return
    mountSessionPrefixRoutes({
      effect: (callback) => webCtx.effect(callback),
      webServer,
    }, {
      list: (sessionKey) => temporary.list(sessionKey),
      update: (sessionKey, state) => {
        const previousPrefixes = prefixEntriesKey(temporary.list(sessionKey))
        const previousNight = night.isOn(sessionKey)
        // 前缀校验失败时整批不提交; 两项写入之间不 await, 完成后才发布一个快照.
        if (state.entries !== undefined) {
          const error = temporary.replace(sessionKey, state.entries)
          if (error !== undefined) return error
        }
        if (state.night !== undefined) night.set(sessionKey, state.night)
        if (previousPrefixes !== prefixEntriesKey(temporary.list(sessionKey))
          || previousNight !== night.isOn(sessionKey)) notifySession(sessionKey)
        return undefined
      },
      defaultTool: () => presentToolNames(config.tools, toolLookup(webCtx.get('tools')))[0] ?? 'bash',
      limit: config.temporaryPrefixLimit,
      night: (sessionKey) => night.isOn(sessionKey),
      blockedTools: config.nightBlockedTools,
      exemptTools: config.nightExemptTools,
    })
  })
}
