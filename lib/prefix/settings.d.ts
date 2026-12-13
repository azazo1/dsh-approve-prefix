/**
 * 插件配置页和 Loader 共用的持久前缀结构. 校验由入口的 Config 完成.
 *
 * @module dsh-approve-prefix/prefix/settings
 */
/** 一条持久前缀. */
export interface PersistentPrefixEntry {
    /** 适用的工具名. */
    readonly tool: string;
    /** 空格分隔的命令词序列. */
    readonly prefix: string;
}
/** 本插件的 settings 结构. */
export interface ApprovePrefixSettings {
    /** 持久保存的放行前缀. */
    readonly persistentPrefixes: PersistentPrefixEntry[];
}
