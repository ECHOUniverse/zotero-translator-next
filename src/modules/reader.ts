/**
 * 阅读器输入源：
 * - renderTextSelectionPopup 划选弹层注入"翻译"按钮（官方 API）
 * - 划选即译（默认关，防抖）
 * - 快捷键翻译/总结（窗口捕获阶段 keydown；阅读器为同窗口 tab 时
 *   捕获阶段可穿过 iframe 边界；Zotero 10 独立阅读器窗口直接注册该窗口）
 *
 * 多窗口语义（见 window-context.ts / reader-context.ts）：
 * - 一切动态解析：弹层事件自带 reader/doc；快捷键按注册窗口解析；
 *   不再读取第一个主窗口、不再缓存可能被移窗口的 document。
 * - 划选文本、防抖定时器、渠道入口、任务镜像按阅读器标签上下文隔离；
 *   翻译请求携带 readerContextId，任务只定向回发起标签的侧栏。
 * - 跨区域选区仍按 itemID 共享（SelectionManager），阅读器销毁不触碰它。
 */

import { prefs } from "../prefs";
import { getString } from "../utils/locale";
import type { TranslateManager, TranslateTaskInfo } from "./tasks";
import type { SummaryManager } from "./summary";
import type { SelectionManager, SelectionAddResult } from "./selection";
import { resolveActiveChannelId } from "./active-channel";
import { ReaderContextStore, type ReaderContext } from "./reader-context";
import {
  clearReaderWindowMappings,
  findCurrentReaderWindow,
  forgetReaderWindowMapping,
  forgetReaderWindowMappingForWindow,
  getReaderByTabID,
  getReaderForWindow,
  getMappedReaderForWindow,
  getWindowForReader,
  getTabPresenceByPublicInfo,
  hasTabBar,
  logicalItemID,
  noteReaderForWindow,
  resolveReaderHostWindow,
  topWindowFrom,
  type ReaderLike,
} from "./window-context";

export interface ReaderOptions {
  /**
   * 总结回调（由 addon.ts 装配注入 sections 的窗格渲染函数，
   * 避免 ReaderModule 反向依赖 UI 区块上下文）。
   * 第三个参数为发起总结的阅读器上下文标识，区块据此定位到具体标签的侧栏。
   */
  onSummarize?: (
    task: TranslateTaskInfo,
    kind: "reader" | "item",
    readerContextId?: string,
  ) => void;
  /** 跨区域选区管理器（弹层「加入选区」按钮写入） */
  selection?: SelectionManager;
  /** 阅读器上下文存储（缺省自建；addon.ts 装配时注入并共享给区块接入） */
  readerContexts?: ReaderContextStore;
  /**
   * Zotero 10 独立阅读器窗口面板挂载回调（由 addon.ts 注入 sections 的
   * mountStandaloneReaderSection，避免本模块反向 import UI）。
   * 返回 disposer 供窗口卸载/替换时清理；不返回则只注册快捷键。
   */
  onStandaloneReaderWindow?: (
    win: Window,
    reader: ReaderLike,
  ) => (() => void) | null | void;
}

/** translateSelection / summarizeLastSelection 的显式目标（窗口优先，其次 reader），
 * 缺省则从全局窗口动态解析（单窗口旧接口兼容）。 */
export interface ReaderTarget {
  win?: Window;
  reader?: ReaderLike;
  readerContextId?: string;
}

type ShortcutHandler = (event: KeyboardEvent) => void;
type SelectionPopupEvent =
  _ZoteroTypes.Reader.EventParams<"renderTextSelectionPopup">;
type ToolbarEvent = _ZoteroTypes.Reader.EventParams<"renderToolbar">;
type TabNotify = (
  event: string,
  type: string,
  ids: string[] | number[],
  extraData?: unknown,
) => void;

