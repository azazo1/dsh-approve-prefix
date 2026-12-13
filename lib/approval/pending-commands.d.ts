/**
 * DSH 的审批事件没有执行令牌. 只让同一个 agent 上同名工具的唯一在途调用参与判定,
 * 并在 tools/result 按宿主令牌释放, 包括未发起审批和未进入工具执行体的调用.
 *
 * @module dsh-approve-prefix/approval/pending-commands
 */
import type { ApprovalRequestLike, PluginContext } from '../host-types.js';
export interface PendingCall {
    /** 命令原文. */
    readonly command: string;
    /** 参数里的 `approved` 是否严格等于布尔 true. */
    readonly selfApproved: boolean;
}
export declare class PendingCommands {
    #private;
    private readonly capacity;
    constructor(capacity: number);
    install(ctx: PluginContext, tools: readonly string[]): void;
    private record;
    consume(request: ApprovalRequestLike): PendingCall | undefined;
}
