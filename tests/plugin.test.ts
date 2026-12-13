/**
 * 插件接线测试: 用假 Context 驱动 pre-execute, 审批瀑布, 会话前缀 HTTP, night 开关与
 * `/night` 命令, 断言放行, 转人工, 持久前缀, 会话级临时前缀以及 night 各条分支.
 */

import { describe, expect, test } from 'bun:test'

import { APPROVED_PARAMETER_DESCRIPTION } from '../src/approval/approved-schema.ts'
import type {
  ApprovalOutcome,
  AgentLike,
  PrefixUpdateMessageLike,
  ApprovalRequestLike,
  CommandDefinitionLike,
  CommandResultLike,
  HttpRequestLike,
  HttpResponseLike,
  InjectedContext,
  PromptSectionLike,
  ToolDefinitionLike,
  ToolExecutionLike,
  ToolResultLike,
  PostToolDecisionLike,
  WebServerRouteLike,
} from '../src/host-types.ts'
import { apply } from '../src/index.ts'
import type { ApprovePrefixSettings, PersistentPrefixEntry } from '../src/prefix/settings.ts'
import { ALLOW_PREFIX_SECTION_NAME, ALLOW_PREFIX_SECTION_ORDER } from '../src/prompt/allow-prefixes.ts'
import { NIGHT_SECTION_NAME, NIGHT_SECTION_ORDER } from '../src/prompt/night-mode.ts'
import { nightPath, prefixesPath, statePath } from '../src/session-api/paths.ts'

/** 人工拒绝在测试里的占位结果. */
const HUMAN_REJECT: ApprovalOutcome = 'rejected'
/** 人工允许一次在测试里的占位结果. */
const HUMAN_ALLOW: ApprovalOutcome = 'allowed-once'
/** 测试用的两个会话. */
const FIRST_SESSION = 'session-first'
const SECOND_SESSION = 'session-second'
/** 生产默认 prefixes 为空. 需要命中前缀的判定用例必须显式传入. */
const MATCH_PREFIXES = { prefixes: ['gh api'] }
/** 默认被 night 拦下的工具, 用来断言名单生效. */
const INTERACTIVE_TOOL = 'ask_user_question'
/** 默认免拦的工具, 用来断言免拦名单生效. */
const EXEMPT_TOOL = 'exit_plan_mode'

/** 假的 settings 存储, 模拟在配置页面里编辑并跨进程保留的配置. */
interface FakeSettingsStore {
  persistentPrefixes: PersistentPrefixEntry[]
}

/** 假 HTTP 响应. */
interface HttpResult {
  status: number
  headers: Record<string, string>
  body: string
}

/** night 资源的响应体. */
interface NightPayload {
  night: boolean
  blockedTools: string[]
  exemptTools: string[]
}

/** 假 Context 暴露给测试的驱动接口. */
interface FakeHost {
  /** 走一次 tools/pre-execute, 让插件记下命令; 也可以用来观察 night 的拦截. */
  preExecute(execution: {
    callId: string
    command: unknown
    name?: string
    approved?: unknown
    sessionKey?: string
  }): Promise<unknown>
  /** 走一次 approval/request; humanOutcome 表示下游应答者给出的结果. */
  approve(request: ApprovalRequestLike, humanOutcome?: ApprovalOutcome): Promise<ApprovalOutcome>
  /** 将审批后的宿主错误通过 post-execute 提交. */
  postExecute(request: ApprovalRequestLike, result: ToolResultLike, nextDecision?: PostToolDecisionLike): Promise<PostToolDecisionLike>
  /** 走一次已注册的 HTTP 路由. */
  request(method: string, url: string, init?: { body?: unknown; headers?: Record<string, string> }): Promise<HttpResult>
  /** 模拟 WebServer 向 handler 传入的身份. */
  setPrincipal(kind: string | undefined): void
  /** 插件写下的日志. */
  logs: string[]
  /** 当前某工具的 parameters, 用于看 schema 补丁. */
  toolParameters(name: string): unknown
  /** 模拟 bash 重新注册, 触发 tools/change. */
  replaceTool(name: string, parameters: Record<string, unknown>): void
  /** 模拟宿主宣告一个新 agent (agent/created). */
  createAgent(agent: object): void
  /** 给某个 agent 平面的工具定义; 与全局注册表分开. */
  setAgentTool(agent: object, name: string, parameters: Record<string, unknown>): void
  /** 取某个 agent 平面上某工具的 parameters. */
  agentToolParameters(agent: object, name: string): unknown
  finish(): void
  disposeAgent(agent: object): void
  /** 插件注册的系统提示词段. */
  sections: PromptSectionLike[]
  /** 插件注册的斜杠命令, 按名取. */
  command(name: string): CommandDefinitionLike | undefined
  /** 走一次斜杠命令. */
  runCommand(name: string, rawInput: string, sessionKey?: string): CommandResultLike | undefined
  /**
   * 某个 agent 收到的 followup 上下文.
   *
   * 开关不应该往这里写任何东西, 所以它总是空的; 留着是为了在测试里断言这一点.
   */
  followups: string[]
  /** 已加载 agent 收到的前缀变更上下文, 按会话分组. */
  updates: Map<string, PrefixUpdateMessageLike[]>
  /** 模拟 Loader 提交 Volatile 配置并在主 fiber 上派发变更. */
  setPersistentPrefixes(entries: PersistentPrefixEntry[], paths?: readonly (readonly string[])[]): void
}

interface CreateHostOptions {
  agents?: boolean
  webServer?: boolean
  commands?: boolean
  registryReady?: boolean
}

