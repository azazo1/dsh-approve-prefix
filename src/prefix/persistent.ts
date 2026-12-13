/**
 * 持久放行前缀的读取.
 *
 * 每次判定都重新读取 Loader 的 Volatile 字段, 配置页面保存后立即生效.
 *
 * @module dsh-approve-prefix/prefix/persistent
 */

import type { Volatile } from '@deepseek-ai/cordis'
import type { PersistentPrefixEntry } from './settings.js'

/** 基于当前插件 Config 的持久前缀表 (只读). */
export class PersistentPrefixes {
  constructor(private readonly current: Volatile<PersistentPrefixEntry[]>) {}

  /** 读出当前的持久前缀, 过滤掉结构不对的条目. */
  list(): PersistentPrefixEntry[] {
    return this.current.get().filter(entry => typeof entry?.tool === 'string' && typeof entry.prefix === 'string')
  }

  /**
   * 取某个工具当前允许的前缀.
   * @param tool - 工具名.
   * @returns 该工具的前缀列表.
   */
  forTool(tool: string): string[] {
    return this.list().filter(entry => entry.tool === tool).map(entry => entry.prefix)
  }
}