export class ReaderModule {
  private translate: TranslateManager;
  private summary: SummaryManager;
  private onSummarize?: ReaderOptions["onSummarize"];
  private onStandaloneReaderWindow?: ReaderOptions["onStandaloneReaderWindow"];
  private selection?: SelectionManager;
  /** 阅读器上下文存储（划选/渠道/任务镜像按上下文隔离） */
  public readonly contexts: ReaderContextStore;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private shortcutHandlers = new Map<Window, ShortcutHandler>();
  /** 每窗口 unload 时的清理监听（与 shortcutHandlers 同键，顶层窗口） */
  private windowUnloadHandlers = new Map<Window, () => void>();
  /** 独立阅读器窗口面板销毁器（按顶层窗口登记；重复事件安全替换/复用） */
  private standaloneDisposers = new Map<Window, () => void>();
  /** 各独立窗口当前面板绑定的阅读器（对象变化时才替换面板） */
  private standaloneReaders = new Map<Window, ReaderLike>();
  /** 反馈定时器按上下文归属：contextId -> 定时器集合 */
  private feedbackTimers = new Map<
    string,
    Set<ReturnType<typeof setTimeout>>
  >();
  private unsubscribeTasks: (() => void) | null = null;
  private tabObserverId: string | null = null;
  /** 待确认的标签关闭清理：tabID -> 延迟定时器（收到同 tabID 的 add 即取消，见 handleTabClosed） */
  private pendingTabCloseTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readerEventsRegistered = false;
  private destroyed = false;
  /** 保存处理器引用，destroy 时按同一引用注销（API 要求同引用） */
  private selectionPopupHandler: (event: SelectionPopupEvent) => void = (
    event,
  ) => this.onSelectionPopup(event);
  private toolbarHandler: (event: ToolbarEvent) => void = (event) => {
    if (this.destroyed) return;
    const top = this.noteReaderFromEvent(event.reader, event.doc);
    // Zotero 10 独立阅读器窗口没有标签栏：renderToolbar 事件认出顶层窗口后
    // 补注册快捷键（能力检测，不区分版本号），主窗口由 hooks 单独注册。
    if (top && !hasTabBar(top)) {
      this.registerShortcuts(top);
      this.mountStandaloneReader(top, event.reader as ReaderLike);
    }
  };
  /**
   * Zotero.Notifier tab 观察者（能力缺失时注册失败安全降级）。
   * 同时处理 add 与 close：Zotero 11 后台 unload 先 close 再以同 id add
   * 重加为 `*-unloaded`，故 close 只安排延迟清理、同 id 的 add 到达时取消；
   * 真关闭则无后续 add，延迟到期才真正清理。其余事件忽略。
   */
  private tabObserverRef = {
    notify: (event: string, type: string, ids: string[] | number[]): void => {
      if (this.destroyed || type !== "tab") return;
      if (event !== "close" && event !== "add") return;
      for (const id of ids ?? []) {
        if (event === "close") {
          this.handleTabClosed(String(id));
        } else {
          this.handleTabAdded(String(id));
        }
      }
    },
  };

  constructor(
    translate: TranslateManager,
    summary: SummaryManager,
    options: ReaderOptions = {},
  ) {
    this.translate = translate;
    this.summary = summary;
    this.onSummarize = options.onSummarize;
    this.onStandaloneReaderWindow = options.onStandaloneReaderWindow;
    this.selection = options.selection;
    this.contexts = options.readerContexts ?? new ReaderContextStore();
    // 任务镜像进上下文（供按标签查最近/最近成功任务）；destroy 时解绑
    this.unsubscribeTasks = translate.subscribe((task) => {
      this.contexts.noteTask(task);
    });
  }