/** 用最小结构实现 Context, 记录监听器与路由, 并在测试里手动触发. */
function createHost(
  rawConfig?: unknown,
  store: FakeSettingsStore = { persistentPrefixes: [] },
  options: CreateHostOptions = {},
): FakeHost {
  const preExecuteListeners: Array<(execution: ToolExecutionLike, next: () => Promise<unknown>) => Promise<unknown>> = []
  const approvalListeners: Array<(request: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>> = []
  const postExecuteListeners: Array<(execution: ToolExecutionLike, result: ToolResultLike, next: () => Promise<PostToolDecisionLike>) => Promise<PostToolDecisionLike>> = []
  const changeListeners: Array<() => void> = []
  const agentCreatedListeners: Array<(payload: { agent: object }) => void> = []
  /** agent 平面上的工具: scope -> 工具名 -> 定义. */
  const agentTools = new Map<object, Map<string, ToolDefinitionLike>>()
  const resultListeners: Array<(execution: ToolExecutionLike) => void> = []
  const disposedListeners: Array<(payload: { agent: object }) => void> = []
  let latest: ToolExecutionLike
  const routes: WebServerRouteLike[] = []
  const logs: string[] = []
  const prepended: boolean[] = []
  const followups: string[] = []
  const updates = new Map<string, PrefixUpdateMessageLike[]>([
    [FIRST_SESSION, []], [SECOND_SESSION, []],
  ])
  const liveAgents = new Map<string, AgentLike>([FIRST_SESSION, SECOND_SESSION].map(id => [id, {
    session: { id },
    inject(message) { updates.get(id)!.push(message) },
  }]))
  const volatileListeners: Array<(paths: readonly (readonly string[])[]) => void> = []
  const commands = new Map<string, CommandDefinitionLike>()
  let principal: string | undefined = 'owner'
  const webEnabled = options.webServer !== false
  const commandsEnabled = options.commands !== false
  const sections: PromptSectionLike[] = []
  const toolRegistry = new Map<string, ToolDefinitionLike>([
    ['bash', { parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } }],
    ['pwsh', { parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } }],
  ])

  /* 自引用: inject 回调把同一个假 Context 交给插件, 于是回调里能读到已就绪的服务属性. */
  const ctx: InjectedContext = {
    get(name: string): unknown {
      if (name === 'tools') return ctx.tools
      if (name === 'commands') return ctx.commands
      return undefined
    },
    agents: options.agents === false ? undefined : {
      get: id => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    },
    tools: {
      guard() { return () => {} },
      get(name: string, scope?: unknown): ToolDefinitionLike | undefined {
        if (options.registryReady === false) throw Object.assign(new Error(), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
        if (scope !== undefined && typeof scope === 'object' && scope !== null) {
          return agentTools.get(scope)?.get(name) ?? toolRegistry.get(name)
        }
        return toolRegistry.get(name)
      },
    },
    systemPrompt: {
      section(section: PromptSectionLike): () => void {
        sections.push(section)
        return () => {}
      },
    },
    commands: commandsEnabled
      ? {
        register(definition: CommandDefinitionLike): () => void {
          commands.set(definition.name, definition)
          return () => {}
        },
      }
      : undefined,
    webServer: webEnabled
      ? {
        register(route: WebServerRouteLike): unknown {
          routes.push(route)
          return () => {}
        },
      }
      : undefined,
    on(event: string, listener: unknown, options?: { prepend?: boolean }): unknown {
      /* 与 cordis 一致: 先注册的先跑, 于是插件内部的注册次序就是优先级. */
      if (event === 'loader/volatile-update') volatileListeners.push(listener as never)
      if (event === 'tools/pre-execute') {
        if (options?.prepend) preExecuteListeners.unshift(listener as never)
        else preExecuteListeners.push(listener as never)
      }
      if (event === 'tools/result') resultListeners.push(listener as never)
      if (event === 'tools/post-execute') postExecuteListeners.push(listener as never)
      if (event === 'tools/change') changeListeners.push(listener as () => void)
      if (event === 'agent/created') agentCreatedListeners.push(listener as never)
      if (event === 'agent/disposed') disposedListeners.push(listener as never)
      if (event === 'approval/request') {
        approvalListeners.push(listener as never)
        prepended.push(options?.prepend === true)
      }
      return () => {}
    },
    inject(dependencies: readonly string[], callback: (context: InjectedContext) => void): unknown {
      const ready = dependencies.every((dep) => {
        if (dep === 'agents') return options.agents !== false
        if (dep === 'webServer') return webEnabled
        if (dep === 'commands') return commandsEnabled
        return true
      })
      if (!ready) return undefined
      callback(ctx)
      return undefined
    },
    effect<T>(callback: () => T): T {
      return callback()
    },
    logger: {
      info: (message: string) => { logs.push(message) },
      warn: (message: string) => { logs.push(message) },
      debug: (message: string) => { logs.push(message) },
    },
  }

  const configInput = {
    ...(typeof rawConfig === 'object' && rawConfig !== null ? rawConfig : {}),
    persistentPrefixes: {
      get: (): ApprovePrefixSettings['persistentPrefixes'] =>
        store.persistentPrefixes.map(entry => ({ ...entry })),
    },
  }
  apply(ctx, configInput)
  if (!prepended.every(value => value)) throw new Error('the approval listener must be prepended')

  return {
    logs,
    sections,
    followups,
    updates,
    setPersistentPrefixes(entries, paths = [['persistentPrefixes']]) {
      store.persistentPrefixes = entries
      for (const listener of volatileListeners) listener(paths)
    },
    toolParameters(name) {
      return toolRegistry.get(name)?.parameters
    },
    command(name) {
      return commands.get(name)
    },
    runCommand(name, rawInput, sessionKey = FIRST_SESSION) {
      const definition = commands.get(name)
      if (definition === undefined) return undefined
      return definition.handler({ rawInput, agent: agentOf(sessionKey, followups) })
    },
    replaceTool(name, parameters) {
      toolRegistry.set(name, { parameters })
      for (const listener of changeListeners) listener()
    },
    createAgent(agent) {
      for (const listener of agentCreatedListeners) listener({ agent })
    },
    setAgentTool(agent, name, parameters) {
      const layer = agentTools.get(agent) ?? new Map<string, ToolDefinitionLike>()
      layer.set(name, { parameters })
      agentTools.set(agent, layer)
    },
    agentToolParameters(agent, name) {
      return agentTools.get(agent)?.get(name)?.parameters
    },
    finish() {
      for (const listener of resultListeners) listener(latest)
    },
    disposeAgent(agent) {
      for (const listener of disposedListeners) listener({ agent })
    },
    async preExecute(execution) {
      const argumentsValue: Record<string, unknown> = { command: execution.command, description: 'test call' }
      if ('approved' in execution) argumentsValue['approved'] = execution.approved
      const value: ToolExecutionLike & { agent?: unknown } = {
        name: execution.name ?? 'bash',
        callId: execution.callId,
        arguments: argumentsValue,
        token: Symbol(), signal: new AbortController().signal,
        agent: liveAgents.get(execution.sessionKey ?? FIRST_SESSION),
      }
      latest = value
      /* 与 cordis 的 waterfall 一致: 先注册的监听器先跑, 不调用 next() 就结束整条链. */
      let index = 0
      const next = async (): Promise<unknown> => {
        const listener = preExecuteListeners[index]
        index += 1
        return listener === undefined ? { kind: 'allow' } : listener(value, next)
      }
      return next()
    },
    async approve(request, humanOutcome = HUMAN_REJECT) {
      const id = (request.agent as AgentLike | undefined)?.session?.id
      if (id !== undefined) request = { ...request, agent: liveAgents.get(id) }
      let index = 0
      const next = async (): Promise<ApprovalOutcome> => {
        index += 1
        const listener = approvalListeners[index]
        return listener === undefined ? humanOutcome : listener(request, next)
      }
      const first = approvalListeners[0]
      if (first === undefined) return humanOutcome
      return first(request, next)
    },
    async postExecute(request, result, nextDecision = { kind: 'accept' }) {
      const execution: ToolExecutionLike = {
        token: latest?.token ?? Symbol(), signal: new AbortController().signal,
        name: request.toolName,
        callId: request.callId ?? '',
        arguments: {},
        agent: liveAgents.get((request.agent as AgentLike | undefined)?.session?.id ?? ''),
      }
      let index = 0
      const next = async (): Promise<PostToolDecisionLike> => {
        const listener = postExecuteListeners[index++]
        return listener === undefined ? nextDecision : listener(execution, result, next)
      }
      const resultDecision = await next()
      for (const listener of resultListeners) listener(execution)
      return resultDecision
    },
    async request(method, url, init) {
      const pathname = url.split('?')[0] ?? url
      const route = matchRoute(routes, pathname)
      if (route === undefined) return { status: 404, headers: {}, body: '' }
      const bodyText = init?.body === undefined ? '' : JSON.stringify(init.body)
      const headers: Record<string, string> = { ...init?.headers }
      if (init?.body !== undefined && headers['content-type'] === undefined) headers['content-type'] = 'application/json'
      const req: HttpRequestLike = {
        method,
        url,
        headers,
        async *[Symbol.asyncIterator]() {
          if (bodyText !== '') yield bodyText
        },
      }
      const state: HttpResult = { status: 0, headers: {}, body: '' }
      const res: HttpResponseLike = {
        writeHead(status, responseHeaders) {
          state.status = status
          state.headers = responseHeaders ?? {}
        },
        end(chunk) {
          state.body = chunk ?? ''
        },
      }
      await route.handler(req, res, principal === undefined ? undefined : { principal: { kind: principal } })
      return state
    },
    setPrincipal(kind) {
      principal = kind
    },
  }
}

