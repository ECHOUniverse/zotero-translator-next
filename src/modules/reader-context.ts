/**
 * 按"阅读器标签"隔离的上下文存储。
 *
 * 同一个 reader 实例对应同一份上下文。Zotero 11 中标签跨窗口移动时
 * reader 实例不变、tabID 会换成新窗口的新 id（旧 tab 随即关闭），
 * 因此上下文 id 必须是与 tabID 无关的稳定不透明标识，在 tabID 变化时
 * 保持不变（在途 task.readerContextId 继续匹配）；tabID 只作当前映射键，
 * 变化时删除旧映射、建立新映射。后台卸载重建出同 tabID 的新 reader
 * 对象时，则通过当前 tabID 映射取回同一份上下文。
 * 同一文献在两个标签打开 = 两份上下文，互不覆盖划选/渠道/任务镜像；
 * 而跨区域选区依旧按 itemID 在 SelectionManager 中共享，不受此层影响。
 *
 * 身份规则（只用公开字段，不依赖阅读器内部下划线字段）：
 * - 上下文 id 由本存储一次性生成（`ctx:<n>`，经 getOrCreateById 显式传入
 *   的旧式 id 如 `tab:<tabID>` 则原样保留为该上下文的 id），之后永不改变。
 * - reader 对象身份（WeakMap）优先：同一实例跨 tabID 变化仍是同一份。
 * - 当前 tabID 映射（idByTabID）次之：后台重建的新 reader 对象靠它找回。
 * - tabID 为空（Zotero 10 独立阅读器窗口形态可能如此）时只有对象身份；
 *   该对象之后首次获得 tabID 时仍在同一上下文上更新映射、保留状态。
 *
 * 临时状态（最近划选、显式渠道、最近任务、最近成功任务、总结目标）只存内存；
 * 目标语言、快捷键、渠道配置等偏好仍全应用共享，不进本层。
 * 插件关闭时 clearAll() 可清掉全部状态。
 */

import type { TranslateTaskInfo } from "./tasks";
import type { ReaderLike } from "./window-context";

/** 一个阅读器标签的上下文（临时状态，默认空） */
export interface ReaderContext {
  /** 稳定不透明上下文标识（一次性生成，tabID 变化时不变，见文件头身份规则） */
  id: string;
  /** 该 reader 当前的标签 id（公开字段 tabID；跨窗移动时会变化；可能为空） */
  tabID: string | null;
  /** 该阅读器当前打开的附件条目 id（reader.itemID 原值，未做父条目归一化） */
  readerItemID: number | null;
  /** 最近一次划选原文（快捷键翻译的输入） */
  lastSelectionText: string;
  /** 最近划选时间戳（ms） */
  lastSelectionTime: number;
  /** 该标签显式点选的渠道（null = 未点选，走默认回退链） */
  explicitChannelId: string | null;
  /** 该标签最近一次任务（跟随状态变化更新） */
  lastTask: TranslateTaskInfo | null;
  /** 该标签最近一次成功任务（总结快捷键的目标） */
  lastSuccessTask: TranslateTaskInfo | null;
}

/**
 * 显式渠道的外部存储接口（由 active-channel 通过
 * configureExplicitChannelStore 注入；本类天然满足该接口）。
 */
export interface ExplicitChannelStore {
  getExplicitChannelId(readerContextId: string): string | null;
  setExplicitChannelId(readerContextId: string, channelId: string | null): void;
  clearAllExplicitChannels?(): void;
}

export class ReaderContextStore implements ExplicitChannelStore {
  private byId = new Map<string, ReaderContext>();
  private idByTabID = new Map<string, string>();
  private idByReader = new WeakMap<object, string>();
  /** context.id -> 当前追踪的 reader 对象（删除上下文时同步清理） */
  private readerByContextId = new Map<string, ReaderLike>();
  /**
   * 已被后台重建的新 reader 对象取代的旧 reader 对象。
   * 仅删除其对象身份映射还不够：getForReader/getOrCreateForReader 还会
   * 按相同 tabID 回退找回上下文，旧对象后续事件仍可能抢回同一上下文。
   * 登记在此后，该对象不再按对象身份、也不按 tabID 解析到旧上下文；
   * 若它再调用 getOrCreateForReader，只会为自己取得一份新上下文。
   * 用 WeakSet 登记，旧对象被回收时自动消失，不会无限增长。
   */
  private supersededReaders = new WeakSet<object>();
  private seq = 0;
  /** 最近被写入划选的上下文 id（仅供单窗口旧接口兼容回退，见 ReaderModule） */
  private lastActiveId: string | null = null;

  /** 把别名解析到当前稳定上下文 id：`tab:<tabID>` 或稳定 id 均可 */
  resolveContextId(id: string | null | undefined): string | undefined {
    if (!id) return undefined;
    if (this.byId.has(id)) return id;
    if (id.startsWith("tab:")) {
      const mappedId = this.idByTabID.get(id.slice(4));
      if (mappedId && this.byId.has(mappedId)) return mappedId;
    }
    return undefined;
  }