  /** 挂载/复用独立阅读器窗口面板：同窗口同 reader 复用，reader 变化先 dispose 再挂新 */
  private mountStandaloneReader(top: Window, reader: ReaderLike): void {
    if (this.destroyed || !this.onStandaloneReaderWindow || !reader) return;
    if (this.standaloneReaders.get(top) === reader) {
      return;
    }
    if (this.standaloneDisposers.has(top)) {
      this.disposeStandaloneReader(top);
    }
    let disposer: (() => void) | null | void;
    try {
      disposer = this.onStandaloneReaderWindow(top, reader);
    } catch (e) {
      ztoolkit.log(
        `[reader] standalone panel mount error: ${(e as Error).message}`,
      );
      return;
    }
    // 只有拿到函数 disposer 才算挂载成功并登记；返回 null/void/失败不登记，便于后续 renderToolbar 重试
    if (typeof disposer !== "function") return;
    this.standaloneReaders.set(top, reader);
    this.standaloneDisposers.set(top, disposer);
  }

  /** 卸载某独立阅读器窗口面板（幂等；不触碰按 itemID 共享的选区） */
  private disposeStandaloneReader(top: Window): void {
    const disposer = this.standaloneDisposers.get(top);
    this.standaloneDisposers.delete(top);
    this.standaloneReaders.delete(top);
    if (disposer) {
      try {
        disposer();
      } catch {
        // 面板清理失败不阻断窗口/插件卸载
      }
    }
  }

  /**
   * 旧单窗口兼容字段：最近划选文本读写转发到"当前解析上下文"
   * （全局窗口的阅读器上下文；没有时为最近写入划选的上下文）。
   * 新代码不要读写此字段，应按上下文显式取数（contexts.getById）。
   */
  get lastSelectionText(): string {
    return this.resolveContext()?.lastSelectionText ?? "";
  }
  set lastSelectionText(text: string) {
    const context = this.resolveContext(true);
    if (context) this.contexts.setLastSelection(context.id, text);
  }
  get lastSelectionTime(): number {
    return this.resolveContext()?.lastSelectionTime ?? 0;
  }
  set lastSelectionTime(time: number) {
    const context = this.resolveContext();
    if (context) context.lastSelectionTime = time;
  }

  /**
   * 注册划选弹层按钮 + renderToolbar 窗口映射回填
   * （startup 调用；destroy 调用注销，插件卸载亦自动注销）。
   */
  registerSelectionPopup(): void {
    if (this.destroyed) return;
    if (this.readerEventsRegistered) return;
    const pluginID = "zotero-translator-next@echouniverse.io";
    // 回填窗口到阅读器映射：独立阅读器窗口无标签栏，只能靠事件认窗口。
    Zotero.Reader.registerEventListener(
      "renderToolbar",
      this.toolbarHandler,
      pluginID,
    );
    Zotero.Reader.registerEventListener(
      "renderTextSelectionPopup",
      this.selectionPopupHandler,
      pluginID,
    );
    this.readerEventsRegistered = true;
    // 标签 add/close 观察（Zotero.Notifier "tab"）；能力缺失时安全降级，不阻断其余注册
    try {
      const notifier = (
        Zotero as unknown as {
          Notifier?: {
            registerObserver?: (
              ref: { notify: TabNotify },
              types?: string[],
              id?: string,
            ) => string;
          };
        }
      ).Notifier;
      if (typeof notifier?.registerObserver === "function") {
        this.tabObserverId = notifier.registerObserver(
          this.tabObserverRef,
          ["tab"],
          pluginID,
        );
      }
    } catch {
      this.tabObserverId = null;
    }
  }