function matchRoute(routes: readonly WebServerRouteLike[], pathname: string): WebServerRouteLike | undefined {
  const exact = routes.find(route => route.kind === 'exact' && route.path === pathname)
  if (exact !== undefined) return exact
  let best: WebServerRouteLike | undefined
  for (const route of routes) {
    if (route.kind !== 'prefix') continue
    if (pathname === route.path || pathname.startsWith(`${route.path}/`)) {
      if (best === undefined || route.path.length > best.path.length) best = route
    }
  }
  return best
}

function payloadOf(result: HttpResult): { entries: PersistentPrefixEntry[]; defaultTool: string; limit: number } {
  return JSON.parse(result.body) as { entries: PersistentPrefixEntry[]; defaultTool: string; limit: number }
}

function nightPayloadOf(result: HttpResult): NightPayload {
  return JSON.parse(result.body) as NightPayload
}

/**
 * 造一个假 agent 视图.
 *
 * 带上 `followup`: 真实宿主里它是 agent 上的一个方法, 用来给 agent 塞一条待处理的输入.
 * 插件不应该在切换开关时调它, 所以测试要能观察到 "这里始终是空的".
 * @param sessionKey - 会话 id.
 * @param followups - 收到上下文文本时追加到这里.
 * @returns agent 视图.
 */
function agentOf(sessionKey: string, followups: string[] = []): unknown {
  return {
    session: { id: sessionKey },
    followup(message: { content: readonly { type: string, text?: string }[] }): void {
      followups.push(message.content.map(block => block.text ?? '').join(''))
    },
  }
}

/** 构造一次沙箱提权审批请求. */
function escalation(callId: string, mode = 'danger-full-access', sessionKey: string = FIRST_SESSION): ApprovalRequestLike {
  return {
    toolName: 'bash',
    callId,
    reason: `escalate sandbox to ${mode}: the command needs host credentials`,
    agent: agentOf(sessionKey),
  }
}

describe('静态前缀判定', () => {
  test('默认静态前缀为空, 不自动放行 gh api', async () => {
    const host = createHost()
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
    expect(host.logs.some(line => line.includes('auto-approved'))).toBe(false)
  })

  test('放行单条 gh api 的提权请求', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user --jq .login' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
    expect(host.logs.join('\n')).toContain('auto-approved a sandbox escalation to danger-full-access')
  })

  test('放行带环境变量前缀的单条 gh api 命令', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'ENVA=aaa gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
  })

  test('带管道或链式的命令转人工', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user | jq .login' })
    await host.preExecute({ callId: 'call-2', command: 'gh api user; rm -rf /tmp/x' })
    await host.preExecute({ callId: 'call-3', command: 'gh api user && gh auth status' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
    expect(await host.approve(escalation('call-2'))).toBe(HUMAN_REJECT)
    expect(await host.approve(escalation('call-3'))).toBe(HUMAN_REJECT)
  })

  test('前缀不匹配的命令转人工', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh auth status' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
  })

  test('没有记录命令的审批转人工', async () => {
    const host = createHost()
    expect(await host.approve(escalation('call-unknown'))).toBe(HUMAN_REJECT)
  })

  test('白名单之外的提权档位转人工', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1', 'workspace-write'))).toBe(HUMAN_REJECT)
  })

  test('默认只应答提权请求', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve({ toolName: 'bash', callId: 'call-1', reason: 'a policy plugin asks' })).toBe(HUMAN_REJECT)
  })

  test('onlyEscalations 为 false 时也应答普通审批', async () => {
    const host = createHost({ ...MATCH_PREFIXES, onlyEscalations: false })
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve({ ...escalation('call-1'), reason: 'a policy plugin asks' })).toBe(HUMAN_ALLOW)
  })

  test('自定义前缀与额外拒绝字符生效', async () => {
    const host = createHost({ prefixes: ['gh'] })
    await host.preExecute({ callId: 'call-1', command: 'gh auth status' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
    const strict = createHost({ ...MATCH_PREFIXES, extraDeniedCharacters: ['-'] })
    await strict.preExecute({ callId: 'call-1', command: 'gh api user --jq .login' })
    expect(await strict.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
  })

  test('未列入 tools 的工具不参与', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve({ ...escalation('call-1'), toolName: 'python' })).toBe(HUMAN_REJECT)
  })

  test('一次记录只消费一次', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
  })

  test('非法配置在加载时抛错', () => {
    expect(() => createHost({ weird: true })).toThrow(/unknown config key/)
    expect(() => createHost({ allowedEscalationModes: ['full'] })).toThrow(/unknown mode/)
    expect(() => createHost({ allowedEscalationModes: [] })).toThrow(/must not be empty/)
    expect(() => createHost({ tools: [] })).toThrow(/must not be empty/)
    expect(() => createHost({ pendingCapacity: 0 })).toThrow(/pendingCapacity/)
    expect(() => createHost({ temporaryPrefixLimit: 0 })).toThrow(/temporaryPrefixLimit/)
  })
})

