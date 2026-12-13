/**
 * 参数声明和 DSH 原生派发生命周期.
 */

import { describe, expect, test } from 'bun:test'

import { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { APPROVED_PARAMETER_DESCRIPTION, installApprovedSchema, patchApprovedParameter } from '../src/approval/approved-schema.ts'
import { apply } from '../src/index.ts'
import { installInteractiveToolGuard } from '../src/approval/block-interactive.ts'
import { NightStates } from '../src/night/state.ts'

describe('patchApprovedParameter', () => {
  test('给 object schema 补上 boolean approved', () => {
    const parameters = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
    const restore = patchApprovedParameter(parameters)
    expect(parameters.properties.approved).toEqual({
      type: 'boolean',
      description: APPROVED_PARAMETER_DESCRIPTION,
    })
    expect(parameters.required).toEqual(['command'])
    restore!()
    expect(parameters.properties).not.toHaveProperty('approved')
  })

  test('已经是同一份字段时不再改写', () => {
    const parameters = {
      type: 'object',
      properties: {
        approved: { type: 'boolean', description: APPROVED_PARAMETER_DESCRIPTION },
      },
    }
    expect(patchApprovedParameter(parameters)).toBeUndefined()
  })

  test('已有非 boolean 的 approved 时不覆盖', () => {
    const parameters = {
      type: 'object',
      properties: { approved: { type: 'string' } },
    }
    expect(patchApprovedParameter(parameters)).toBeUndefined()
    expect(parameters.properties.approved).toEqual({ type: 'string' })
  })

  test('非对象 schema 或冻结对象时不抛错', () => {
    expect(patchApprovedParameter('nope')).toBeUndefined()
    expect(patchApprovedParameter({ type: 'string' })).toBeUndefined()
    const frozen = Object.freeze({
      type: 'object',
      properties: Object.freeze({ command: { type: 'string' } }),
    })
    expect(patchApprovedParameter(frozen)).toBeUndefined()
  })
})

test('真实根注册表在 ToolStep 捕获前同步声明, 根卸载和插件释放时撤回', async () => {
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {} } as never)
  try {
    await ctx.plugin(ToolsService)
    const bash = defineTool({
      name: 'bash', description: '测试工具', parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: () => [] },
      async execute(args) { return args.command },
    })
    ctx.tools.register(bash)
    const plugin = ctx.plugin({ apply(scope: Context) { installApprovedSchema(scope as never, ['bash']) } })
    await plugin
    const remove = ctx.tools.setRoot(new NativeToolRegistry())
    const step = ToolStep.capture(ctx.tools, {} as never)
    expect(step.declarations[0]?.parameters).toHaveProperty('properties.approved.type', 'boolean')
    expect(await bash.execute({ command: 'test', approved: true }, {} as never)).toBe('test')
    remove()
    expect(bash.parameters).not.toHaveProperty('properties.approved')
    ctx.tools.setRoot(new NativeToolRegistry())
    expect(bash.parameters).toHaveProperty('properties.approved')
    await plugin.dispose()
    expect(bash.parameters).not.toHaveProperty('properties.approved')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('DSH 原生派发使用真实执行身份, 完成后释放记录, 最终守卫独立于前置策略', async () => {
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {}, section() {} } as never)
  try {
    await ctx.plugin(ToolsService)
    ctx.tools.setRoot(new NativeToolRegistry())
    const agent = { session: { id: 'test' } } as never
    const states = new NightStates()
    const request = (callId: string) => ctx.waterfall('approval/request', {
      toolName: 'bash', callId, agent, reason: 'escalate sandbox to danger-full-access: test',
    }, async () => 'unavailable')
    let invoked = 0
    ctx.tools.register(defineTool({
      name: 'bash', description: '模拟工具, 不执行命令',
      parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_, exec) {
        invoked++
        return exec.callId === 'silent' ? 'silent' : await request(exec.callId)
      },
    }))
    apply(ctx as never, { prefixes: ['gh api'], persistentPrefixes: { get: () => [] } } as never)
    installInteractiveToolGuard(ctx as never, { states, blocked: ['bash'], exempt: [] })
    const run = async (id: string) => (await ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool_call', id, name: 'bash', arguments: JSON.stringify({ command: 'gh api user' }) }] as never,
    })).results[0]!.result
    expect(await run('match')).toMatchObject({ isError: false, value: 'allowed-once' })
    expect(await run('silent')).toMatchObject({ isError: false, value: 'silent' })
    expect(await request('silent')).toBe('unavailable')
    ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
    states.turnOn('test')
    expect((await run('blocked')).isError).toBe(true)
    expect(invoked).toBe(2)
  } finally {
    await ctx.fiber.dispose()
  }
})