  private onSelectionPopup(event: SelectionPopupEvent): void {
    if (this.destroyed) return;
    const { reader, doc, params, append } = event;
    const text = params.annotation?.text ?? "";
    if (!text) return;
    const context = this.contextForReader(reader, doc);
    this.contexts.setLastSelection(context.id, text);
    const itemID = logicalItemID(reader.itemID);

    // 按钮容器（append 必须同步调用）
    const container = doc.createElement("div");
    container.className = "ztr-selection-popup";
    container.style.display = "flex";
    container.style.gap = "4px";
    container.style.margin = "2px 0";
    append(container);

    const btn = selectionPopupButton(doc, getString("ztr-translate-selection"));
    btn.addEventListener("click", () => {
      void this.translate
        .translate({
          sourceText: text,
          itemID,
          readerContextId: context.id,
          channelId: resolveActiveChannelId(context.id),
        })
        .catch((e) => {
          ztoolkit.log(`[reader] translate error: ${e.message}`);
        });
    });
    container.append(btn);

    // 「加入选区」（跨区域拼段翻译入口）：
    // 点击取消本上下文的划选即译；加入后弹层保持，可继续划下一段。
    if (this.selection && itemID != null) {
      const addBtn = selectionPopupButton(
        doc,
        getString("ztr-add-to-selection"),
      );
      addBtn.addEventListener("click", () => {
        this.clearDebounce(context.id);
        const annotation = params.annotation as unknown as {
          position?: { pageIndex?: number };
          sortIndex?: number;
          pageLabel?: string;
        };
        const pageIndex = annotation?.position?.pageIndex ?? 0;
        const sortIndex = Number(annotation?.sortIndex);
        const result = this.selection!.add(itemID, {
          pageIndex,
          sortIndex: Number.isFinite(sortIndex) ? sortIndex : undefined,
          pageLabel: annotation?.pageLabel ?? `p. ${pageIndex + 1}`,
          text,
        });
        addBtn.textContent = selectionFeedback(result);
        const timer = setTimeout(() => {
          const timers = this.feedbackTimers.get(context.id);
          if (timers) {
            timers.delete(timer);
            if (timers.size === 0) this.feedbackTimers.delete(context.id);
          }
          addBtn.textContent = getString("ztr-add-to-selection");
        }, 800);
        this.addFeedbackTimer(context.id, timer);
      });
      container.append(addBtn);
    }

    // 划选即译（默认关，按上下文防抖）
    if (prefs.autoOnSelect) {
      this.clearDebounce(context.id);
      const timer = setTimeout(() => {
        this.debounceTimers.delete(context.id);
        if (this.destroyed) return;
        void this.translate
          .translate({
            sourceText: text,
            itemID,
            readerContextId: context.id,
            channelId: resolveActiveChannelId(context.id),
          })
          .catch((e) => ztoolkit.log(e.message));
      }, prefs.autoDebounceMs || 800);
      this.debounceTimers.set(context.id, timer);
    }
  }

  /**
   * 快捷键注册到指定窗口（捕获阶段；阅读器 tab 的 iframe 事件可达）。
   * 每个窗口只注册一个监听，重复调用同窗口为 no-op
   * （Zotero 10 独立阅读器窗口与主窗口各一份，互不重复）。
   * 传入窗口统一归一化为顶层运行窗口；并挂 unload 清理（注销监听+映射）。
   */
  registerShortcuts(win: Window): void {
    const top = topWindowFrom(win);
    if (this.destroyed || !top || this.shortcutHandlers.has(top)) return;
    const handler: ShortcutHandler = (event) => {
      if (this.destroyed) return;
      const target = event.target as HTMLElement | null;
      if (target && isEditableTarget(target)) return;
      if (matchShortcut(event, prefs.shortcutTranslate)) {
        event.preventDefault();
        void this.translateSelection({ win: top });
      } else if (matchShortcut(event, prefs.shortcutSummary)) {
        event.preventDefault();
        void this.summarizeLastSelection({ win: top });
      }
    };
    top.addEventListener("keydown", handler, true);
    this.shortcutHandlers.set(top, handler);
    if (!this.windowUnloadHandlers.has(top)) {
      const onUnload = () => this.unregisterShortcuts(top);
      try {
        top.addEventListener("unload", onUnload);
        this.windowUnloadHandlers.set(top, onUnload);
      } catch {
        // 无 addEventListener 的窗口（如测试桩）跳过 unload 清理
      }
    }
  }