describe('模型自报 approved: true', () => {
  test('前缀未命中且写了布尔 true 时直接拒绝, 不转人工', async () => {
    const host = createHost()
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /', approved: true })
    expect(await host.approve(escalation('call-1'), 'cancelled')).toBe('rejected')
  })

  test('前缀未命中但没写 approved 时仍转人工', async () => {
    const host = createHost()
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-1'), 'cancelled')).toBe('cancelled')
  })

  test('approved 不是布尔 true 时仍转人工', async () => {
    const host = createHost()
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /', approved: 'true' })
    expect(await host.approve(escalation('call-1'), 'cancelled')).toBe('cancelled')
  })

  test('前缀命中时即使写了 approved: true 也放行', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user', approved: true })
    expect(await host.approve(escalation('call-1'), 'cancelled')).toBe(HUMAN_ALLOW)
  })

  test('档位不在白名单时即使写了 approved: true 也转人工', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'call-1', command: 'gh api user', approved: true })
    expect(await host.approve(escalation('call-1', 'workspace-write'), 'cancelled')).toBe('cancelled')
  })

  test('pwsh 同样认 approved: true', async () => {
    const host = createHost({ prefixes: [], tools: ['bash', 'pwsh'] })
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /', name: 'pwsh', approved: true })
    expect(await host.approve({ ...escalation('call-1'), toolName: 'pwsh' }, 'cancelled')).toBe('rejected')
  })

  test('把 approved 补进 bash 的参数 schema', () => {
    const host = createHost()
    const parameters = host.toolParameters('bash') as { properties: { approved: { type: string; description: string } } }
    expect(parameters.properties.approved.type).toBe('boolean')
    expect(parameters.properties.approved.description).toBe(APPROVED_PARAMETER_DESCRIPTION)
    expect((parameters as { required?: string[] }).required).not.toContain('approved')
  })

  test('默认也给已注册的 pwsh 补 approved', () => {
    const host = createHost()
    const parameters = host.toolParameters('pwsh') as { properties: { approved: { type: string } } }
    expect(parameters.properties.approved.type).toBe('boolean')
  })

  test('显式只配 bash 时不改 pwsh', () => {
    const host = createHost({ tools: ['bash'] })
    const parameters = host.toolParameters('pwsh') as { properties: { approved?: unknown } }
    expect(parameters.properties.approved).toBeUndefined()
  })

  test('tools/change 后给重新注册的工具再补一次', () => {
    const host = createHost()
    host.replaceTool('bash', { type: 'object', properties: { command: { type: 'string' } } })
    const parameters = host.toolParameters('bash') as { properties: { approved: { type: string } } }
    expect(parameters.properties.approved.type).toBe('boolean')
  })

  test('根注册表延迟就绪或卸载时不打断注册, 就绪后补上会话工具的字段', () => {
    const options = { registryReady: false }
    const host = createHost({}, { persistentPrefixes: [] }, options)
    const agent = { session: { id: FIRST_SESSION } }
    const scoped = { type: 'object', properties: {} }
    host.setAgentTool(agent, 'bash', scoped)
    host.createAgent(agent)
    expect(scoped.properties).not.toHaveProperty('approved')
    options.registryReady = true
    host.replaceTool('bash', { type: 'object', properties: {} })
    expect(scoped.properties).toHaveProperty('approved.type', 'boolean')
    options.registryReady = false
    expect(() => host.replaceTool('bash', {})).not.toThrow()
  })

  test('相同 callId 不跨 agent 或工具串用, 已结束的命令不再参与审批', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'same', command: 'gh api user' })
    await host.preExecute({ callId: 'same', command: 'git status', sessionKey: SECOND_SESSION })
    expect(await host.approve(escalation('same', 'danger-full-access', SECOND_SESSION))).toBe(HUMAN_REJECT)
    expect(await host.approve({ ...escalation('same'), toolName: 'pwsh' })).toBe(HUMAN_REJECT)
    expect(await host.approve(escalation('same'))).toBe(HUMAN_ALLOW)
    await host.preExecute({ callId: 'done', command: 'gh api user' })
    host.finish()
    expect(await host.approve(escalation('done'))).toBe(HUMAN_REJECT)
  })

  test('同一 agent 上并发重号的调用无法消歧, 不自动放行', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.preExecute({ callId: 'same', command: 'git status' })
    await host.preExecute({ callId: 'same', command: 'gh api user' })
    expect(await host.approve(escalation('same'))).toBe(HUMAN_REJECT)
    host.finish()
    expect(await host.approve(escalation('same'))).toBe(HUMAN_REJECT)
  })

  test('最后一个共享定义的 agent 释放后撤回字段', () => {
    const host = createHost({ tools: ['bash'] })
    const parameters = { type: 'object', properties: {} }
    const a = {}, b = {}
    for (const agent of [a, b]) {
      host.setAgentTool(agent, 'bash', parameters)
      host.createAgent(agent)
    }
    host.disposeAgent(a)
    expect(parameters.properties).toHaveProperty('approved')
    host.disposeAgent(b)
    expect(parameters.properties).not.toHaveProperty('approved')
  })

  test('agent/created 时给 agent 平面的活定义补 approved (0.2.2 首轮就能看到)', () => {
    const host = createHost({ tools: ['bash'] })
    const agent = { sessionId: 'agent-plane' }
    host.setAgentTool(agent, 'bash', { type: 'object', properties: { command: { type: 'string' } } })
    host.createAgent(agent)
    const parameters = host.agentToolParameters(agent, 'bash') as { properties: { approved: { type: string } } }
    expect(parameters.properties.approved.type).toBe('boolean')
  })

  test('tools/change 后 agent 平面的活定义再补一次', () => {
    const host = createHost({ tools: ['bash'] })
    const agent = { sessionId: 'agent-plane' }
    host.setAgentTool(agent, 'bash', { type: 'object', properties: { command: { type: 'string' } } })
    host.createAgent(agent)
    // 重新注册得到新定义对象, tools/change 应把它再补一次.
    host.setAgentTool(agent, 'bash', { type: 'object', properties: { command: { type: 'string' } } })
    host.replaceTool('bash', { type: 'object', properties: { command: { type: 'string' } } })
    const parameters = host.agentToolParameters(agent, 'bash') as { properties: { approved: { type: string } } }
    expect(parameters.properties.approved.type).toBe('boolean')
  })
})

describe('自动拒绝反馈的关联', () => {
  const failure: ToolResultLike = {
    isError: true,
    error: { message: 'the user rejected escalating this command to "danger-full-access"; it stays denied' },
  }

  test('自检失败仍 rejected, 反馈仅关联同会话同工具同调用且只消费一次', async () => {
    const host = createHost()
    const request = escalation('call-feedback')
    const accept: PostToolDecisionLike = { kind: 'accept' }
    await host.preExecute({ callId: request.callId!, command: 'git status', approved: true })
    expect(await host.approve(request, HUMAN_ALLOW)).toBe('rejected')
    expect(await host.postExecute({ ...request, agent: agentOf(SECOND_SESSION) }, failure, accept)).toBe(accept)
    expect(await host.postExecute({ ...request, toolName: 'pwsh' }, failure, accept)).toBe(accept)
    expect(await host.postExecute({ ...request, callId: 'other-call' }, failure, accept)).toBe(accept)
    const decision = await host.postExecute(request, failure, accept)
    expect(decision.kind).toBe('block')
    if (decision.kind === 'block') expect(decision.feedback).toHaveLength(1)
    expect(await host.postExecute(request, failure, accept)).toBe(accept)
  })

  test('night 对 shell 和其它插件的拒绝均传递反馈, 缺少调用身份时不猜测', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    for (const toolName of ['bash', 'chrome_open']) {
      const request = { ...escalation(`feedback-${toolName}`), toolName }
      expect(await host.approve(request, HUMAN_ALLOW)).toBe('rejected')
      const result = toolName === 'bash' ? failure : { isError: true, error: { message: `the user rejected tool "${toolName}"` } }
      expect((await host.postExecute(request, result)).kind).toBe('block')
    }
    const unidentified = { ...escalation('missing-id'), callId: undefined }
    expect(await host.approve(unidentified, HUMAN_ALLOW)).toBe('rejected')
    const accept: PostToolDecisionLike = { kind: 'accept' }
    expect(await host.postExecute(unidentified, failure, accept)).toBe(accept)
  })

  test('不覆盖人工拒绝, 成功, 取消或下游已提供的反馈', async () => {
    const host = createHost()
    const accept: PostToolDecisionLike = { kind: 'accept' }
    const human = escalation('human-call')
    expect(await host.approve(human, HUMAN_REJECT)).toBe('rejected')
    expect(await host.postExecute(human, failure, accept)).toBe(accept)

    const cases: Array<[ToolResultLike, PostToolDecisionLike]> = [
      [{ isError: false }, accept],
      [{ isError: true, error: { message: 'tool call aborted' } }, accept],
      [failure, { kind: 'block', feedback: [{ type: 'text', text: 'other policy' }] }],
      [failure, { kind: 'accept', content: [{ type: 'text', text: 'other feedback' }] }],
    ]
    for (const [result, downstream] of cases) {
      const request = escalation('protected-call')
      await host.preExecute({ callId: request.callId!, command: 'git status', approved: true })
      expect(await host.approve(request, HUMAN_ALLOW)).toBe('rejected')
      expect(await host.postExecute(request, result, downstream)).toBe(downstream)
      expect(await host.postExecute(request, failure, accept)).toBe(accept)
    }
  })
})

describe('点击允许一次不会带来自动放行', () => {
  test('人工放行之后, 同类请求仍然转人工', async () => {
    const host = createHost({ prefixes: [] })
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'), HUMAN_ALLOW)).toBe(HUMAN_ALLOW)
    await host.preExecute({ callId: 'call-2', command: 'gh api user' })
    expect(await host.approve(escalation('call-2'))).toBe(HUMAN_REJECT)
    await host.preExecute({ callId: 'call-3', command: 'gh api repos' })
    expect(await host.approve(escalation('call-3'))).toBe(HUMAN_REJECT)
    expect(host.logs.some(line => line.includes('auto-approved'))).toBe(false)
  })

  test('人工拒绝同样不会改变后续判定', async () => {
    const host = createHost({ prefixes: [] })
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'), HUMAN_REJECT)).toBe(HUMAN_REJECT)
    await host.preExecute({ callId: 'call-2', command: 'gh api user' })
    expect(await host.approve(escalation('call-2'))).toBe(HUMAN_REJECT)
  })
})

