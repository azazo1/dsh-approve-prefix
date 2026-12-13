export const APPROVED_PARAMETER_DESCRIPTION = 'Optional self-check. Set true only after verifying that this exact command is one simple command whose argv starts with an allow prefix listed for this tool in the system prompt and satisfies all matching rules. '
    + 'This field does not request approval, enable or disable Night mode, or change session state. '
    + 'If any condition is uncertain, omit this field. If true but the prefix check fails, the call is rejected without a human dialog. '
    + 'When Night mode is off, omitting this field keeps the dialog.';
/** tools 服务和具体根注册表可以在不同时刻就绪或卸载. */
export function lookupTool(tools, name, scope) {
    try {
        return tools.get(name, scope);
    }
    catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE')
            return undefined;
        throw error;
    }
}
/** 不覆盖宿主已有的同名字段, 也不替 PTC 注册表创建隐藏工具. */
export function patchApprovedParameter(parameters) {
    if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters))
        return;
    const root = parameters;
    if (root['type'] !== 'object')
        return;
    const properties = root['properties'];
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties) || 'approved' in properties)
        return;
    const map = properties;
    const field = { type: 'boolean', description: APPROVED_PARAMETER_DESCRIPTION };
    if (!Reflect.set(map, 'approved', field))
        return;
    return () => {
        if (map['approved'] === field)
            Reflect.deleteProperty(map, 'approved');
    };
}
/** 多个 agent 共用一个定义时, 最后一个离开才撤回字段. */
export function installApprovedSchema(ctx, names) {
    const scopes = new Set();
    const owned = new Map();
    let registry;
    const refresh = () => {
        const visible = new Set();
        if (registry !== undefined) {
            for (const scope of [undefined, ...scopes]) {
                for (const name of names) {
                    try {
                        const tool = lookupTool(registry, name, scope);
                        if (tool !== undefined)
                            visible.add(tool.parameters);
                    }
                    catch (error) {
                        // tools/change 监听器抛错会回滚宿主注册. 只跳过这份有冲突的声明.
                        ctx.logger.warn(`dsh-approve-prefix: ${name}: ${String(error)}`);
                    }
                }
            }
        }
        for (const [parameters, undo] of owned) {
            if (visible.has(parameters))
                continue;
            undo();
            owned.delete(parameters);
        }
        for (const parameters of visible) {
            if (owned.has(parameters))
                continue;
            const undo = patchApprovedParameter(parameters);
            if (undo !== undefined)
                owned.set(parameters, undo);
        }
    };
    ctx.on('agent/created', ({ agent }) => { scopes.add(agent); refresh(); });
    ctx.on('agent/disposed', ({ agent }) => { scopes.delete(agent); refresh(); });
    ctx.on('tools/change', refresh);
    ctx.inject(['agents'], agentCtx => {
        for (const agent of agentCtx.agents?.list() ?? [])
            scopes.add(agent);
        refresh();
        agentCtx.effect(() => () => { scopes.clear(); refresh(); });
    });
    ctx.inject(['tools'], toolCtx => {
        registry = toolCtx.tools;
        refresh();
        toolCtx.effect(() => () => { registry = undefined; refresh(); });
    });
}
//# sourceMappingURL=approved-schema.js.map