  /**
   * 注销窗口快捷键监听并清理该顶层窗口的阅读器映射（窗口卸载时调用；
   * 不带参数注销全部已注册窗口，不清映射表——那归 destroy）。
   */
  unregisterShortcuts(win?: Window): void {
    if (win) {
      const top = topWindowFrom(win) ?? win;
      const isStandaloneWindow = !hasTabBar(top);
      const mappedReader = getMappedReaderForWindow(top) as
        | ReaderLike
        | undefined;
      const handler = this.shortcutHandlers.get(top);
      if (handler) top.removeEventListener("keydown", handler, true);
      this.shortcutHandlers.delete(top);
      const onUnload = this.windowUnloadHandlers.get(top);
      if (onUnload) {
        try {
          top.removeEventListener("unload", onUnload);
        } catch {
          // 忽略
        }
        this.windowUnloadHandlers.delete(top);
      }
      forgetReaderWindowMappingForWindow(top);
      this.disposeStandaloneReader(top);
      // Zotero 10 独立阅读器窗口 unload = 窗口真正关闭，释放其 reader 上下文；
      // 主窗口 unload 不删任何标签上下文（标签关闭走 Notifier，后台 unload 不是关闭）。
      if (isStandaloneWindow && mappedReader) {
        const context =
          this.contexts.getForReader(mappedReader) ??
          this.contexts.getByTabID(mappedReader.tabID);
        if (context) this.cleanupContext(context.id, mappedReader);
      }
      return;
    }
    for (const [w, handler] of this.shortcutHandlers) {
      w.removeEventListener("keydown", handler, true);
    }
    this.shortcutHandlers.clear();
    for (const top of [...this.standaloneDisposers.keys()]) {
      this.disposeStandaloneReader(top);
    }
    // 面板可能已挂载但未返回 disposer：仅登记了 reader 的窗口同样清登记
    for (const top of [...this.standaloneReaders.keys()]) {
      this.disposeStandaloneReader(top);
    }
    for (const [w, onUnload] of this.windowUnloadHandlers) {
      try {
        w.removeEventListener("unload", onUnload);
      } catch {
        // 忽略
      }
    }
    this.windowUnloadHandlers.clear();
  }

  /** 翻译当前划选文本（快捷键入口；目标窗口/阅读器显式传入优先） */
  async translateSelection(target?: ReaderTarget): Promise<void> {
    const context = this.resolveContext(false, target);
    const text = context?.lastSelectionText ?? "";
    if (!text) {
      ztoolkit.log("No selection");
      return;
    }
    const reader = this.resolveReader(target);
    await this.translate
      .translate({
        sourceText: text,
        itemID: logicalItemID(reader?.itemID ?? context?.readerItemID ?? null),
        readerContextId: context?.id,
        channelId: resolveActiveChannelId(context?.id),
      })
      .catch((e) => ztoolkit.log(e.message));
  }

  /** 总结最近一次翻译结果（快捷键入口，D6；只取该标签上下文的最近成功任务） */
  async summarizeLastSelection(target?: ReaderTarget): Promise<void> {
    const context = this.resolveContext(false, target);
    const task = context
      ? (this.translate.getLastSuccessTaskByContext(context.id) ??
        context.lastSuccessTask)
      : null;
    if (!task) {
      const Prompt = (Zotero as any).Prompt;
      if (Prompt?.confirm) {
        try {
          Prompt.confirm({
            title: getString("ztr-summarize"),
            text: getString("ztr-no-translated"),
            button0: getString("ztr-cancel"),
          });
        } catch (e) {
          ztoolkit.log(
            `[reader] summary prompt error: ${(e as Error).message}`,
          );
        }
      }
      return;
    }
    this.onSummarize?.(task, this.currentPaneKind(), context?.id);
  }

  /** 当前窗格类型：插件只在阅读器内容窗格渲染 */
  private currentPaneKind(): "reader" | "item" {
    return "reader";
  }

  /**
   * 解析阅读器：显式传入优先，否则按窗口解析
   * （主窗口按选中标签、独立阅读器窗口按事件映射），
   * 都没有时按全局窗口解析（单窗口场景）。
   */
  getCurrentReader(win?: Window): _ZoteroTypes.ReaderInstance | undefined {
    const reader = win
      ? getReaderForWindow(win)
      : findCurrentReaderWindow()?.reader;
    return reader as _ZoteroTypes.ReaderInstance | undefined;
  }