describe('持久前缀 (来自 settings)', () => {
  test('settings 里的前缀对所有会话生效', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [{ tool: 'bash', prefix: 'gh api' }] }
    const host = createHost({ prefixes: [] }, store)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1', 'danger-full-access', FIRST_SESSION))).toBe(HUMAN_ALLOW)
    await host.preExecute({ callId: 'call-2', command: 'gh api repos', sessionKey: SECOND_SESSION })
    expect(await host.approve(escalation('call-2', 'danger-full-access', SECOND_SESSION))).toBe(HUMAN_ALLOW)
  })

  test('settings 变更立即生效, 不需要重启', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const host = createHost({ prefixes: [] }, store)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
    store.persistentPrefixes = [{ tool: 'bash', prefix: 'gh api' }]
    await host.preExecute({ callId: 'call-2', command: 'gh api user' })
    expect(await host.approve(escalation('call-2'))).toBe(HUMAN_ALLOW)
  })

  test('持久前缀只匹配对应工具', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [{ tool: 'pwsh', prefix: 'gh api' }] }
    const host = createHost({ prefixes: [], tools: ['bash', 'pwsh'] }, store)
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_REJECT)
  })
})

describe('会话级临时前缀', () => {
  test('临时前缀只对写入的那个会话生效', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const host = createHost({ prefixes: [] }, store)
    const put = await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    expect(put.status).toBe(200)
    expect(store.persistentPrefixes).toEqual([])
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1', 'danger-full-access', FIRST_SESSION))).toBe(HUMAN_ALLOW)
    await host.preExecute({ callId: 'call-2', command: 'gh api user', sessionKey: SECOND_SESSION })
    expect(await host.approve(escalation('call-2', 'danger-full-access', SECOND_SESSION))).toBe(HUMAN_REJECT)
  })

  test('临时前缀不跨实例保留', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const first = createHost({ prefixes: [] }, store)
    await first.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    await first.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await first.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)

    const restarted = createHost({ prefixes: [] }, store)
    await restarted.preExecute({ callId: 'call-2', command: 'gh api user' })
    expect(await restarted.approve(escalation('call-2'))).toBe(HUMAN_REJECT)
  })

  test('临时写入不会改动 settings', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [{ tool: 'bash', prefix: 'gh api' }] }
    const host = createHost({ prefixes: [] }, store)
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'npm run' }] } })
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [] } })
    expect(store.persistentPrefixes).toEqual([{ tool: 'bash', prefix: 'gh api' }])
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
  })

  test('PUT 清空只影响当前会话', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const host = createHost({ prefixes: [] }, store)
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'npm run' }] } })
    await host.request('PUT', prefixesPath(SECOND_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'npm run' }] } })
    expect((await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [] } })).status).toBe(200)
    await host.preExecute({ callId: 'call-1', command: 'npm run build' })
    expect(await host.approve(escalation('call-1', 'danger-full-access', FIRST_SESSION))).toBe(HUMAN_REJECT)
    await host.preExecute({ callId: 'call-2', command: 'npm run build', sessionKey: SECOND_SESSION })
    expect(await host.approve(escalation('call-2', 'danger-full-access', SECOND_SESSION))).toBe(HUMAN_ALLOW)
  })

  test('可以用非默认工具名写入临时前缀', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const host = createHost({ prefixes: [], tools: ['bash', 'custom'] }, store)
    expect((await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'custom', prefix: 'gh api' }] } })).status).toBe(200)
    await host.preExecute({ callId: 'call-1', command: 'gh api user', name: 'custom' })
    expect(await host.approve({ ...escalation('call-1'), toolName: 'custom' })).toBe(HUMAN_ALLOW)
    await host.preExecute({ callId: 'call-2', command: 'gh api user' })
    expect(await host.approve(escalation('call-2'))).toBe(HUMAN_REJECT)
  })
})

