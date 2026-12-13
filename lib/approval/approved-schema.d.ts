/** 在 DSH 捕获 ToolStep 前同步原生注册表的参数声明. */
import type { PluginContext, ToolDefinitionLike, ToolsServiceLike } from '../host-types.js';
export declare const APPROVED_PARAMETER_DESCRIPTION: string;
/** tools 服务和具体根注册表可以在不同时刻就绪或卸载. */
export declare function lookupTool(tools: ToolsServiceLike, name: string, scope?: unknown): ToolDefinitionLike | undefined;
/** 不覆盖宿主已有的同名字段, 也不替 PTC 注册表创建隐藏工具. */
export declare function patchApprovedParameter(parameters: unknown): (() => void) | undefined;
/** 多个 agent 共用一个定义时, 最后一个离开才撤回字段. */
export declare function installApprovedSchema(ctx: PluginContext, names: readonly string[]): void;