  /** 按当前 tabID 查上下文（不新建） */
  getByTabID(tabID: string | null | undefined): ReaderContext | undefined {
    if (!tabID) return undefined;
    const raw = tabID.startsWith("tab:") ? tabID.slice(4) : tabID;
    const id = this.idByTabID.get(raw);
    return id ? this.byId.get(id) : undefined;
  }

  /** 取某上下文当前追踪的 reader 对象（接受别名；无则 undefined） */
  getReaderForContext(id: string | null | undefined): ReaderLike | undefined {
    const resolved = this.resolveContextId(id);
    return resolved ? this.readerByContextId.get(resolved) : undefined;
  }

  /**
   * 为阅读器取得（不存在则新建）其上下文；顺带刷新 tabID / readerItemID。
   *
   * 解析顺序：reader 对象身份（WeakMap，同一实例跨 tabID 变化不变）
   * > 当前 tabID 映射（后台重建的新对象靠它找回同一份）> 新建稳定 id。
   * tabID 变化（跨窗移动 A→B、无 tabID→首次获得 tabID）时：删除指向本
   * 上下文的旧 tabID 映射、建立新 tabID 映射、更新 context.tabID，
   * 而 context.id 与全部状态原样保留。
   */
  getOrCreateForReader(reader: ReaderLike): ReaderContext {
    const tabID = reader.tabID ? reader.tabID : null;
    // 已被取代的旧对象：不再按对象身份、也不按 tabID 抢回旧上下文
    const superseded = this.supersededReaders.has(reader);
    const objectContext = superseded
      ? undefined
      : this.byId.get(this.idByReader.get(reader) ?? "");
    const tabContext =
      tabID && !superseded
        ? this.byId.get(this.idByTabID.get(tabID) ?? "")
        : undefined;
    const context = objectContext ?? tabContext ?? this.createContext(tabID);

    if (tabID && tabContext && context === tabContext) {
      // 经 tabID 找回已有上下文、但 reader 是后台重建的新对象：
      // 清理旧 reader 对象的对象身份映射并登记为已取代对象，
      // 避免旧对象后续事件（对象身份或同 tabID 回退）抢回该上下文。
      const previousReader = this.readerByContextId.get(context.id);
      if (previousReader && previousReader !== reader) {
        this.supersededReaders.add(previousReader);
        this.idByReader.delete(previousReader);
      }
    }

    if (tabID) {
      // 旧 tabID 映射失效：本上下文名下的映射全部清掉，再按当前 tabID 重建
      for (const [mappedTabID, mappedId] of this.idByTabID) {
        if (mappedId === context.id) this.idByTabID.delete(mappedTabID);
      }
      // 已取代的旧对象为自己新建上下文时，不得覆盖现存该 tabID 的映射
      const tabOwner = this.byId.get(this.idByTabID.get(tabID) ?? "");
      if (!tabOwner || tabOwner === context) {
        this.idByTabID.set(tabID, context.id);
      }
      context.tabID = tabID;
    }
    // tabID 为空时保留已有映射与 context.tabID，后台重建仍可按旧 tabID 找回同一上下文
    if (superseded) this.supersededReaders.delete(reader);
    this.idByReader.set(reader, context.id);
    this.readerByContextId.set(context.id, reader);
    if (typeof reader.itemID === "number") {
      context.readerItemID = reader.itemID;
    }
    return context;
  }

  /** 只查不建：reader 尚无上下文时返回 undefined（对象身份优先于当前 tabID） */
  getForReader(reader: ReaderLike): ReaderContext | undefined {
    // 已被新对象取代的旧对象不再解析到旧上下文（同 tabID 也不回退）
    if (this.supersededReaders.has(reader)) return undefined;
    const byObject = this.idByReader.get(reader);
    if (byObject) {
      const context = this.byId.get(byObject);
      if (context) return context;
    }
    if (reader.tabID) {
      const id = this.idByTabID.get(reader.tabID);
      if (id) return this.byId.get(id);
    }
    return undefined;
  }

  /** 按阅读器标签打开 / 取得上下文（侧栏区块以标签为单位接入时用） */
  getOrCreateByTabID(tabID: string): ReaderContext {
    const id = this.idByTabID.get(tabID);
    const existing = id ? this.byId.get(id) : undefined;
    if (existing) return existing;
    const context = this.createContext(tabID);
    this.idByTabID.set(tabID, context.id);
    return context;
  }