describe('前缀变更上下文', () => {
  function expectCurrentSnapshot(host: FakeHost, sessionId: string): PrefixUpdateMessageLike {
    const message = host.updates.get(sessionId)!.at(-1)!
    const sections = host.sections.filter(section => [ALLOW_PREFIX_SECTION_NAME, NIGHT_SECTION_NAME].includes(section.name))
      .map(section => ({
        name: section.name,
        text: typeof section.text === 'function'
          ? section.text({ agent: { session: { id: sessionId } } })
          : section.text,
      }))
    expect(message.id).toMatch(/^[a-f0-9]{32}$/)
    expect(message.role).toBe('user')
    expect(message.source).toEqual({
      kind: 'approve-prefix', form: 'snapshot',
      sections,
    })
    expect(message.content[0]!.text.endsWith(sections.map(section => section.text).join('\n\n'))).toBe(true)
    return message
  }

  test('临时前缀新增和清空只向对应会话注入完整规则, 不唤醒 agent', async () => {
    const host = createHost(MATCH_PREFIXES, { persistentPrefixes: [{ tool: 'bash', prefix: 'git status' }] })
    await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'npm run' }] },
    })
    const added = expectCurrentSnapshot(host, FIRST_SESSION)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
    expect(host.updates.get(SECOND_SESSION)).toHaveLength(0)
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [] } })
    const removed = expectCurrentSnapshot(host, FIRST_SESSION)
    expect(removed.id).not.toBe(added.id)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(2)
    expect(host.followups).toHaveLength(0)
  })

  test('无效写入, 认证拒绝与等价保存不注入', async () => {
    const host = createHost()
    const entries = [{ tool: 'bash', prefix: 'gh api' }, { tool: 'bash', prefix: 'git status' }]
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries } })
    await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'git   status' }, entries[0]] },
    })
    expect((await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'gh api | bash' }] },
    })).status).toBe(400)
    host.setPrincipal('guest')
    expect((await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [] } })).status).toBe(403)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
  })

  test('联合提交只发布最终快照, 单字段提交保留另一字段, 等价写入不通知', async () => {
    const host = createHost()
    const entries = [{ tool: 'bash', prefix: 'flutter' }]
    expect((await host.request('PUT', statePath(FIRST_SESSION), { body: { entries, night: true } })).status).toBe(200)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
    const on = expectCurrentSnapshot(host, FIRST_SESSION)
    expect(nightPayloadOf(await host.request('GET', statePath(FIRST_SESSION))).night).toBe(true)
    expect(payloadOf(await host.request('GET', statePath(FIRST_SESSION))).entries).toEqual(entries)

    expect((await host.request('PUT', statePath(FIRST_SESSION), { body: { entries: [], night: false } })).status).toBe(200)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(2)
    const off = expectCurrentSnapshot(host, FIRST_SESSION)
    expect(off.source.sections).not.toEqual(on.source.sections)
    expect(payloadOf(await host.request('GET', statePath(FIRST_SESSION))).entries).toEqual([])
    expect(nightPayloadOf(await host.request('GET', statePath(FIRST_SESSION))).night).toBe(false)

    await host.request('PUT', statePath(FIRST_SESSION), { body: { entries: [], night: false } })
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(2)
    host.runCommand('night', 'on')
    await host.request('PUT', statePath(FIRST_SESSION), { body: { entries } })
    expect(nightPayloadOf(await host.request('GET', statePath(FIRST_SESSION))).night).toBe(true)
    await host.request('PUT', statePath(FIRST_SESSION), { body: { night: false } })
    expect(payloadOf(await host.request('GET', statePath(FIRST_SESSION))).entries).toEqual(entries)
    expectCurrentSnapshot(host, FIRST_SESSION)
    expect(host.updates.get(SECOND_SESSION)).toHaveLength(0)
    expect(host.followups).toEqual([])
  })

  test('联合请求任一字段非法或认证失败都不部分写入, 不通知', async () => {
    const host = createHost({ temporaryPrefixLimit: 1 })
    const entries = [{ tool: 'bash', prefix: 'flutter' }]
    await host.request('PUT', statePath(FIRST_SESSION), { body: { entries, night: true } })
    for (const body of [
      { entries: [], night: 'off' },
      { entries: 'invalid', night: false },
      { entries: [{ tool: 'bash', prefix: 'gh api | bash' }], night: false },
      { entries: [...entries, { tool: 'bash', prefix: 'gh api' }], night: false },
      {},
    ]) {
      expect((await host.request('PUT', statePath(FIRST_SESSION), { body })).status).toBe(400)
    }
    host.setPrincipal('guest')
    expect((await host.request('PUT', statePath(FIRST_SESSION), { body: { entries: [], night: false } })).status).toBe(403)
    host.setPrincipal('owner')
    expect(payloadOf(await host.request('GET', statePath(FIRST_SESSION))).entries).toEqual(entries)
    expect(nightPayloadOf(await host.request('GET', statePath(FIRST_SESSION))).night).toBe(true)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
    expectCurrentSnapshot(host, FIRST_SESSION)
  })

  test('HTTP 与命令切换均通知完整状态, 持久前缀通知包含各会话当前 night', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    const on = expectCurrentSnapshot(host, FIRST_SESSION)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    host.runCommand('night', 'on')
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
    host.setPersistentPrefixes([{ tool: 'bash', prefix: 'gh api' }])
    const first = expectCurrentSnapshot(host, FIRST_SESSION)
    const second = expectCurrentSnapshot(host, SECOND_SESSION)
    expect(first.source.sections[1]).toEqual(on.source.sections[1])
    expect(second.source.sections[1]).not.toEqual(on.source.sections[1])
    host.runCommand('night', 'off')
    expectCurrentSnapshot(host, FIRST_SESSION)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(3)
    expect(host.followups).toEqual([])
  })

  test('持久前缀提交后通知全部已加载会话, 各自保留本会话临时表', async () => {
    const host = createHost()
    await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'npm run' }] },
    })
    host.setPersistentPrefixes([{ tool: 'bash', prefix: 'gh api' }])
    const first = expectCurrentSnapshot(host, FIRST_SESSION)
    const second = expectCurrentSnapshot(host, SECOND_SESSION)
    expect(first.source.sections).not.toEqual(second.source.sections)
    expect(first.id).not.toBe(second.id)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(2)
    expect(host.updates.get(SECOND_SESSION)).toHaveLength(1)
    host.setPersistentPrefixes([])
    expectCurrentSnapshot(host, FIRST_SESSION)
    expectCurrentSnapshot(host, SECOND_SESSION)
    expect(host.updates.get(SECOND_SESSION)).toHaveLength(2)
    expect(host.followups).toHaveLength(0)
  })

  test('加载时和等价持久提交不注入, 无关配置路径不触发', () => {
    const entries = [{ tool: 'bash', prefix: 'gh api' }, { tool: 'bash', prefix: 'git status' }]
    const host = createHost(undefined, { persistentPrefixes: entries })
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(0)
    host.setPersistentPrefixes([{ tool: 'bash', prefix: 'git   status' }, entries[0]])
    host.setPersistentPrefixes([], [['otherField']])
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(0)
    host.setPersistentPrefixes([])
    expectCurrentSnapshot(host, FIRST_SESSION)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(1)
  })

  test('没有 agents 服务或目标会话未加载时仍保存, 不创建和唤醒会话', async () => {
    const absent = createHost(undefined, { persistentPrefixes: [] }, { agents: false })
    absent.setPersistentPrefixes([{ tool: 'bash', prefix: 'gh api' }])
    expect((await absent.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'npm run' }] },
    })).status).toBe(200)
    expect(absent.updates.get(FIRST_SESSION)).toHaveLength(0)
    const host = createHost()
    expect((await host.request('PUT', prefixesPath('unloaded'), {
      body: { entries: [{ tool: 'bash', prefix: 'npm run' }] },
    })).status).toBe(200)
    expect(payloadOf(await host.request('GET', prefixesPath('unloaded'))).entries).toHaveLength(1)
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(0)
  })
})

describe('系统提示词', () => {
  function render(section: PromptSectionLike, sessionKey?: string): string {
    if (typeof section.text !== 'function') return section.text
    return section.text(sessionKey === undefined ? {} : { agent: { session: { id: sessionKey } } })
  }

  function sectionOf(sections: readonly PromptSectionLike[], name: string): PromptSectionLike {
    const found = sections.find(section => section.name === name)
    if (found === undefined) throw new Error(`missing prompt section ${name}`)
    return found
  }

  test('注册放行前缀段与 night 段, 次序固定', () => {
    const host = createHost()
    const prefix = sectionOf(host.sections, ALLOW_PREFIX_SECTION_NAME)
    expect(prefix.order).toBe(ALLOW_PREFIX_SECTION_ORDER)
    expect(prefix.interpolate).toBe(false)
    const night = sectionOf(host.sections, NIGHT_SECTION_NAME)
    expect(night.order).toBe(NIGHT_SECTION_ORDER)
    expect(night.interpolate).toBe(false)
    expect(night.order).toBeGreaterThan(prefix.order)
  })

  test('列出静态, 持久和当前会话临时前缀, 并说明 approved', async () => {
    const store: FakeSettingsStore = {
      persistentPrefixes: [{ tool: 'bash', prefix: 'git status' }],
    }
    const host = createHost({ prefixes: ['gh api'], tools: ['bash', 'pwsh'] }, store)
    const section = sectionOf(host.sections, ALLOW_PREFIX_SECTION_NAME)

    const first = render(section, FIRST_SESSION)
    expect(first).toContain('`gh api`')
    expect(first).toContain('`git status` (saved)')
    expect(first).toContain('approved:')
    expect(first).toContain('one simple command')
    expect(first).not.toContain('npm test')

    const put = await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'npm test' }] },
    })
    expect(put.status).toBe(200)
    const updated = render(section, FIRST_SESSION)
    expect(updated).toContain('`npm test` (this session)')
    expect(render(section, SECOND_SESSION)).not.toContain('npm test')
    expect(render(section)).not.toContain('npm test')

    store.persistentPrefixes = []
    expect(render(section, FIRST_SESSION)).not.toContain('git status')
    expect(render(section, FIRST_SESSION)).toContain('pwsh:')
    expect(render(section, FIRST_SESSION)).toContain('parsed by local pwsh')
  })

  test('提示词不列出注册表里没有的工具', () => {
    const host = createHost({ tools: ['bash', 'missing'] })
    const section = sectionOf(host.sections, ALLOW_PREFIX_SECTION_NAME)
    if (typeof section.text !== 'function') throw new Error('the prefix section must be computed per assembly')
    const text = section.text({ agent: { session: { id: FIRST_SESSION } } })
    expect(text).toContain('- bash:')
    expect(text).toContain('- none')
    expect(text).not.toContain('missing')
    expect(text).not.toContain('gh api')
    expect(text).not.toContain('/usr/bin/gh')
  })

  test('night 段始终明确状态, 开启时列出被拦与免拦名单', async () => {
    const host = createHost({ allowedEscalationModes: ['danger-full-access'] })
    const night = sectionOf(host.sections, NIGHT_SECTION_NAME)
    const off = render(night, FIRST_SESSION)
    expect(off.length).toBeGreaterThan(0)

    const put = await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(put.status).toBe(200)
    const text = render(night, FIRST_SESSION)
    expect(text).toContain('Night mode')
    expect(text).toContain(INTERACTIVE_TOOL)
    expect(text).not.toContain(EXEMPT_TOOL)
    expect(text).toContain('danger-full-access')
    expect(text).toContain('disappears when the harness restarts')
    expect(render(night, SECOND_SESSION)).toBe(off)
    expect(render(night)).toBe(off)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: false } })
    expect(render(night, FIRST_SESSION)).toBe(off)
  })
})

