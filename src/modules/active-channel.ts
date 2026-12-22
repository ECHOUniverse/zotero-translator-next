/**
 * 当前翻译渠道解析：显式用户选择 vs 设置顺序中第一个可用渠道。
 * 独立于 UI，供 sections / tasks / settings 共用。
 *
 * 多窗口语义：显式选择按阅读器标签上下文隔离（见 reader-context.ts）。
 * - 带 readerContextId 调用：只读写该上下文的显式渠道，不同标签互不影响；
 *   上下文未点选时回退到默认层，再回退到设置顺序第一个可用渠道。
 * - 不带 readerContextId 调用：读写"默认层"显式渠道（旧单窗口接口兼容；
 *   侧栏区块接入上下文后应优先带 id 调用）。
 * 渠道配置变更的通知仍是全局广播（配置本身全应用共享）。
 */

import { channelRegistry } from "../services";
import type { ChannelMeta } from "../services/base";
import type { ExplicitChannelStore } from "./reader-context";

/** 默认层显式渠道（无上下文时的回退；不是唯一的切换状态） */
let defaultExplicitChannelId: string | null = null;

/** 按上下文存显式渠道的外部存储（addon 装配时注入 reader-context 存储） */
let explicitStore: ExplicitChannelStore | null = null;

/** 未装配上下文存储时的按上下文暂存（装配时合并进注入 store，见下） */
const pendingByContext = new Map<string, string>();

const listeners = new Set<() => void>();

function isChannelUsable(meta: ChannelMeta): boolean {
  return meta.enabled && meta.configured;
}

function firstUsableChannelId(): string {
  const usable = channelRegistry.listAll().find(isChannelUsable);
  return usable?.id ?? "mymemory";
}

/**
 * 注入按上下文存显式渠道的存储（addon.ts 装配时调用一次）。
 * 传 null 恢复纯默认层行为（单元测试环境）。
 * 装配时把此前暂存在 pendingByContext 的按上下文写入合并进注入 store
 * 并清空暂存，避免装配前写入的显式渠道丢失；之后写入直接进 store。
 */
export function configureExplicitChannelStore(
  store: ExplicitChannelStore | null,
): void {
  explicitStore = store;
  if (store && pendingByContext.size > 0) {
    for (const [contextId, channelId] of pendingByContext) {
      store.setExplicitChannelId(contextId, channelId);
    }
    pendingByContext.clear();
  }
}

/**
 * 用户在下拉框中显式点选的渠道。
 * @param readerContextId 阅读器上下文标识；缺省写默认层（旧接口兼容）
 */
export function setExplicitChannelId(
  id: string,
  readerContextId?: string,
): void {
  if (readerContextId && explicitStore) {
    explicitStore.setExplicitChannelId(readerContextId, id);
    return;
  }
  if (readerContextId) {
    // 未装配上下文存储时的兜底：仍按上下文记账，避免写成全局唯一状态。
    // 用模块内 Map 暂存，configureExplicitChannelStore 装配时合并进 store。
    pendingByContext.set(readerContextId, id);
    return;
  }
  defaultExplicitChannelId = id;
}

function explicitForContext(readerContextId?: string): string | null {
  if (!readerContextId) return defaultExplicitChannelId;
  const fromStore = explicitStore?.getExplicitChannelId(readerContextId);
  if (fromStore) return fromStore;
  return pendingByContext.get(readerContextId) ?? null;
}

/**
 * 解析当前应使用的渠道 id。
 * @param readerContextId 阅读器上下文标识（有则优先该标签的显式选择）
 */
export function resolveActiveChannelId(readerContextId?: string): string {
  const explicitId =
    explicitForContext(readerContextId) ?? defaultExplicitChannelId;
  if (explicitId) {
    const meta = channelRegistry.listAll().find((m) => m.id === explicitId);
    if (meta && isChannelUsable(meta)) {
      return explicitId;
    }
  }
  return firstUsableChannelId();
}

/** 设置变更时通知 UI 刷新渠道下拉框（全应用广播） */
export function subscribeChannelPrefsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyChannelPrefsChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (e) {
      (
        globalThis as { ztoolkit?: { log: (msg: string) => void } }
      ).ztoolkit?.log?.(
        `[active-channel] prefs listener error: ${(e as Error).message}`,
      );
    }
  }
}

/** 测试用：重置显式选择（带 id 只清该上下文，不带清默认层及全部上下文） */
export function resetExplicitChannelForTests(readerContextId?: string): void {
  if (readerContextId) {
    explicitStore?.setExplicitChannelId(readerContextId, null);
    pendingByContext.delete(readerContextId);
    return;
  }
  defaultExplicitChannelId = null;
  pendingByContext.clear();
  explicitStore?.clearAllExplicitChannels?.();
}