  /**
   * 解析本次操作归属的阅读器（显式 target.reader > 窗口解析 >
   * 全部窗口扫描：选中确实是 reader 的主窗口 / 独立窗口）。
   * 无目标时不再固定依赖某个全局窗口。
   */
  private resolveReader(target?: ReaderTarget): ReaderLike | undefined {
    if (target?.reader) return target.reader;
    if (target?.readerContextId) {
      // 显式上下文路径：只认该上下文追踪的 reader 或按其当前 tabID 解析reader，
      // 找不到直接返回 undefined，绝不扫描其他窗口回退（防串标签）。
      const context = this.contexts.getById(target.readerContextId);
      if (!context) return undefined;
      const tracked = this.contexts.getReaderForContext(context.id);
      if (tracked) return tracked;
      return getReaderByTabID(context.tabID);
    }
    if (target?.win) return getReaderForWindow(target.win);
    return findCurrentReaderWindow()?.reader;
  }

  /**
   * 解析上下文：显式 id > 显式 reader > 窗口当前阅读器 > 全部窗口扫描。
   * create=true 时无阅读器也建上下文（旧字段写入兼容需要落点），
   * create=false 时找不到返回 undefined（翻译/总结入口据此走空态）。
   */
  private resolveContext(
    create = false,
    target?: ReaderTarget,
  ): ReaderContext | undefined {
    if (target?.readerContextId) {
      const byId = this.contexts.getById(target.readerContextId);
      if (byId) return byId;
      return create
        ? this.contexts.getOrCreateById(target.readerContextId)
        : undefined;
    }
    const reader = target?.reader ?? this.resolveReader(target);
    if (reader) return this.contexts.getOrCreateForReader(reader);
    // 无任何显式目标的旧接口：扫描不到当前 reader 窗口时回退最近已选上下文；
    // 带显式 win/reader 的调用绝不回退（避免跨窗口串台）。
    if (!target || create) {
      const last = this.contexts.getLastActiveContext();
      if (last) return last;
    }
    return undefined;
  }

  /** 事件入口：回填窗口映射并取/建该阅读器的上下文 */
  private contextForReader(
    reader: ReaderLike,
    doc?: Document | null,
  ): ReaderContext {
    this.noteReaderFromEvent(reader, doc);
    return this.contexts.getOrCreateForReader(reader);
  }

  private noteReaderFromEvent(
    reader: ReaderLike | null | undefined,
    doc?: Document | null,
  ): Window | undefined {
    if (!reader) return undefined;
    const top = resolveReaderHostWindow(reader, doc);
    noteReaderForWindow(top, reader);
    this.contexts.getOrCreateForReader(reader);
    return top;
  }

  private clearDebounce(contextId: string): void {
    const timer = this.debounceTimers.get(contextId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(contextId);
    }
  }

  private addFeedbackTimer(
    contextId: string,
    timer: ReturnType<typeof setTimeout>,
  ): void {
    let timers = this.feedbackTimers.get(contextId);
    if (!timers) {
      timers = new Set();
      this.feedbackTimers.set(contextId, timers);
    }
    timers.add(timer);
  }

  private clearFeedbackTimers(contextId: string): void {
    const timers = this.feedbackTimers.get(contextId);
    if (!timers) return;
    for (const timer of timers) clearTimeout(timer);
    this.feedbackTimers.delete(contextId);
  }

  /**
   * 标签真正关闭时的上下文清理：清该上下文防抖/反馈定时器、
   * 释放 TranslateManager 按上下文索引、删上下文与窗口映射。
   */
  private cleanupContext(contextId: string, reader?: ReaderLike): void {
    const resolvedReader =
      reader ?? this.contexts.getReaderForContext(contextId);
    const win = resolvedReader ? getWindowForReader(resolvedReader) : undefined;
    this.clearDebounce(contextId);
    this.clearFeedbackTimers(contextId);
    try {
      this.translate.releaseContext(contextId);
    } catch {
      // 任务管理器无释放接口时不阻断上下文清理
    }
    this.contexts.deleteContext(contextId);
    if (resolvedReader) forgetReaderWindowMapping(resolvedReader);
    if (win && !hasTabBar(win)) this.disposeStandaloneReader(win);
  }