describe('night 开关', () => {
  test('默认关闭, 并且按会话隔离', async () => {
    const host = createHost()
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(false)
    const put = await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(put.status).toBe(200)
    expect(nightPayloadOf(put).night).toBe(true)
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(true)
    expect(nightPayloadOf(await host.request('GET', nightPath(SECOND_SESSION))).night).toBe(false)
  })

  test('响应体带上当前被拦与免拦名单', async () => {
    const host = createHost()
    const payload = nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION)))
    expect(payload.blockedTools).toEqual([INTERACTIVE_TOOL])
    expect(payload.exemptTools).toEqual([EXEMPT_TOOL])

    const custom = createHost({ nightBlockedTools: ['a', 'b'], nightExemptTools: ['b'] })
    const customPayload = nightPayloadOf(await custom.request('GET', nightPath(FIRST_SESSION)))
    expect(customPayload.blockedTools).toEqual(['a'])
    expect(customPayload.exemptTools).toEqual(['b'])
  })

  test('只接受布尔值, 身份缺席或非 owner 时拒绝读写', async () => {
    const host = createHost()
    expect((await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: 'on' } })).status).toBe(400)
    expect((await host.request('PUT', nightPath(FIRST_SESSION), { body: {} })).status).toBe(400)
    host.setPrincipal('guest')
    expect((await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })).status).toBe(403)
    host.setPrincipal('owner')
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(false)
    host.setPrincipal(undefined)
    expect((await host.request('GET', nightPath(FIRST_SESSION))).status).toBe(403)
  })

  test('陌生的会话资源路径是 404', async () => {
    const host = createHost()
    expect((await host.request('GET', '/api/plugins/dsh-approve-prefix/sessions/session-first/unknown')).status).toBe(404)
    expect((await host.request('GET', '/api/plugins/dsh-approve-prefix/sessions/bad id/night')).status).toBe(404)
  })

  test('重启后全部归零', async () => {
    const store: FakeSettingsStore = { persistentPrefixes: [] }
    const first = createHost(undefined, store)
    await first.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(nightPayloadOf(await first.request('GET', nightPath(FIRST_SESSION))).night).toBe(true)

    const restarted = createHost(undefined, store)
    expect(nightPayloadOf(await restarted.request('GET', nightPath(FIRST_SESSION))).night).toBe(false)
    expect(await restarted.preExecute({ callId: 'call-1', command: 'gh api user', name: INTERACTIVE_TOOL })).toEqual({ kind: 'allow' })
  })
})

describe('/night 命令', () => {
  test('裸调用取反, on / off 写明确值', () => {
    const host = createHost()
    expect(host.command('night')).toBeDefined()
    expect(host.runCommand('night', '')).toEqual({ kind: 'success', text: 'Night mode on: interactive tools are rejected and only prefix-matched escalations are approved.' })
    expect(host.runCommand('night', '')?.kind).toBe('success')
    expect(host.runCommand('night', 'on')?.kind).toBe('success')
    expect(host.runCommand('night', 'off')?.kind).toBe('success')
    expect(host.runCommand('night', '  ' )?.kind).toBe('success')
    expect(host.runCommand('night', 'maybe')?.kind).toBe('error')
  })

  test('命令与 HTTP 读的是同一份状态', async () => {
    const host = createHost()
    host.runCommand('night', 'on')
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(true)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: false } })
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(false)
    expect(host.runCommand('night', 'off')).toEqual({ kind: 'success', text: 'Night mode is already off for this session.' })
  })

  test('命令只影响自己的会话', async () => {
    const host = createHost()
    host.runCommand('night', 'on', FIRST_SESSION)
    expect(nightPayloadOf(await host.request('GET', nightPath(SECOND_SESSION))).night).toBe(false)
    expect(host.runCommand('night', 'off', SECOND_SESSION)).toEqual({ kind: 'success', text: 'Night mode is already off for this session.' })
  })

  test('没有 commands 服务时不注册命令, 其余照常', async () => {
    const host = createHost(undefined, { persistentPrefixes: [] }, { commands: false })
    expect(host.command('night')).toBeUndefined()
    expect(nightPayloadOf(await host.request('GET', nightPath(FIRST_SESSION))).night).toBe(false)
  })

  test('nightCommand 为 false 时不注册', () => {
    expect(createHost({ nightCommand: false }).command('night')).toBeUndefined()
  })

  test('切换开关只排入下一步骤的快照, 不唤醒会话', () => {
    const host = createHost()
    host.runCommand('night', 'on')
    host.runCommand('night', 'off')
    expect(host.updates.get(FIRST_SESSION)).toHaveLength(2)
    expect(host.updates.get(SECOND_SESSION)).toHaveLength(0)
    expect(host.followups).toEqual([])
  })
})

describe('night 期间的交互工具拦截', () => {
  test('被拦工具在 night 打开后被拒, 并带上自主决断的指示', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    const denied = await host.preExecute({ callId: 'call-1', command: 'asking', name: INTERACTIVE_TOOL })
    expect(denied).toMatchObject({ kind: 'deny' })
    expect((denied as { reason: string }).reason).toContain(INTERACTIVE_TOOL)
    expect((denied as { reason: string }).reason).toContain('Night mode is on')
  })

  test('免拦名单里的工具照常放行', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(await host.preExecute({ callId: 'call-1', command: 'plan', name: EXEMPT_TOOL })).toEqual({ kind: 'allow' })
  })

  test('没有打开 night 时不拦', async () => {
    const host = createHost()
    expect(await host.preExecute({ callId: 'call-1', command: 'asking', name: INTERACTIVE_TOOL })).toEqual({ kind: 'allow' })
  })

  test('只拦被拦名单里的工具', async () => {
    const host = createHost({ nightBlockedTools: ['only-this'] })
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(await host.preExecute({ callId: 'call-1', command: 'x', name: INTERACTIVE_TOOL })).toEqual({ kind: 'allow' })
    expect(await host.preExecute({ callId: 'call-2', command: 'x', name: 'only-this' })).toMatchObject({ kind: 'deny' })
  })

  test('别开了 night 的会话不影响本会话', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(SECOND_SESSION), { body: { night: true } })
    expect(await host.preExecute({ callId: 'call-1', command: 'asking', name: INTERACTIVE_TOOL, sessionKey: FIRST_SESSION })).toEqual({ kind: 'allow' })
    expect(await host.preExecute({ callId: 'call-2', command: 'asking', name: INTERACTIVE_TOOL, sessionKey: SECOND_SESSION })).toMatchObject({ kind: 'deny' })
  })
})