  /**
   * 按上下文标识取（不存在则新建，reader 附件 id 未知为 null）。
   * 旧式 `tab:<tabID>` 标识若已有当前映射，返回映射到的稳定上下文
   * （其 id 可能是不透明新 id）；否则按传入标识原样建上下文并登记映射。
   */
  getOrCreateById(id: string): ReaderContext {
    const existing = this.byId.get(id);
    if (existing) return existing;
    const tabID = id.startsWith("tab:") ? id.slice(4) : null;
    if (tabID) {
      const mappedId = this.idByTabID.get(tabID);
      const mapped = mappedId ? this.byId.get(mappedId) : undefined;
      if (mapped) return mapped;
    }
    const context = this.createContext(tabID, id);
    if (tabID) this.idByTabID.set(tabID, id);
    return context;
  }

  /** 按标识查上下文（不新建）；id 为 null/undefined 时返回 undefined */
  getById(id: string | null | undefined): ReaderContext | undefined {
    const resolved = this.resolveContextId(id);
    return resolved ? this.byId.get(resolved) : undefined;
  }

  /** 最近被写入划选的上下文（旧式无参入口的兼容回退用，新代码不要依赖） */
  getLastActiveContext(): ReaderContext | undefined {
    const resolved = this.resolveContextId(this.lastActiveId);
    return resolved ? this.byId.get(resolved) : undefined;
  }

  /** 当前存活的全部上下文（测试 / 诊断用） */
  list(): ReaderContext[] {
    return [...this.byId.values()];
  }

  /** 记录某上下文的最近划选 */
  setLastSelection(id: string, text: string): ReaderContext {
    const context = this.getOrCreateById(id);
    context.lastSelectionText = text;
    context.lastSelectionTime = Date.now();
    this.lastActiveId = context.id;
    return context;
  }

  /** 任务状态变化时同步镜像：更新最近任务，成功时同时更新最近成功任务 */
  noteTask(task: TranslateTaskInfo): void {
    const id = task.readerContextId;
    if (!id) return;
    // 只在已存在上下文上更新，已删除上下文禁止被在途任务复活
    const resolved = this.resolveContextId(id);
    const context = resolved ? this.byId.get(resolved) : undefined;
    if (!context) return;
    context.lastTask = task;
    if (task.status === "success") {
      context.lastSuccessTask = task;
    }
    if (task.itemID != null && context.readerItemID == null) {
      context.readerItemID = task.itemID;
    }
  }

  /** ExplicitChannelStore：取某上下文显式点选的渠道 */
  getExplicitChannelId(readerContextId: string): string | null {
    return this.getById(readerContextId)?.explicitChannelId ?? null;
  }

  /** ExplicitChannelStore：设置 / 清除某上下文显式点选的渠道 */
  setExplicitChannelId(
    readerContextId: string,
    channelId: string | null,
  ): void {
    this.getOrCreateById(readerContextId).explicitChannelId = channelId;
  }

  /** 清除全部上下文的显式渠道（渠道配置重置场景） */
  clearAllExplicitChannels(): void {
    for (const context of this.byId.values()) {
      context.explicitChannelId = null;
    }
  }

  /** 删除某上下文（阅读器标签已销毁时用；不触碰按 itemID 共享的选区） */
  deleteContext(id: string): boolean {
    const resolved = this.resolveContextId(id);
    if (!resolved) return false;
    const reader = this.readerByContextId.get(resolved);
    if (reader) this.idByReader.delete(reader);
    this.readerByContextId.delete(resolved);
    for (const [mappedTabID, mappedId] of this.idByTabID) {
      if (mappedId === resolved) this.idByTabID.delete(mappedTabID);
    }
    if (this.lastActiveId === resolved) this.lastActiveId = null;
    return this.byId.delete(resolved);
  }

  /** 注销某阅读器对象的上下文（对象身份那条由 WeakMap 自然回收，此处删正表） */
  forgetReader(reader: ReaderLike): boolean {
    const context = this.getForReader(reader);
    if (!context) return false;
    this.idByReader.delete(reader);
    return this.deleteContext(context.id);
  }

  /** 清空全部状态（插件关闭时调用） */
  clearAll(): void {
    this.byId.clear();
    this.idByTabID.clear();
    this.readerByContextId.clear();
    this.idByReader = new WeakMap();
    this.supersededReaders = new WeakSet();
    this.lastActiveId = null;
    this.seq = 0;
  }

  /** 新建上下文：缺省生成稳定不透明 id（`ctx:<n>`）；显式 id 原样保留 */
  private createContext(
    tabID: string | null,
    explicitId?: string,
  ): ReaderContext {
    let id = explicitId ?? "";
    while (!id || this.byId.has(id)) {
      id = `ctx:${++this.seq}`;
    }
    const context: ReaderContext = {
      id,
      tabID,
      readerItemID: null,
      lastSelectionText: "",
      lastSelectionTime: 0,
      explicitChannelId: null,
      lastTask: null,
      lastSuccessTask: null,
    };
    this.byId.set(id, context);
    return context;
  }
}