  /**
   * Notifier 的 tab add 处理：同 tabID 收到 add 说明该标签并未真正关闭
   * （典型为 Zotero 11 后台 unload 的 close 后同 id 重加为 `*-unloaded`），
   * 取消此前为该 tabID 安排的延迟清理、保留其上下文。无 pending 时忽略。
   */
  handleTabAdded(tabID: string): void {
    if (this.destroyed || !tabID) return;
    const timer = this.pendingTabCloseTimers.get(tabID);
    if (timer) {
      clearTimeout(timer);
      this.pendingTabCloseTimers.delete(tabID);
    }
  }

  /**
   * Notifier 的 tab close 处理：旧 tabID 关闭可能是跨窗口移动后的旧 id。
   * 若该 context 追踪的 reader 当前 tabID 已变化，只刷新映射、不启用清理；
   * 否则安排延迟清理（setTimeout 0）。不能同步清理：Zotero 11 后台
   * unload 同步先 close 再以同 id add（且 Notifier 通知是 async 的），
   * 同步清理会误删上下文；收到同 id 的 add 时由 handleTabAdded 取消。
   * 同一 tabID 重复 close 时替换旧定时器（不丢最终关闭清理）：
   * close→add→close 的最终 close 仍会安排并到期执行清理；
   * close→close 则只留最新一个定时器，最终只清理一次。
   * 无对应上下文时忽略。
   *
   * 注意：不可用 `Zotero_Tabs.getState()` 的返回项核查 tabID 是否存在——
   * Zotero 11 的 getState() 返回项只有 type/title/timeUnselected/data?/
   * pinned?/selected?，没有 id 字段。但公开 `Zotero_Tabs.getTabInfo(id)`
   * 返回含 id 的副本（真关闭时为 `{}`），故延迟到期时可再用它复核：
   * 仍存在（如 unload 重加）则保留；明确不存在才清理；API 缺失时
   * 退回纯 add 取消 + 到期清理的降级逻辑（见 getTabPresenceByPublicInfo）。
   */
  handleTabClosed(closedTabID: string): void {
    if (this.destroyed || !closedTabID) return;
    const context =
      this.contexts.getByTabID(closedTabID) ??
      this.contexts.getById(`tab:${closedTabID}`);
    if (!context) return;
    const reader = this.contexts.getReaderForContext(context.id);
    const currentTabID = reader?.tabID ? reader.tabID : null;
    if (reader && currentTabID && currentTabID !== closedTabID) {
      // 跨窗口移动：同实例换新 tabID，旧 tab 随即关闭；刷新映射即可
      this.contexts.getOrCreateForReader(reader);
      return;
    }
    const contextId = context.id;
    const previous = this.pendingTabCloseTimers.get(closedTabID);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      if (this.pendingTabCloseTimers.get(closedTabID) === timer) {
        this.pendingTabCloseTimers.delete(closedTabID);
      }
      // 到期时复查：已销毁、上下文已消失或已被同 id 的 add 取消则不清理
      if (this.destroyed) return;
      const current = this.contexts.getById(contextId);
      if (!current) return;
      const currentReader = this.contexts.getReaderForContext(current.id);
      const migratedTabID = currentReader?.tabID
        ? currentReader.tabID
        : current.tabID;
      if (migratedTabID && migratedTabID !== closedTabID) {
        // 期间 reader 已迁到新 tabID（如跨窗移动）：只刷新映射，不清理
        if (currentReader) this.contexts.getOrCreateForReader(currentReader);
        return;
      }
      // 公开 getTabInfo 复核（应对 add 通知晚于 timer 到期的竞态）：
      // true = 标签仍存在（unload 等），保留上下文，不刷映射；
      // false = 明确已不存在，照常清理；
      // undefined = 无此 API，降级为既有逻辑（add 已被取消才到期，照常清理）
      if (getTabPresenceByPublicInfo(closedTabID) === true) return;
      this.cleanupContext(current.id, currentReader);
    }, 0);
    this.pendingTabCloseTimers.set(closedTabID, timer);
  }

  /**
   * 销毁：注销快捷键监听、清防抖/反馈定时器、解绑任务订阅、注销 Reader 事件监听，
   * 并清掉窗口映射与阅读器上下文（按 itemID 共享的选区不受影响）。
   * 插件关闭（hooks.onShutdown 接入后）与窗口卸载（registerShortcuts 的窗口）都走这里；
   * 后续 hooks 接入时，单窗口卸载请改调 unregisterShortcuts(win) 只摘该窗口。
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    // 先取消全部 pending 标签关闭定时器，避免销毁后定时器触发清理/复活
    for (const timer of this.pendingTabCloseTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTabCloseTimers.clear();

    // 1) 先安全注销 Reader 事件与 Notifier 观察者
    try {
      Zotero.Reader.unregisterEventListener(
        "renderTextSelectionPopup",
        this.selectionPopupHandler,
      );
      Zotero.Reader.unregisterEventListener(
        "renderToolbar",
        this.toolbarHandler,
      );
    } catch {
      // 旧版本无此 API 或已注销：插件卸载时由 ztoolkit.unregisterAll 兜底
    }
    this.readerEventsRegistered = false;
    if (this.tabObserverId) {
      try {
        Zotero.Notifier.unregisterObserver(this.tabObserverId);
      } catch {
        // Notifier 能力缺失或已注销时忽略
      }
      this.tabObserverId = null;
    }

    // 2) 再解绑任务订阅、摘快捷键、清定时器与面板
    this.unsubscribeTasks?.();
    this.unsubscribeTasks = null;

    this.unregisterShortcuts();

    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const timers of this.feedbackTimers.values()) {
      for (const timer of timers) clearTimeout(timer);
    }
    this.feedbackTimers.clear();

    this.contexts.clearAll();
    clearReaderWindowMappings();
    for (const top of [...this.standaloneDisposers.keys()]) {
      this.disposeStandaloneReader(top);
    }
    this.standaloneReaders.clear();
  }
}

function isEditableTarget(target: HTMLElement): boolean {
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (target.closest?.("textbox, [contenteditable='true']")) return true;
  return false;
}

/** 弹层按钮（与「翻译」按钮同款样式） */
function selectionPopupButton(doc: Document, label: string): HTMLButtonElement {
  const b = doc.createElement("button");
  b.textContent = label;
  b.style.cssText =
    "padding:2px 8px;border-radius:4px;cursor:pointer;" +
    "font-size:12px;background:var(--fill-quinary,#eee);" +
    "border:1px solid var(--color-border,#ccc);color:var(--fill-primary,#333)";
  return b;
}

/** 「加入选区」结果反馈文案（added/dup/limit） */
function selectionFeedback(result: SelectionAddResult): string {
  if (result.added) {
    return getString("ztr-added-to-selection", {
      args: { count: result.count },
    });
  }
  return result.reason === "dup"
    ? getString("ztr-already-in-selection")
    : getString("ztr-selection-limit");
}

interface ShortcutPattern {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  key: string;
}

function matchShortcut(
  event: KeyboardEvent,
  pattern: ShortcutPattern,
): boolean {
  if (!pattern || !pattern.key) return false;
  const key = pattern.key.toUpperCase();
  if (event.key.toUpperCase() !== key) return false;
  if (Boolean(event.ctrlKey) !== Boolean(pattern.ctrl)) return false;
  if (Boolean(event.shiftKey) !== Boolean(pattern.shift)) return false;
  if (Boolean(event.altKey) !== Boolean(pattern.alt)) return false;
  if (Boolean(event.metaKey) !== Boolean(pattern.meta)) return false;
  return true;
}