describe('night 期间的提权审批', () => {
  test('前缀未命中的提权直接拒绝, 不转人工', async () => {
    const host = createHost({ prefixes: [] })
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-1'), HUMAN_ALLOW)).toBe('rejected')
    expect(host.logs.join('\n')).toContain('rejected by night mode')
  })

  test('前缀命中的提权仍然自动放行', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'), HUMAN_REJECT)).toBe(HUMAN_ALLOW)
  })

  test('没有命令记录时也直接拒绝', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(await host.approve(escalation('call-unknown'), HUMAN_ALLOW)).toBe('rejected')
  })

  test('关掉 night 后回到人工卡片', async () => {
    const host = createHost({ prefixes: [] })
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-1'), HUMAN_ALLOW)).toBe('rejected')

    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: false } })
    await host.preExecute({ callId: 'call-2', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-2'), HUMAN_ALLOW)).toBe(HUMAN_ALLOW)

    host.runCommand('night', 'on')
    await host.preExecute({ callId: 'call-3', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-3'), HUMAN_ALLOW)).toBe('rejected')
  })

  test('night 只影响自己的会话', async () => {
    const host = createHost({ prefixes: [] })
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    await host.preExecute({ callId: 'call-1', command: 'rm -rf /' })
    expect(await host.approve(escalation('call-1', 'danger-full-access', FIRST_SESSION), HUMAN_ALLOW)).toBe('rejected')
    await host.preExecute({ callId: 'call-2', command: 'rm -rf /', sessionKey: SECOND_SESSION })
    expect(await host.approve(escalation('call-2', 'danger-full-access', SECOND_SESSION), HUMAN_ALLOW)).toBe(HUMAN_ALLOW)
  })

  /*
   * 别的插件用工具运行时的 ask 决策 (或直接调 ctx.approval.request) 发起的询问, 工具名不在
   * tools 里, 不参与前缀判定. 夜里这些请求必须在这里被拒掉, 否则会弹成人工卡片, agent 就停住等人.
   * dsh-plugin-chrome 首次开窗的同意卡片就是这一形态: tools/pre-execute 返回 { kind: 'ask' },
   * 由工具层转成一次 approval/request.
   */
  test('night 期间拒绝其它插件发起的审批询问', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    const asked = { toolName: 'chrome_open', callId: 'call-1', reason: '首次在会话 abc 中启动可见 Chrome 窗口, 理由: 打开内部管理后台核对订单状态. 同意后本会话内的浏览器操作不再询问.', agent: agentOf(FIRST_SESSION) }
    expect(await host.approve(asked, HUMAN_ALLOW)).toBe('rejected')
    expect(host.logs.join('\n')).toContain('rejected by night mode')
  })

  test('其它插件的提权请求在 night 期间同样被拒', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(await host.approve({ ...escalation('call-1'), toolName: 'ptc' }, HUMAN_ALLOW)).toBe('rejected')
    expect(await host.approve({ ...escalation('call-2'), toolName: 'plugin_manager' }, HUMAN_ALLOW)).toBe('rejected')
  })

  /*
   * dsh-write-protect 的 request_writable_path 在工具体内直接调 ctx.approval.request,
   * toolName 是它自己的工具名, 理由里写的是它要放开哪条保护. 它同样不参与前缀判定,
   * 夜里必须被拒在这里, 否则申请会挂在一张等人点的卡片上.
   */
  test('night 期间拒绝 dsh-write-protect 的可写申请', async () => {
    const host = createHost(MATCH_PREFIXES)
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    const asked = {
      toolName: 'request_writable_path',
      callId: 'call-1',
      reason: 'grant write access to "/tmp/build-out" (outside the session workspace) for this session: 构建产物需要写在这里',
      agent: agentOf(FIRST_SESSION),
    }
    expect(await host.approve(asked, HUMAN_ALLOW)).toBe('rejected')
    // override 形态: 放开的是工作区里被保护的某段路径, 理由里带的是命中的模式.
    const override = {
      ...asked,
      callId: 'call-2',
      reason: 'grant write access to "/w/.git-worktree" for this session, overriding write protection on ".git"',
    }
    expect(await host.approve(override, HUMAN_ALLOW)).toBe('rejected')
  })

  test('关掉 night 后其它插件的询问回到人工卡片', async () => {
    const host = createHost()
    const asked = { toolName: 'chrome_open', callId: 'call-1', reason: '首次在会话 abc 中启动可见 Chrome 窗口', agent: agentOf(FIRST_SESSION) }
    expect(await host.approve(asked, HUMAN_ALLOW)).toBe(HUMAN_ALLOW)
    expect(await host.approve({ ...escalation('call-2'), toolName: 'python' }, HUMAN_REJECT)).toBe(HUMAN_REJECT)
  })

  test('night 只拒自己会话里其它插件的询问', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    const asked = (sessionKey: string) => ({ toolName: 'chrome_open', callId: 'call-1', reason: '首次开窗', agent: agentOf(sessionKey) })
    expect(await host.approve(asked(FIRST_SESSION), HUMAN_ALLOW)).toBe('rejected')
    expect(await host.approve(asked(SECOND_SESSION), HUMAN_ALLOW)).toBe(HUMAN_ALLOW)
  })

  test('night 期间取不到会话的询问不拦', async () => {
    const host = createHost()
    await host.request('PUT', nightPath(FIRST_SESSION), { body: { night: true } })
    expect(await host.approve({ toolName: 'chrome_open', callId: 'call-1', reason: '首次开窗' }, HUMAN_ALLOW)).toBe(HUMAN_ALLOW)
  })
})

describe('会话临时前缀 HTTP', () => {
  test('鉴权拒绝时不改表', async () => {
    const host = createHost({ prefixes: [] })
    host.setPrincipal(undefined)
    const denied = await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    expect(denied.status).toBe(403)
    host.setPrincipal('owner')
    const listed = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(listed.status).toBe(200)
    expect(payloadOf(listed).entries).toEqual([])
  })

  test('非 owner 不可读取前缀表', async () => {
    const host = createHost({ prefixes: [] })
    host.setPrincipal('guest')
    const result = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(result.status).toBe(403)
  })

  test('GET 与 PUT 读写同一会话, 跨会话互不可见', async () => {
    const host = createHost({ prefixes: [] })
    const put = await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    expect(put.status).toBe(200)
    expect(payloadOf(put).entries).toEqual([{ tool: 'bash', prefix: 'gh api' }])
    expect(payloadOf(put).defaultTool).toBe('bash')
    expect(payloadOf(put).limit).toBe(32)
    const other = await host.request('GET', prefixesPath(SECOND_SESSION))
    expect(payloadOf(other).entries).toEqual([])
    const same = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(payloadOf(same).entries).toEqual([{ tool: 'bash', prefix: 'gh api' }])
  })

  test('非法前缀 400 且不改表', async () => {
    const host = createHost({ prefixes: [] })
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    const invalid = await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api | jq' }] } })
    expect(invalid.status).toBe(400)
    const listed = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(payloadOf(listed).entries).toEqual([{ tool: 'bash', prefix: 'gh api' }])
  })

  test('超限拒绝且不改表', async () => {
    const host = createHost({ prefixes: [], temporaryPrefixLimit: 1 })
    await host.request('PUT', prefixesPath(FIRST_SESSION), { body: { entries: [{ tool: 'bash', prefix: 'gh api' }] } })
    const over = await host.request('PUT', prefixesPath(FIRST_SESSION), {
      body: { entries: [{ tool: 'bash', prefix: 'gh api' }, { tool: 'bash', prefix: 'npm run' }] },
    })
    expect(over.status).toBe(400)
    const listed = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(payloadOf(listed).entries).toEqual([{ tool: 'bash', prefix: 'gh api' }])
  })

  test('对不上的会话路径是 404', async () => {
    const host = createHost({ prefixes: [] })
    const missing = await host.request('GET', '/api/plugins/dsh-approve-prefix/sessions')
    expect(missing.status).toBe(404)
    const badId = await host.request('GET', '/api/plugins/dsh-approve-prefix/sessions/not valid/prefixes')
    expect(badId.status).toBe(404)
  })

  test('没有 webServer 时审批照常', async () => {
    const host = createHost({ prefixes: ['gh api'] }, { persistentPrefixes: [] }, { webServer: false })
    await host.preExecute({ callId: 'call-1', command: 'gh api user' })
    expect(await host.approve(escalation('call-1'))).toBe(HUMAN_ALLOW)
    const listed = await host.request('GET', prefixesPath(FIRST_SESSION))
    expect(listed.status).toBe(404)
  })
})
