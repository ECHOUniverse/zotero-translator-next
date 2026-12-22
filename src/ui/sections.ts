/**
 * 阅读器内容窗格区块：注册 + 骨架 + 渲染。
 *
 * 依据（查询文档确认，非源码推断）：
 * - 官方文档：zotero.org/support/dev/zotero_7_for_developers → Custom Item Pane Sections
 * - API 文档：doc-for-zotero-plugin-dev/api/itemPaneManager（模板/toolkit 作者维护）
 *
 * Hook 语义（文档）：
 * - onInit：初始化数据 + 设置 hooks（如 notifier 回调）。不要渲染 UI。
 * - onItemChange：条目变化。更新数据 + 用 props.setEnabled 更新启用状态。不要渲染区块 UI。
 * - onRender：初始渲染（不能 async），创建元素 append 到 props.body。
 * - onAsyncRender：耗时渲染放这里（如异步查询历史）。
 * - refresh（onInit props）：需要时刷新（如 notifier 回调场景）。
 *
 * 本插件的渲染驱动：
 * - 翻译任务状态变化 → onInit 订阅（notifier 式），直接更新结果容器 DOM
 * - 条目变化 → onItemChange 更新数据 + setEnabled（tabType 区分），并刷新历史容器
 * - bodyXHTML 静态骨架（文档：defaults to XUL namespace，元素须显式 html: 前缀）
 */

import { getString, getLocaleID } from "../utils/locale";
import type { TranslateManager, TranslateTaskInfo } from "../modules/tasks";
import {
  getHistoryByItem,
  deleteHistory,
  deleteHistoryByItem,
  hashSource,
} from "../modules/history";
import type { HistoryEntry } from "../modules/history";
import { prefs } from "../prefs";
import { channelRegistry } from "../services";
import type { SummaryManager } from "../modules/summary";
import {
  createCancelToken,
  CancelError,
  type CancelToken,
} from "../utils/cancel";
import { openPluginPreferences } from "../modules/settings";
import {
  resolveActiveChannelId,
  setExplicitChannelId,
  subscribeChannelPrefsChanged,
} from "../modules/active-channel";
import {
  SelectionManager,
  joinRegions,
  type SelectionRegion,
} from "../modules/selection";
import type { ReaderContextStore } from "../modules/reader-context";
import {
  getReaderByTabID,
  getReaderForNode,
  getTabIDForNode,
  listMainWindows,
  logicalItemID,
  topWindowFrom,
  windowFromNode,
  type ReaderLike,
} from "../modules/window-context";
import { headTail } from "../utils/truncate";
import { renderContent, finalizeMarkdownContent } from "../utils/renderContent";
import {
  TARGET_LANGUAGES,
  TARGET_LANGUAGE_CODES,
} from "../constants/languages";
import { config } from "../../package.json";

export const READER_PANE_ID = "translator-reader";

/** 跨区域选区在 reader 区块内的容器 id（不注册独立区块，见 Doc D3 变更） */
const SELECTION_BLOCK_ID = "ztr-reader-selection";

/** 区域原文头/尾各保留的字符数（行内头尾摘要） */
const PREVIEW_HEAD_LEN = 24;
const PREVIEW_TAIL_LEN = 24;

/** 侧栏历史区每篇文章显示条数上限（最近 5 条） */
const HISTORY_LIMIT = 5;

/** XUL 文档中创建 HTML 元素必须显式指定 HTML 命名空间（createElement 默认 XUL） */
const HTML_NS = "http://www.w3.org/1999/xhtml";

function el(doc: Document, tag: string): any {
  return doc.createElementNS(HTML_NS, tag);
}

/** 工具栏当前选中的渠道（翻译入口读取；可带阅读器上下文按标签隔离） */
export function getSelectedChannelId(readerContextId?: string): string {
  return resolveActiveChannelId(readerContextId);
}

let summaryManager: SummaryManager | null = null;
/** 阅读器上下文存储（registerSections 时配齐；与 ReaderModule 共用一份） */
let readerContextStore: ReaderContextStore | null = null;
/** 跨区域选区管理器（registerSections 时配齐；独立阅读器面板复用同一份按 itemID 共享的选区） */
let selectionManagerRef: SelectionManager | null = null;
/**
 * 全局最近成功任务的旧导出兼容：改为直接查 TranslateManager 的
 * 全量最近成功任务，不再维护本模块的全局可变状态。
 */
export function getLastSuccessTask(): TranslateTaskInfo | null {
  return translateManager?.getLastSuccessTaskByContext() ?? null;
}

// ---------------------------------------------------------------------------
// 区块上下文（按 body 元素追踪；多窗口/多 tab 各有实例）
// ---------------------------------------------------------------------------

interface SectionCtx {
  paneID: string;
  kind: "reader" | "item";
  /** 不长期缓存 doc：始终由 body.ownerDocument 动态得出（标签可跨窗口移动） */
  doc: Document;
  body: HTMLDivElement;
  itemID: number | null;
  tabType: "library" | "reader";
  rendered: boolean;
  /** 显式绑定的阅读器（Zotero 10 独立阅读器窗口面板用；常规区块为 null 走标签解析） */
  reader: ReaderLike | null;
  /** 本区块进行中的总结 token（销毁时统一取消，含历史条目内联总结） */
  summaryTokens: Set<CancelToken>;
  /** 本区块所属阅读器标签的上下文标识（任务定向/渠道隔离用，异步发起时捕获） */
  readerContextId: string | null;
  /** contexts Map 的键（destroy 时据此删除） */
  key: string;
  /** onInit 提供的刷新入口（任务/数据变化时调用） */
  refresh: (() => Promise<void>) | null;
  /** 订阅解绑 */
  unsubscribe: (() => void) | null;
  /** 跨区域选区管理器（reader 区块持有） */
  selection: SelectionManager | null;
  /** destroyCtx 后置 true：异步回调（历史刷新等）据此丢弃结果 */
  destroyed: boolean;
  /** 历史刷新单调请求序号：后发请求使在途旧请求过期 */
  historySeq: number;
}

const contexts = new Map<string, SectionCtx>();

/** 节点所属标签 id（window-context 契约接口，内部已做能力检测与异常回退） */
function tabIDForNode(node: Node | null | undefined): string | undefined {
  return getTabIDForNode(node);
}

/**
 * 解析本区块当前归属的阅读器（精确绑定所属标签）：
 * 1) 显式绑定的 reader（独立阅读器面板）优先；
 * 2) body 有 tabID 时只认该标签的 reader，暂不可用返回 undefined，
 *    绝不回退窗口当前选中的另一个标签；
 * 3) 无 tabID 的旧布局才按 body 所在窗口动态解析。
 */
function resolveReaderForCtx(ctx: SectionCtx): ReaderLike | undefined {
  if (ctx.reader) return ctx.reader;
  const tabID = tabIDForNode(ctx.body);
  if (tabID) return getReaderByTabID(tabID);
  return getReaderForNode(ctx.body);
}

/**
 * 刷新并返回本区块的阅读器上下文标识。显式 reader / 有 tabID 的 reader 走
 * store.getOrCreateForReader（标签移动/重建复用同一稳定 id）；有 tabID 但
 * reader 未加载、且本区块属于阅读器标签（tabType=reader）时走
 * getOrCreateByTabID 恢复/创建。library 标签不是阅读器标签：其区块不得
 * 新建上下文。注意 onInit 时 tabType 默认为 library：reader 已加载时走
 * 上面的 reader 分支不受影响；reader 未加载时等 onItemChange 置 reader
 * 后再由本函数走按 tabID 分支。不再用 slice 假设 context id 形状。
 */
function refreshCtxReaderContextId(ctx: SectionCtx): string | null {
  const hasTabID = Boolean(tabIDForNode(ctx.body));
  const reader = resolveReaderForCtx(ctx);
  if (reader && (ctx.reader || reader.tabID || hasTabID)) {
    if (readerContextStore) {
      ctx.readerContextId = readerContextStore.getOrCreateForReader(reader).id;
    }
    return ctx.readerContextId;
  }
  if (
    !ctx.reader &&
    hasTabID &&
    readerContextStore &&
    ctx.tabType === "reader"
  ) {
    ctx.readerContextId = readerContextStore.getOrCreateByTabID(
      tabIDForNode(ctx.body)!,
    ).id;
    return ctx.readerContextId;
  }
  // 无 tabID 的旧布局：reader 已存在且本区块是阅读器标签时才创建上下文，
  // library 区块不因窗口当前阅读器被解析到而误建（onInit 默认 tabType
  // 为 library，reader 标签随后由 onItemChange 置为 reader 再创建）。
  if (reader && readerContextStore && ctx.tabType === "reader") {
    ctx.readerContextId = readerContextStore.getOrCreateForReader(reader).id;
  }
  return ctx.readerContextId;
}

/**
 * 任务是否定向到本区块：带 readerContextId 的任务只认本区块当前 context id
 * （解析不出返回 false，禁止用 itemID 回退导致同文献双标签互串）；
 * 只有无上下文旧任务才按 itemID 匹配。
 */
function taskBelongsToCtx(ctx: SectionCtx, task: TranslateTaskInfo): boolean {
  if (task.readerContextId) {
    const mine = refreshCtxReaderContextId(ctx);
    return Boolean(mine) && task.readerContextId === mine;
  }
  return task.itemID != null && task.itemID === ctx.itemID;
}

/**
 * 单个任务更新分发到某个区块（订阅回调与单测共用）：
 * - 结果卡片：严格按 taskBelongsToCtx 定向，只渲染到发起标签；
 * - 历史列表：历史按文献共享，任务成功且 itemID 与本区块相同（即使
 *   readerContextId 属于同文献另一标签）时也要刷新本区块历史；
 *   无上下文旧任务走 taskBelongsToCtx 的 itemID 匹配，行为不变。
 * deps 仅供单测注入计数桩，生产路径走默认真实渲染/刷新。
 */
export function dispatchTaskToCtx(
  ctx: SectionCtx,
  task: TranslateTaskInfo,
  deps: {
    renderCard?: (ctx: SectionCtx, task: TranslateTaskInfo) => void;
    refreshHistory?: (ctx: SectionCtx) => void;
    hasRoot?: (ctx: SectionCtx) => boolean;
  } = {},
): void {
  if (!ctx.rendered || ctx.destroyed) return;
  const belongs = taskBelongsToCtx(ctx, task);
  if (belongs) {
    const hasRoot = deps.hasRoot
      ? deps.hasRoot(ctx)
      : Boolean(sectionRoot(ctx));
    if (!hasRoot) return;
    (deps.renderCard ?? renderResultCard)(ctx, task);
  }
  if (task.status !== "success") return;
  const sameItem =
    task.itemID != null && ctx.itemID != null && task.itemID === ctx.itemID;
  if (belongs || sameItem) {
    (deps.refreshHistory ?? refreshHistoryFor)(ctx);
  }
}

/** 单调递增计数器：销毁后重建不与存活区块键碰撞（旧实现用 contexts.size 会重号） */
let ctxSeq = 0;

function ctxKey(body: HTMLElement): string {
  return body.dataset.ztrKey ?? (body.dataset.ztrKey = `c${++ctxSeq}`);
}

/** 按 body 取区块上下文（导出供单测驱动真实 onInit/onDestroy 流程） */
export function getCtx(body: HTMLElement): SectionCtx | undefined {
  return contexts.get(ctxKey(body));
}

// ---------------------------------------------------------------------------
// 区块注册（官方文档 registerSection）
// ---------------------------------------------------------------------------

export function registerSections(
  translate: TranslateManager,
  summary: SummaryManager,
  selection: SelectionManager,
  readerContexts?: ReaderContextStore,
): { readerPaneID: string } {
  summaryManager = summary;
  translateManager = translate;
  selectionManagerRef = selection;
  if (readerContexts) readerContextStore = readerContexts;
  const pluginID = "zotero-translator-next@echouniverse.io";

  // 阅读器侧栏区块（仅 tabType='reader' 显示）
  Zotero.ItemPaneManager.registerSection({
    paneID: READER_PANE_ID,
    pluginID,
    header: {
      l10nID: getLocaleID("ztr-section-reader-header"),
      icon: "chrome://zotero-translator-next/content/icons/section-16.svg",
    },
    sidenav: {
      l10nID: getLocaleID("ztr-section-reader-header"),
      icon: "chrome://zotero-translator-next/content/icons/section-20.svg",
    },
    bodyXHTML: readerBodyXHTML(),
    onInit: ({ body, refresh }) => {
      initCtx(translate, {
        paneID: READER_PANE_ID,
        kind: "reader",
        body: body as HTMLDivElement,
        refresh,
      });
      // 跨区域选区：订阅选区变化 → 激活/隐藏 + 重绘（内嵌容器，无独立区块）
      const ctx = getCtx(body as HTMLDivElement);
      if (!ctx) return;
      ctx.selection = selection;
      const selUnsub = selection.subscribe(() => {
        updateSelectionBlock(ctx);
      });
      const prevUnsub = ctx.unsubscribe;
      ctx.unsubscribe = () => {
        prevUnsub?.();
        selUnsub();
      };
    },
    onItemChange: ({ body, item, tabType, setEnabled }) => {
      // 文档：更新数据 + setEnabled（不渲染区块）
      setEnabled(tabType === "reader");
      const ctx = getCtx(body as HTMLDivElement);
      if (ctx) {
        ctx.tabType = tabType === "reader" ? "reader" : "library";
        ctx.itemID = item?.id ?? null;
        refreshCtxReaderContextId(ctx);
        syncChannelSelectForCtx(ctx);
        // 选区块激活条件依赖 tabType + itemID，随条目变化更新
        updateSelectionBlock(ctx);
        void refreshHistoryFor(ctx);
      }
    },
    onRender: ({ body, item }) => {
      // 文档：初始渲染（不能 async）
      const ctx = getCtx(body as HTMLDivElement);
      if (!ctx) return;
      ctx.rendered = true;
      ctx.itemID = item?.id ?? null;
      refreshCtxReaderContextId(ctx);
      renderSection(translate, ctx);
      updateSelectionBlock(ctx);
    },
    onAsyncRender: async ({ body, item }) => {
      // 文档：耗时渲染（异步查询历史）
      const ctx = getCtx(body as HTMLDivElement);
      if (!ctx) return;
      ctx.itemID = item?.id ?? null;
      refreshCtxReaderContextId(ctx);
      await refreshHistoryFor(ctx);
    },
    onDestroy: ({ body }) => {
      const ctx = getCtx(body as HTMLDivElement);
      if (ctx) destroyCtx(ctx);
    },
  });

  return { readerPaneID: READER_PANE_ID };
}

/** 区块销毁：解绑任务/选区订阅、移出上下文表与工具栏登记表；不触碰按 itemID 共享的选区 */
function destroyCtx(ctx: SectionCtx): void {
  // 先置销毁标记并失效在途历史刷新：之后任何 await 返回都不得再写 DOM
  ctx.destroyed = true;
  ctx.historySeq++;
  // 取消本区块全部进行中的总结（含历史条目内联总结容器）
  for (const token of ctx.summaryTokens) {
    try {
      token.cancel();
    } catch {
      // 忽略
    }
  }
  ctx.summaryTokens.clear();
  try {
    const boxes = ctx.body.querySelectorAll<HTMLElement>(
      ".ztr-summary, .ztr-inline-summary",
    );
    for (const box of boxes) {
      runningTokens.get(box)?.cancel();
      runningTokens.delete(box);
    }
    const mainBox = summaryBox(ctx);
    if (mainBox) {
      runningTokens.get(mainBox)?.cancel();
      runningTokens.delete(mainBox);
    }
  } catch {
    // body 已脱离文档时忽略
  }
  try {
    ctx.unsubscribe?.();
  } catch {
    // 忽略解绑异常，继续清理登记
  }
  ctx.unsubscribe = null;
  contexts.delete(ctx.key);
  for (const select of [...channelSelects]) {
    if (ctx.body.contains(select)) channelSelects.delete(select);
  }
  for (const select of [...langSelects]) {
    if (ctx.body.contains(select)) langSelects.delete(select);
  }
}

/**
 * 插件关闭时注销区块运行时：偏好观察者 + 渠道配置订阅 + 全部区块订阅。
 * 供 hooks.onShutdown 调用（幂等，可重复调用）。
 */
export function unregisterSectionsRuntime(): void {
  unregisterTargetLangObserver();
  try {
    channelPrefsUnsubscribe?.();
  } catch {
    // 忽略
  }
  channelPrefsUnsubscribe = null;
  channelPrefsSubscribed = false;
  for (const ctx of [...contexts.values()]) destroyCtx(ctx);
}

const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
const STANDALONE_PANEL_ID = "ztr-standalone-reader-panel";
const STANDALONE_CSS_HREF =
  "chrome://zotero-translator-next/content/zoteroPane.css";

/** 独立面板的 HTML 骨架（与 readerBodyXHTML 等价的 DOM 版：外层 wrapper + section 根） */
function buildStandaloneBody(doc: Document): HTMLDivElement {
  const wrapper = el(doc, "div");
  wrapper.className = "ztr-standalone-body";
  wrapper.dataset.ztrStandalone = "1";
  const root = el(doc, "div");
  root.className = "ztr-section";
  root.id = "ztr-reader-section";
  const parts: [string, string][] = [
    ["div", "ztr-toolbar"],
    ["div", "ztr-selection"],
    ["div", "ztr-section-title-row"],
    ["div", "ztr-result"],
    ["div", "ztr-summary"],
    ["div", "ztr-section-title-row"],
    ["div", "ztr-history"],
  ];
  const ids = [
    "ztr-reader-toolbar",
    "ztr-reader-selection",
    "ztr-reader-current-title",
    "ztr-reader-result",
    "ztr-reader-summary",
    "ztr-reader-history-title",
    "ztr-reader-history",
  ];
  parts.forEach(([tag, className], index) => {
    const node = el(doc, tag);
    node.className = className;
    node.id = ids[index];
    if (ids[index] === "ztr-reader-selection") node.hidden = true;
    root.append(node);
  });
  wrapper.append(root);
  return wrapper;
}

function ensureStandaloneStylesheet(doc: Document): void {
  try {
    const existing = doc.querySelector(`link[href="${STANDALONE_CSS_HREF}"]`);
    if (existing) return;
    const link = doc.createElementNS(HTML_NS, "link");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", STANDALONE_CSS_HREF);
    const container =
      doc.head ?? doc.querySelector("linkset") ?? doc.documentElement;
    container?.append(link);
  } catch {
    // 样式注入失败不阻断面板功能
  }
}

/**
 * Zotero 10 无标签栏独立阅读器窗口面板：
 * 在 `#zotero-reader` 所在同一横向 hbox 内、紧跟其后追加 XUL vbox（即阅读器右侧侧栏，而非根纵向布局中的下方），内放与 reader 区块相同的
 * HTML 骨架并复用区块渲染/订阅/历史/选区/总结逻辑。
 * 重复挂载同窗口先清理旧面板；返回的 disposer 与窗口 unload 均幂等清理
 * 面板与订阅并取消进行中总结，不触碰按 itemID 共享的选区。
 */
export function mountStandaloneReaderSection(
  win: Window,
  reader: ReaderLike,
): (() => void) | null {
  const doc = (win as Window).document as Document | undefined;
  if (!doc || !reader) return null;

  // 同窗口重复挂载：先清理旧面板（幂等替换）
  const oldPanel = doc.getElementById(STANDALONE_PANEL_ID);
  if (oldPanel) {
    for (const oldCtx of [...contexts.values()]) {
      if (oldCtx.body.parentElement === (oldPanel as unknown as Element)) {
        destroyCtx(oldCtx);
      }
    }
    oldPanel.remove();
  }

  const readerEl = doc.getElementById("zotero-reader");
  const hbox = readerEl?.parentNode;
  if (!readerEl || !hbox) return null;

  const createXUL = (doc as Document & { createXULElement?: Function })
    .createXULElement;
  const panel = (
    createXUL
      ? (createXUL.call(doc, "vbox") as Element)
      : doc.createElementNS(XUL_NS, "vbox")
  ) as Element;
  panel.setAttribute("id", STANDALONE_PANEL_ID);
  panel.setAttribute("flex", "0");
  panel.setAttribute("class", "ztr-standalone-reader-panel");

  const body = buildStandaloneBody(doc);
  panel.append(body as unknown as Node);
  // 与 #zotero-reader 同在横向 hbox 内并排：hbox 子级为 [zotero-reader, panel]
  hbox.insertBefore(panel, readerEl.nextSibling);
  ensureStandaloneStylesheet(doc);

  if (!translateManager) {
    panel.remove();
    return null;
  }

  const ctxHolder: { current?: SectionCtx } = {};
  try {
    initCtx(translateManager, {
      paneID: READER_PANE_ID,
      kind: "reader",
      body,
      refresh: async () => {
        if (ctxHolder.current) await refreshHistoryFor(ctxHolder.current);
      },
    });
  } catch {
    panel.remove();
    return null;
  }
  const ctx = getCtx(body);
  if (!ctx) {
    panel.remove();
    return null;
  }
  ctxHolder.current = ctx;
  try {
    ctx.reader = reader;
    ctx.kind = "reader";
    ctx.tabType = "reader";
    ctx.itemID = logicalItemID(reader.itemID);
    if (selectionManagerRef) {
      ctx.selection = selectionManagerRef;
      const selUnsub = selectionManagerRef.subscribe(() => {
        updateSelectionBlock(ctx);
      });
      const prevUnsub = ctx.unsubscribe;
      ctx.unsubscribe = () => {
        prevUnsub?.();
        selUnsub();
      };
    }
    refreshCtxReaderContextId(ctx);
    ctx.rendered = true;
    renderSection(translateManager, ctx);
    updateSelectionBlock(ctx);
    void refreshHistoryFor(ctx);
  } catch {
    try {
      destroyCtx(ctx);
    } catch {
      // 忽略清理异常
    }
    panel.remove();
    return null;
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      win.removeEventListener?.("unload", dispose);
    } catch {
      // 忽略
    }
    destroyCtx(ctx);
    panel.remove();
  };
  try {
    win.addEventListener("unload", dispose, { once: true });
  } catch {
    // 测试桩窗口无 addEventListener 时仅靠返回的 disposer 清理
  }
  return dispose;
}

/** onInit：保存上下文 + 订阅任务更新（notifier 式 hook，不渲染） */
function initCtx(
  translate: TranslateManager,
  init: {
    paneID: string;
    kind: "reader" | "item";
    body: HTMLDivElement;
    refresh: () => Promise<void>;
  },
): void {
  const key = ctxKey(init.body);
  const ctx: SectionCtx = {
    paneID: init.paneID,
    kind: init.kind,
    // doc 不缓存：getter 实时读 body.ownerDocument，标签跨窗口移动后自动跟随
    doc: init.body.ownerDocument as Document,
    body: init.body,
    itemID: null,
    tabType: "library",
    rendered: false,
    reader: null,
    summaryTokens: new Set<CancelToken>(),
    readerContextId: null,
    key,
    refresh: init.refresh,
    unsubscribe: null,
    selection: null,
    destroyed: false,
    historySeq: 0,
  };
  Object.defineProperty(ctx, "doc", {
    enumerable: true,
    get: () => init.body.ownerDocument as Document,
  });
  contexts.set(key, ctx);
  refreshCtxReaderContextId(ctx);
  // 订阅任务状态变化：更新结果容器 + 成功时刷新历史列表（不触发区块级渲染）
  ctx.unsubscribe = translate.subscribe((task) => {
    dispatchTaskToCtx(ctx, task, {
      refreshHistory: (c) => {
        // 新翻译落库后刷新仅本文献的历史（含另一标签发起的成功任务）
        void refreshHistoryFor(c);
      },
    });
  });
}

// ---------------------------------------------------------------------------
// 骨架（bodyXHTML：XUL 文档默认命名空间，元素须 html: 前缀）
// ---------------------------------------------------------------------------

function readerBodyXHTML(): string {
  return `
<html:link rel="stylesheet" href="chrome://zotero-translator-next/content/zoteroPane.css"/>
<html:div class="ztr-section" id="ztr-reader-section">
  <html:div class="ztr-toolbar" id="ztr-reader-toolbar"></html:div>
  <html:div class="ztr-selection" id="ztr-reader-selection" hidden="true"></html:div>
  <html:div class="ztr-section-title-row" id="ztr-reader-current-title"></html:div>
  <html:div class="ztr-result" id="ztr-reader-result"></html:div>
  <html:div class="ztr-summary" id="ztr-reader-summary"></html:div>
  <html:div class="ztr-section-title-row" id="ztr-reader-history-title"></html:div>
  <html:div class="ztr-history" id="ztr-reader-history"></html:div>
</html:div>`;
}

function sectionRoot(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader" ? "#ztr-reader-section" : "#ztr-item-section",
  );
}

function currentTitleBox(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader"
      ? "#ztr-reader-current-title"
      : "#ztr-item-current-title",
  );
}

function historyTitleBox(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader"
      ? "#ztr-reader-history-title"
      : "#ztr-item-history-title",
  );
}

function resultBox(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader" ? "#ztr-reader-result" : "#ztr-item-result",
  );
}

function summaryBox(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader" ? "#ztr-reader-summary" : "#ztr-item-summary",
  );
}

function historyBox(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(
    ctx.kind === "reader" ? "#ztr-reader-history" : "#ztr-item-history",
  );
}

// ---------------------------------------------------------------------------
// 渲染（onRender 初始渲染；后续数据驱动更新直接操作容器 DOM）
// ---------------------------------------------------------------------------

let translateManager: TranslateManager | null = null;

function renderSection(translate: TranslateManager, ctx: SectionCtx): void {
  translateManager = translate;
  const root = sectionRoot(ctx);
  if (!root) return;
  const doc = ctx.doc;

  // 工具栏（幂等：只建一次）
  buildToolbar(doc, root, ctx);
  // 分区标题（幂等）
  buildSectionTitles(doc, root, ctx);

  // 结果卡片：最近任务（按条目隔离，见 renderResultCard）
  const task = getLatestTask(translate, ctx);
  const box = resultBox(ctx);
  if (box && !box.hasChildNodes()) {
    if (task) {
      renderResultCard(ctx, task);
    } else {
      box.replaceChildren(emptyState(doc, getString("ztr-empty-result")));
    }
  }
}

/**
 * 分区标题（幂等）：
 * - 「当前翻译」：结果卡片/总结区上方
 * - 「翻译历史」：历史列表上方，右侧带「清空本条」「查看全部历史」按钮
 */
function buildSectionTitles(
  doc: Document,
  root: HTMLDivElement,
  ctx: SectionCtx,
): void {
  const curBox = currentTitleBox(ctx);
  if (curBox && !curBox.hasChildNodes()) {
    const label = el(doc, "span");
    label.className = "ztr-section-title-text";
    label.textContent = getString("ztr-section-current");
    curBox.append(label);
  }

  const histBox = historyTitleBox(ctx);
  if (!histBox || histBox.hasChildNodes()) return;
  const label = el(doc, "span");
  label.className = "ztr-section-title-text";
  label.textContent = getString("ztr-section-history");
  histBox.append(label);

  const tools = el(doc, "span");
  tools.className = "ztr-history-tools";
  // 清空本条历史
  const clearBtn = el(doc, "button");
  clearBtn.className = "ztr-icon-btn";
  clearBtn.textContent = "🗑";
  clearBtn.title = getString("ztr-clear-item-history");
  clearBtn.disabled = ctx.itemID == null;
  clearBtn.addEventListener("click", () => {
    if (ctx.itemID == null) return;
    const win = ctx.doc.defaultView as Window | null;
    if (win && !win.confirm(getString("ztr-clear-item-history-confirm")))
      return;
    void deleteHistoryByItem(ctx.itemID).then(() => refreshHistoryFor(ctx));
  });
  tools.append(clearBtn);
  // 查看全部历史（独立窗口）
  const allBtn = el(doc, "button");
  allBtn.className = "ztr-icon-btn";
  allBtn.textContent = "📚";
  allBtn.title = getString("ztr-view-all-history");
  allBtn.addEventListener("click", () => {
    const itemID = ctx.itemID;
    openHistoryWindow(ctx, itemID);
  });
  tools.append(allBtn);
  histBox.append(tools);
}

/** 历史窗口全局单例控制器（由 historyWindow.ts 加载时注册到 plugin data） */
export interface HistoryWindowController {
  /** 历史窗口对象（用于判活/聚焦） */
  win: { closed?: boolean; focus?: () => void } | null;
  /** 聚焦并切到指定条目（null = 未关联条目） */
  showItem: (itemID: number | null) => void | Promise<void>;
}

type HistoryWindowLike = {
  closed?: boolean;
  focus?: () => void;
  __ztrPendingItemID?: number | null;
  addEventListener?: Window["addEventListener"];
  removeEventListener?: Window["removeEventListener"];
};

function addonData(): Record<string, any> | null {
  try {
    return (Zotero as any)[config.addonInstance]?.data ?? null;
  } catch {
    return null;
  }
}

function getHistoryController(): HistoryWindowController | null {
  return (
    (addonData()?.historyWindowController as HistoryWindowController) ?? null
  );
}

/** 能力检测取 window-mediator：优先全局 Services.wm，其次 Cc 服务 */
function getWindowMediator(): any | null {
  try {
    const services = (globalThis as any).Services;
    if (services?.wm) return services.wm;
  } catch {
    // ignore
  }
  try {
    return Cc["@mozilla.org/appshell/window-mediator;1"].getService(
      Ci.nsIWindowMediator,
    );
  } catch {
    return null;
  }
}

function usableHistoryWindow(win: any): HistoryWindowLike | null {
  try {
    return win && !win.closed ? (win as HistoryWindowLike) : null;
  } catch {
    return null;
  }
}

function historyWindowMatches(win: any): boolean {
  try {
    if (win?.name === "ztr-history") return true;
    const href = win?.location?.href;
    return typeof href === "string" && href.includes("history.xhtml");
  } catch {
    return false;
  }
}

function collectMediatorWindows(
  wm: any,
  type: string | null,
  out: any[],
  seen: Set<unknown>,
): void {
  try {
    const enumerator = wm?.getEnumerator?.(type);
    while (enumerator?.hasMoreElements?.()) {
      const candidate = enumerator.getNext();
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
  } catch {
    // 某种枚举不可用时继续尝试下一种，不在此中止查找
  }
}

/**
 * 查找已存在但尚未注册 controller 的历史窗口。
 * 只按 "ztr-history" 类型枚举可能枚举不到（窗口未以该类型登记时），
 * 故再枚举 null（全部窗口）逐个按 name/location.href 匹配；
 * 都找不到时保留 getMostRecentWindow("ztr-history") 安全回退。
 */
function findExistingHistoryWindow(): HistoryWindowLike | null {
  const wm = getWindowMediator();
  if (!wm) return null;
  const seen = new Set<unknown>();
  const candidates: any[] = [];
  collectMediatorWindows(wm, "ztr-history", candidates, seen);
  for (const candidate of candidates) {
    const usable = usableHistoryWindow(candidate);
    if (usable && historyWindowMatches(candidate)) return usable;
  }
  collectMediatorWindows(wm, null, candidates, seen);
  for (const candidate of candidates) {
    const usable = usableHistoryWindow(candidate);
    if (usable && historyWindowMatches(candidate)) return usable;
  }
  try {
    const recent = usableHistoryWindow(wm.getMostRecentWindow?.("ztr-history"));
    if (recent) return recent;
  } catch {
    // 无 enumerator 时走最近窗口回退
  }
  try {
    const recentAny = wm.getMostRecentWindow?.(null);
    const usable = usableHistoryWindow(recentAny);
    return usable && historyWindowMatches(recentAny) ? usable : null;
  } catch {
    return null;
  }
}

/**
 * 打开全部历史浏览窗口（全应用单例）：
 * - 已存在：聚焦现有窗口并切到请求的 itemID（发起窗口已关也能用）
 * - 不存在：在发起区块所在窗口中 openDialog，条目经 dialog arguments 传入
 */
const HISTORY_WINDOW_FEATURES =
  "chrome,titlebar,centerscreen,resizable=yes,width=960,height=720";

function usableMainWindow(win: any): any | null {
  try {
    return win && !win.closed && typeof win.openDialog === "function"
      ? win
      : null;
  } catch {
    return null;
  }
}

function windowHasFocus(win: any): boolean {
  try {
    return Boolean(win?.document?.hasFocus?.());
  } catch {
    return false;
  }
}

/**
 * 选择新建历史窗口要依附的主窗口：
 * 1) 发起区块所在窗口可用时保持原行为直接用它；
 * 2) 否则优先 window-mediator 的最近浏览器窗口（navigator:browser）；
 * 3) 再找有焦点的可用主窗口（mediator 枚举或 Zotero 主窗口列表）；
 * 4) 都不可用时才回落到第一个可用主窗口（保持既有回退）。
 */
export function pickHistoryMainWindow(
  fromWin: any,
  mediator: any = getWindowMediator(),
  mainWindows: readonly any[] = listMainWindows() as any[],
): any | null {
  const from = usableMainWindow(fromWin);
  if (from) return from;
  try {
    const recent = usableMainWindow(
      mediator?.getMostRecentWindow?.("navigator:browser"),
    );
    if (recent) return recent;
  } catch {
    // 无最近窗口能力时继续找焦点窗口
  }
  const focusedFromMediator: any[] = [];
  collectMediatorWindows(
    mediator,
    "navigator:browser",
    focusedFromMediator,
    new Set(),
  );
  const focusedMediatorWin = focusedFromMediator.find(
    (win) => usableMainWindow(win) && windowHasFocus(win),
  );
  if (focusedMediatorWin) return focusedMediatorWin;
  const focusedMainWin = mainWindows.find(
    (win) => usableMainWindow(win) && windowHasFocus(win),
  );
  if (focusedMainWin) return focusedMainWin;
  return mainWindows.find((win) => usableMainWindow(win)) ?? null;
}

function openHistoryWindow(
  ctx: SectionCtx,
  initialItemID: number | null,
): void {
  const data = addonData();
  try {
    const existing = getHistoryController();
    if (existing && usableHistoryWindow(existing.win)) {
      try {
        (existing.win as any)?.focus?.();
      } catch {
        // 聚焦失败不阻断切换
      }
      void existing.showItem(initialItemID);
      return;
    }
    const preExisting = findExistingHistoryWindow();
    if (preExisting) {
      try {
        preExisting.__ztrPendingItemID = initialItemID;
        preExisting.focus?.();
      } catch {
        // pending 已落值时聚焦失败可忽略
      }
      return;
    }
    const opening = usableHistoryWindow(data?.historyWindowOpeningWindow);
    if (opening) {
      try {
        opening.__ztrPendingItemID = initialItemID;
        opening.focus?.();
      } catch {
        // 忽略
      }
      return;
    }
    const fromWin = topWindowFrom(windowFromNode(ctx.body)) as any;
    const mainWin = pickHistoryMainWindow(fromWin);
    if (!mainWin) return;
    const opened = mainWin.openDialog(
      "chrome://zotero-translator-next/content/history.xhtml",
      "ztr-history",
      HISTORY_WINDOW_FEATURES,
      { initialItemID },
    ) as HistoryWindowLike | undefined;
    const openedWin = usableHistoryWindow(opened);
    if (openedWin && data) {
      data.historyWindowOpeningWindow = openedWin;
      try {
        openedWin.__ztrPendingItemID = initialItemID;
      } catch {
        // dialog arguments 兜底初始条目
      }
      const clearOpening = () => {
        try {
          const currentData = addonData();
          if (currentData?.historyWindowOpeningWindow === openedWin) {
            delete currentData.historyWindowOpeningWindow;
          }
        } catch {
          // 忽略
        }
      };
      try {
        openedWin.addEventListener?.("unload", clearOpening, {
          once: true,
        });
      } catch {
        // 无监听能力时由 controller 注册清理兜底
      }
    }
  } catch (e) {
    try {
      const currentData = addonData();
      if (
        currentData &&
        !usableHistoryWindow(currentData.historyWindowOpeningWindow)
      ) {
        delete currentData.historyWindowOpeningWindow;
      }
    } catch {
      // 清理异常忽略
    }
    ztoolkit.log(`openHistoryWindow failed: ${(e as Error).message}`);
  }
}

/** 任务更新回调：重绘结果卡片（保持容器内其他内容不动） */
function renderResultCard(ctx: SectionCtx, task: TranslateTaskInfo): void {
  const box = resultBox(ctx);
  if (!box) return;
  const doc = ctx.doc;

  // 结果卡片按条目隔离：任务属于其他条目时显示空态，不串台（D10）
  if (
    task &&
    ctx.itemID != null &&
    task.itemID != null &&
    task.itemID !== ctx.itemID
  ) {
    box.replaceChildren(emptyState(doc, getString("ztr-empty-result")));
    return;
  }

  if (!task) {
    box.replaceChildren(emptyState(doc, getString("ztr-empty-result")));
    return;
  }

  const card = el(doc, "div");
  card.className = "ztr-card";
  card.dataset.ztrTask = task.id;

  // 状态行
  const statusRow = el(doc, "div");
  statusRow.className = "ztr-card-status";
  const badge = el(doc, "span");
  badge.className = `ztr-badge ztr-badge-${task.status}`;
  badge.textContent = statusLabel(task.status);
  statusRow.append(badge);
  if (task.engine) {
    const engine = el(doc, "span");
    engine.className = "ztr-badge ztr-badge-channel";
    const actualName = channelRegistry.get(task.engine)?.name ?? task.engine;
    if (task.channelId && task.engine !== task.channelId) {
      const requestedName =
        channelRegistry.get(task.channelId)?.name ?? task.channelId;
      engine.textContent = `${requestedName} → ${actualName}`;
    } else {
      engine.textContent = actualName;
    }
    statusRow.append(engine);
  }
  if (task.detectedLang && task.detectedLang !== "auto") {
    const lang = el(doc, "span");
    lang.className = "ztr-muted";
    lang.textContent = `↳ ${task.detectedLang}`;
    statusRow.append(lang);
  }
  if (task.fromCache) {
    const cache = el(doc, "span");
    cache.className = "ztr-badge ztr-badge-cache";
    cache.textContent = getString("ztr-cache-hit");
    statusRow.append(cache);
  }
  if (task.error) {
    const err = el(doc, "span");
    err.className = "ztr-error";
    err.textContent = task.error;
    statusRow.append(err);
  }
  card.append(statusRow);

  // 译文
  const text = el(doc, "div");
  text.className = "ztr-result-text";
  const resultText =
    task.status === "processing" && !task.translatedText
      ? getString("ztr-translating")
      : task.translatedText || "—";
  if (task.status === "processing") {
    text.classList.add("ztr-streaming");
    renderContent(text, resultText, { mode: "plain" });
  } else if (task.status === "success" && task.translatedText) {
    renderContent(text, task.translatedText, { mode: "markdown" });
  } else {
    renderContent(text, resultText, { mode: "plain" });
  }
  card.append(text);

  // 操作行
  const actions = el(doc, "div");
  actions.className = "ztr-card-actions";
  if (task.status === "success" || task.status === "fail") {
    actions.append(
      actionButton(doc, getString("ztr-copy"), () => {
        copyText(task.translatedText);
      }),
      actionButton(doc, getString("ztr-retry"), () => {
        const readerContextId = refreshCtxReaderContextId(ctx) ?? undefined;
        void translateManager?.translate({
          sourceText: task.sourceText,
          itemID: task.itemID,
          readerContextId,
          channelId: getSelectedChannelId(readerContextId),
        });
      }),
    );
    // AI 总结按钮常驻（D2）：无可用 LLM 渠道时点击提示配置
    if (task.status === "success") {
      actions.append(
        actionButton(doc, getString("ztr-summarize"), () => {
          onSummarizeClick(ctx, taskToSummarySource(task));
        }),
      );
    }
  }
  if (task.status === "processing" || task.status === "waiting") {
    actions.append(
      actionButton(doc, getString("ztr-cancel"), () => {
        translateManager?.cancel(task.id);
      }),
    );
  }
  card.append(actions);

  // 三段对照
  if (task.status === "success" && task.sourceText) {
    card.append(buildCompare(doc, task));
  }

  box.replaceChildren(card);

  // 总结容器：任务变化时若非成功则清空
  const sbox = summaryBox(ctx);
  if (
    sbox &&
    task.status !== "success" &&
    !sbox.querySelector(".ztr-streaming")
  ) {
    sbox.replaceChildren();
  }
}

/** 本区块最近任务：优先按阅读器上下文取最新任务（含在途状态由订阅持续推送） */
function getLatestTask(
  translate: TranslateManager,
  ctx?: SectionCtx,
): TranslateTaskInfo | null {
  const contextId = ctx ? refreshCtxReaderContextId(ctx) : null;
  if (contextId) {
    return translate.getLatestTaskByContext(contextId);
  }
  // 无上下文时旧兼容：只认与当前条目匹配的在途/最近成功任务，不盲取全局最新
  const current = translate.getCurrent();
  if (current && taskBelongsToCtxWindow(ctx, current)) return current;
  const queued = translate.getQueued();
  for (let i = queued.length - 1; i >= 0; i--) {
    if (taskBelongsToCtxWindow(ctx, queued[i])) return queued[i];
  }
  const success = translate.getLastSuccessTaskByContext();
  return success && taskBelongsToCtxWindow(ctx, success) ? success : null;
}

function taskBelongsToCtxWindow(
  ctx: SectionCtx | undefined,
  task: TranslateTaskInfo,
): boolean {
  if (task.readerContextId) {
    // 带上下文的任务绝不宽松放行：必须与本区块当前 context id 精确一致
    if (!ctx) return false;
    return refreshCtxReaderContextId(ctx) === task.readerContextId;
  }
  if (!ctx) return true;
  return task.itemID != null && task.itemID === ctx.itemID;
}

// ---------------------------------------------------------------------------
// 工具栏
// ---------------------------------------------------------------------------

const channelSelects = new Set<HTMLSelectElement>();
const langSelects = new Set<HTMLSelectElement>();
let channelPrefsSubscribed = false;
let channelPrefsUnsubscribe: (() => void) | null = null;
let targetLangObserver: symbol | null = null;

function populateChannelSelect(
  select: HTMLSelectElement,
  readerContextId?: string | null,
): void {
  const doc = select.ownerDocument;
  if (!doc) return;
  const contextId = readerContextId ?? select.dataset.ztrCtxId ?? undefined;
  if (contextId) select.dataset.ztrCtxId = contextId;
  select.replaceChildren();
  for (const meta of channelRegistry.listAll()) {
    const opt = el(doc, "option");
    opt.value = meta.id;
    opt.textContent = meta.name;
    opt.disabled = !meta.enabled || !meta.configured;
    select.append(opt);
  }
  select.value = resolveActiveChannelId(contextId);
}

/** 同步某一区块渠道下拉到其标签的显式渠道（上下文解析完成后补刷） */
function syncChannelSelectForCtx(ctx: SectionCtx): void {
  const contextId = refreshCtxReaderContextId(ctx);
  const select = ctx.body.querySelector<HTMLSelectElement>(
    ".ztr-channel-select",
  );
  if (select) populateChannelSelect(select, contextId ?? undefined);
}

function ensureChannelPrefsSubscription(): void {
  if (channelPrefsSubscribed) return;
  channelPrefsSubscribed = true;
  channelPrefsUnsubscribe = subscribeChannelPrefsChanged(() => {
    for (const select of channelSelects) {
      // 配置变更全局广播：每份下拉按自身标签上下文重解析
      populateChannelSelect(select);
    }
  });
}

/** 偏好 targetLang 变更同步到全部已打开侧栏（含偏好窗口改动）；注册一次 */
function ensureTargetLangObserver(): void {
  if (targetLangObserver) return;
  try {
    const register = (Zotero.Prefs as any)?.registerObserver;
    if (typeof register !== "function") return;
    targetLangObserver = register.call(
      Zotero.Prefs,
      `${config.prefsPrefix}.targetLang`,
      () => syncAllLangSelects(),
      true,
    ) as symbol;
  } catch {
    targetLangObserver = null;
  }
}

function unregisterTargetLangObserver(): void {
  if (!targetLangObserver) return;
  try {
    (Zotero.Prefs as any)?.unregisterObserver?.(targetLangObserver);
  } catch {
    // 忽略
  }
  targetLangObserver = null;
}

function syncAllLangSelects(): void {
  for (const select of langSelects) {
    const doc = select.ownerDocument;
    const value = prefs.targetLang;
    if (value && !TARGET_LANGUAGE_CODES.includes(value)) {
      const exists = [...select.querySelectorAll("option")].some(
        (o) => (o as HTMLOptionElement).value === value,
      );
      if (!exists && doc) {
        const opt = el(doc, "option");
        opt.value = value;
        opt.textContent = value;
        select.append(opt);
      }
    }
    if (value) select.value = value;
  }
}

function ensureChannelSelect(
  doc: Document,
  toolbar: HTMLDivElement,
  ctx?: SectionCtx,
): void {
  let channelSelect = toolbar.querySelector<HTMLSelectElement>(
    ".ztr-channel-select",
  );
  if (!channelSelect) {
    const created = el(doc, "select") as HTMLSelectElement;
    created.className = "ztr-select ztr-channel-select";
    created.title = getString("ztr-channel-label");
    created.addEventListener("change", () => {
      // 发起时按本区块标签捕获上下文，在途不串到别的标签
      const contextId = ctx ? refreshCtxReaderContextId(ctx) : null;
      const id = contextId ?? created.dataset.ztrCtxId ?? undefined;
      if (id) created.dataset.ztrCtxId = id;
      setExplicitChannelId(created.value, id);
    });
    toolbar.prepend(created);
    channelSelects.add(created);
    ensureChannelPrefsSubscription();
    channelSelect = created;
  }
  populateChannelSelect(
    channelSelect,
    ctx ? (refreshCtxReaderContextId(ctx) ?? undefined) : undefined,
  );
}

function buildToolbar(
  doc: Document,
  root: HTMLDivElement,
  ctx: SectionCtx,
): void {
  const toolbar = root.querySelector<HTMLDivElement>(
    ctx.kind === "reader" ? "#ztr-reader-toolbar" : "#ztr-item-toolbar",
  );
  if (!toolbar) return;

  ensureChannelSelect(doc, toolbar, ctx);

  if (toolbar.querySelector(".ztr-lang-select")) return;

  // 目标语言
  const langSelect = el(doc, "select");
  langSelect.className = "ztr-select ztr-lang-select";
  for (const [code, label] of TARGET_LANGUAGES) {
    const opt = el(doc, "option");
    opt.value = code;
    opt.textContent = label;
    langSelect.append(opt);
  }
  if (prefs.targetLang && !TARGET_LANGUAGE_CODES.includes(prefs.targetLang)) {
    const opt = el(doc, "option");
    opt.value = prefs.targetLang;
    opt.textContent = prefs.targetLang;
    langSelect.append(opt);
  }
  langSelect.value = prefs.targetLang;
  langSelect.title = getString("ztr-target-lang-label");
  langSelect.addEventListener("change", () => {
    prefs.targetLang = langSelect.value;
    // 本地选择立即同步其余侧栏（偏好观察者也会广播，双保险幂等）
    syncAllLangSelects();
  });
  langSelects.add(langSelect);
  ensureTargetLangObserver();
  toolbar.append(langSelect);
}

// ---------------------------------------------------------------------------
// 跨区域选区（多选拼段翻译；内嵌于 reader 区块，位于工具栏与「当前翻译」之间）
// ---------------------------------------------------------------------------

/** 选区容器（reader 区块内；无选区时整块 hidden） */
function selectionBlock(ctx: SectionCtx): HTMLDivElement | null {
  return ctx.body.querySelector<HTMLDivElement>(`#${SELECTION_BLOCK_ID}`);
}

/** 激活条件 + 显隐（选区订阅 / onItemChange / onRender 共用）：
 *  当前文献有选区且处于阅读器 tab → 显示 + 重绘；否则隐藏。 */
function updateSelectionBlock(ctx: SectionCtx): void {
  const block = selectionBlock(ctx);
  if (!block) return;
  const active =
    ctx.itemID != null &&
    ctx.selection?.has(ctx.itemID) === true &&
    ctx.tabType === "reader";
  block.hidden = !active;
  if (active) renderSelectionBlock(ctx);
}

/** 重绘选区卡片（骨架幂等；列表随选区变化刷新） */
function renderSelectionBlock(ctx: SectionCtx): void {
  if (!ctx.rendered) return;
  const block = selectionBlock(ctx);
  if (!block) return;
  buildSelectionCard(ctx);
  renderSelectionList(ctx);
}

/** 卡片骨架（幂等）：标题行 + 列表容器 + 动作行 */
function buildSelectionCard(ctx: SectionCtx): void {
  const block = selectionBlock(ctx);
  if (!block || block.hasChildNodes()) return;
  const doc = ctx.doc;

  const card = el(doc, "div");
  card.className = "ztr-card ztr-selection-card";

  // 标题行：标题 + 段数徽章
  const head = el(doc, "div");
  head.className = "ztr-selection-card-head";
  const title = el(doc, "span");
  title.className = "ztr-section-title-text";
  title.textContent = getString("ztr-section-selection-title");
  head.append(title);
  const count = el(doc, "span");
  count.className = "ztr-selection-count";
  head.append(count);
  card.append(head);

  // 区域列表
  const list = el(doc, "div");
  list.className = "ztr-selection-list";
  card.append(list);

  // 动作行：翻译全部（主按钮）/ 清空（危险色）
  const actions = el(doc, "div");
  actions.className = "ztr-selection-card-actions";
  const translateAll = el(doc, "button");
  translateAll.className = "ztr-btn ztr-btn-primary";
  translateAll.textContent = getString("ztr-selection-translate-all");
  translateAll.addEventListener("click", () => {
    const itemID = ctx.itemID;
    if (itemID == null || !ctx.selection) return;
    // 拼接合成完整段落，走现有管线（格式化→分块→渠道→历史）
    const joined = joinRegions(ctx.selection.get(itemID));
    if (!joined) return;
    const readerContextId = refreshCtxReaderContextId(ctx) ?? undefined;
    void translateManager
      ?.translate({
        sourceText: joined,
        itemID,
        readerContextId,
        channelId: getSelectedChannelId(readerContextId),
      })
      .catch((e) => ztoolkit.log(`[selection] translate error: ${e.message}`));
  });
  actions.append(translateAll);

  const clear = el(doc, "button");
  clear.className = "ztr-btn ztr-btn-danger";
  clear.textContent = getString("ztr-selection-clear");
  clear.addEventListener("click", () => {
    const itemID = ctx.itemID;
    if (itemID == null || !ctx.selection) return;
    ctx.selection.clear(itemID);
  });
  actions.append(clear);
  card.append(actions);

  block.replaceChildren(card);
}

/** 重绘区域列表（含段数徽章；无选区时清空） */
function renderSelectionList(ctx: SectionCtx): void {
  if (!ctx.rendered) return;
  const block = selectionBlock(ctx);
  if (!block) return;
  const listBox = block.querySelector<HTMLDivElement>(".ztr-selection-list");
  const countBadge = block.querySelector<HTMLSpanElement>(
    ".ztr-selection-count",
  );
  const itemID = ctx.itemID;
  const regions =
    itemID != null && ctx.selection ? ctx.selection.get(itemID) : [];
  if (countBadge) {
    countBadge.textContent = getString("ztr-selection-count", {
      args: { count: regions.length },
    });
  }
  if (!listBox) return;
  if (regions.length === 0) {
    listBox.replaceChildren();
    return;
  }

  const doc = ctx.doc;
  const showOrdinal = regions.length >= 2;
  listBox.replaceChildren();
  for (let i = 0; i < regions.length; i++) {
    listBox.append(
      selectionRow(
        doc,
        regions[i],
        i + 1,
        showOrdinal,
        itemID!,
        ctx.selection!,
        ctx,
      ),
    );
  }
}

/** 区域行：序号 + 页码徽章 + 头尾摘要（title 全文）+ ×删除；行点击跳页核对 */
function selectionRow(
  doc: Document,
  region: SelectionRegion,
  index: number,
  showOrdinal: boolean,
  itemID: number,
  selection: SelectionManager,
  ctx?: SectionCtx,
): HTMLDivElement {
  const row = el(doc, "div");
  row.className = "ztr-selection-item";
  row.title = region.text;
  // 行点击 → 阅读器跳页核对
  row.addEventListener("click", () => navigateToPage(region.pageIndex, ctx));

  if (showOrdinal) {
    const seq = el(doc, "span");
    seq.className = "ztr-selection-seq";
    seq.textContent = ordinal(index);
    row.append(seq);
  }
  const page = el(doc, "span");
  page.className = "ztr-selection-page";
  page.textContent = region.pageLabel;
  row.append(page);
  const preview = el(doc, "span");
  preview.className = "ztr-selection-preview";
  // 头尾摘要：原文不显示全，保留头/尾各 PREVIEW_*_LEN 字符，全文在 title
  preview.textContent = headTail(
    region.text,
    PREVIEW_HEAD_LEN,
    PREVIEW_TAIL_LEN,
  );
  row.append(preview);
  const del = el(doc, "button");
  del.className = "ztr-icon-btn";
  del.textContent = "×";
  del.title = getString("ztr-selection-delete");
  del.addEventListener("click", (e: Event) => {
    e.stopPropagation();
    selection.remove(itemID, region.key);
  });
  row.append(del);
  return row;
}

/**
 * 阅读器跳页（行点击核对）：按区块上下文/标签解析 reader，禁止固定取第一个主窗口。
 * 优先区块已记录的标签身份，其次 body 所在窗口动态解析。
 */
function navigateToPage(pageIndex: number, ctx?: SectionCtx): void {
  try {
    const reader = ctx ? resolveReaderForCtx(ctx) : undefined;
    (reader as any)?.navigate?.({ pageIndex });
  } catch (e) {
    ztoolkit.log(`[selection] navigate error: ${(e as Error).message}`);
  }
}

/** 文档顺序序号（1-20 用圈号；超限回落数字） */
function ordinal(n: number): string {
  const CIRCLED = [
    "①",
    "②",
    "③",
    "④",
    "⑤",
    "⑥",
    "⑦",
    "⑧",
    "⑨",
    "⑩",
    "⑪",
    "⑫",
    "⑬",
    "⑭",
    "⑮",
    "⑯",
    "⑰",
    "⑱",
    "⑲",
    "⑳",
  ];
  return n >= 1 && n <= CIRCLED.length ? CIRCLED[n - 1] : String(n);
}

// ---------------------------------------------------------------------------
// 历史列表（onAsyncRender / 条目变化时异步刷新）
// ---------------------------------------------------------------------------

/** 当前条目下已成功结束的任务（结果卡片展示的那个；供「当前」徽标精确匹配） */
function currentSuccessTaskFor(ctx: SectionCtx): TranslateTaskInfo | null {
  if (!translateManager || ctx.itemID == null) return null;
  const contextId = refreshCtxReaderContextId(ctx);
  const candidates = [
    contextId ? translateManager.getLastSuccessTaskByContext(contextId) : null,
    translateManager.getCurrent(),
    translateManager.getLatestTaskByContext(contextId ?? undefined),
  ];
  for (const task of candidates) {
    if (
      task &&
      task.status === "success" &&
      task.itemID === ctx.itemID &&
      // 带上下文的任务必须精确属于本标签；无上下文旧任务才按条目匹配
      (!task.readerContextId ||
        (contextId != null && task.readerContextId === contextId))
    ) {
      return task;
    }
  }
  if (!contextId) {
    const globalSuccess = translateManager.getLastSuccessTaskByContext();
    if (
      globalSuccess?.status === "success" &&
      globalSuccess.itemID === ctx.itemID &&
      !globalSuccess.readerContextId
    ) {
      return globalSuccess;
    }
  }
  return null;
}

async function refreshHistoryFor(ctx: SectionCtx): Promise<void> {
  const box = historyBox(ctx);
  if (!box) return;
  const doc = ctx.doc;
  // 单调序号 + 条目捕获：await 返回后若已切条目/已销毁/有更新请求则丢弃
  const seq = ++ctx.historySeq;
  const itemID = ctx.itemID;
  const isStale = (): boolean =>
    ctx.destroyed || seq !== ctx.historySeq || ctx.itemID !== itemID;

  // 无当前条目：显式空态，绝不回退到全局历史（itemID=null 曾是全局查询的漏洞）
  if (itemID == null) {
    box.replaceChildren(emptyState(doc, getString("ztr-no-item-selected")));
    return;
  }

  // 只显示当前文章历史（最新在前，上限 HISTORY_LIMIT）
  const entries = await getHistoryByItem(itemID, HISTORY_LIMIT);
  if (isStale() || !ctx.body.contains(box)) return;
  box.replaceChildren();
  if (entries.length === 0) {
    box.append(emptyState(doc, getString("ztr-empty-history")));
    return;
  }

  // 「当前」徽标：与结果卡片当前成功任务精确匹配的落库记录（sourceHash+engine+targetLang）
  const task = currentSuccessTaskFor(ctx);
  const currentHash =
    task && task.formattedText ? hashSource(task.formattedText) : null;
  const currentEngine = task?.engine ?? null;
  const targetLang = prefs.targetLang;
  let marked = false;

  const list = el(doc, "div");
  list.className = "ztr-history-list";
  // 展开按钮可见性依赖布局，须在全部节点挂载后统一测量
  const measurable: { preview: HTMLDivElement; toggle: HTMLButtonElement }[] =
    [];
  for (const entry of entries) {
    const isCurrent =
      !marked &&
      currentHash != null &&
      currentEngine != null &&
      entry.sourceHash === currentHash &&
      entry.targetLang === targetLang &&
      entry.engine === currentEngine;
    if (isCurrent) marked = true;
    const { row, container, preview, toggle } = historyItem(doc, entry, {
      isCurrent,
      onDelete: () => {
        void deleteHistory(entry.id).then(() => refreshHistoryFor(ctx));
      },
      // 历史条目总结入口（D3）：内联展开在该条目下方，互不串台
      onSummarize: () => {
        if (startSummary(ctx, historyToSummarySource(entry), container)) {
          container.hidden = false;
        }
      },
    });
    list.append(row, container);
    measurable.push({ preview, toggle });
  }
  box.append(list);
  // 挂载后测量：仅当文本溢出 3 行截断线时才显示展开按钮
  for (const { preview, toggle } of measurable) {
    toggle.hidden = preview.scrollHeight <= preview.clientHeight;
  }
}

function historyItem(
  doc: Document,
  entry: HistoryEntry,
  handlers: {
    isCurrent?: boolean;
    onDelete: () => void;
    onSummarize: () => void;
  },
): {
  row: HTMLDivElement;
  container: HTMLDivElement;
  preview: HTMLDivElement;
  toggle: HTMLButtonElement;
} {
  const row = el(doc, "div");
  row.className = "ztr-history-item";
  const head = el(doc, "div");
  head.className = "ztr-history-head";
  const time = el(doc, "span");
  time.className = "ztr-muted";
  time.textContent = formatTime(entry.createdAt);
  head.append(time);
  // 「当前」徽标：与结果卡片当前任务匹配的这条记录
  if (handlers.isCurrent) {
    const cur = el(doc, "span");
    cur.className = "ztr-badge ztr-badge-current";
    cur.textContent = getString("ztr-badge-current");
    head.append(cur);
  }
  const engine = el(doc, "span");
  engine.className = "ztr-badge ztr-badge-channel";
  engine.textContent = channelRegistry.get(entry.engine)?.name ?? entry.engine;
  head.append(engine);
  const tools = el(doc, "span");
  tools.className = "ztr-history-tools";
  const summarize = el(doc, "button");
  summarize.className = "ztr-icon-btn";
  summarize.textContent = "✨";
  summarize.title = getString("ztr-summarize");
  summarize.addEventListener("click", (e: Event) => {
    e.stopPropagation();
    handlers.onSummarize();
  });
  tools.append(summarize);
  const del = el(doc, "button");
  del.className = "ztr-icon-btn";
  del.textContent = "🗑";
  del.title = getString("ztr-delete");
  del.addEventListener("click", (e: Event) => {
    e.stopPropagation();
    handlers.onDelete();
  });
  tools.append(del);
  head.append(tools);
  row.append(head);

  // 来源条目标注（全局历史时区分来源；按条目后仅孤儿/跨条目场景可见）
  if (entry.itemID != null) {
    const itemTitle = getItemTitle(entry.itemID);
    if (itemTitle) {
      const src = el(doc, "div");
      src.className = "ztr-history-source";
      src.textContent = itemTitle;
      src.title = itemTitle;
      row.append(src);
    }
  }

  // 全文渲染，CSS 3 行截断（.ztr-history-preview）；超长时由调用方测量后显示展开按钮
  const preview = el(doc, "div");
  preview.className = "ztr-history-preview";
  renderContent(preview, entry.translatedText, { mode: "markdown" });
  row.append(preview);

  const toggle = el(doc, "button");
  toggle.className = "ztr-history-toggle";
  toggle.hidden = true;
  toggle.textContent = `${getString("ztr-expand")} ▾`;
  toggle.addEventListener("click", () => {
    const expanded = row.classList.toggle("expanded");
    toggle.textContent =
      (expanded ? getString("ztr-collapse") : getString("ztr-expand")) +
      (expanded ? " ▴" : " ▾");
  });
  row.append(toggle);

  // 内联总结容器（跟随条目；多条历史可各自总结）
  const container = el(doc, "div");
  container.className = "ztr-inline-summary";
  container.hidden = true;
  return { row, container, preview, toggle };
}

function getItemTitle(itemID: number): string {
  try {
    const item = Zotero.Items.get(itemID);
    if (!item) return "";
    return item.getField("title") ?? "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// 总结
// ---------------------------------------------------------------------------

/** 可总结对象：最新翻译任务或历史条目（runSummary 统一入口） */
export interface SummarySource {
  /** 待总结文本（译文） */
  translatedText: string;
  /** 格式化后文本（存历史时用于 hash 定位） */
  formattedText: string;
  /** 实际渠道（历史条目可能为空） */
  engine?: string;
  /** 关联条目（写笔记用；null 禁用写笔记按钮） */
  itemID: number | null;
  /** 历史记录 id：历史条目直接定位；最新任务为 null（按 hash 查） */
  historyID: number | null;
}

function taskToSummarySource(task: TranslateTaskInfo): SummarySource {
  return {
    translatedText: task.translatedText,
    formattedText: task.formattedText,
    engine: task.engine,
    itemID: task.itemID ?? null,
    historyID: null,
  };
}

function historyToSummarySource(entry: HistoryEntry): SummarySource {
  return {
    translatedText: entry.translatedText,
    formattedText: entry.formattedText ?? entry.sourceText,
    engine: entry.engine,
    itemID: entry.itemID ?? null,
    historyID: entry.id,
  };
}

/** 总结入口统一守卫：LLM 可用 → 启动总结并返回 true；不可用 → 提示配置（D2） */
function startSummary(
  ctx: SectionCtx,
  source: SummarySource,
  container?: HTMLElement,
): boolean {
  if (ctx.destroyed) return false;
  if (!summaryManager) return false;
  if (!summaryManager.hasAvailableLLM()) {
    promptLLMNeeded(ctx);
    return false;
  }
  void runSummary(ctx, source, container);
  return true;
}

/** 总结按钮点击入口 */
function onSummarizeClick(ctx: SectionCtx, source: SummarySource): void {
  startSummary(ctx, source);
}

/** 无可用 LLM 渠道：Zotero 原生提示 + 直达设置面板 */
function promptLLMNeeded(ctx: SectionCtx): void {
  const Prompt = (Zotero as any).Prompt;
  if (!Prompt?.confirm) {
    // 极端环境（无 Prompt API）：静默失败，不阻断 UI
    return;
  }
  let win: Window | null = null;
  try {
    win = ctx.doc.defaultView as Window | null;
  } catch {
    win = null;
  }
  let index = -1;
  try {
    index = Prompt.confirm({
      window: win,
      title: getString("ztr-summarize"),
      text: getString("ztr-summary-no-llm"),
      button0: getString("ztr-open-settings"),
      button1: getString("ztr-cancel"),
      defaultButton: 1,
    });
  } catch {
    index = -1;
  }
  if (index === 0) {
    openPluginPreferences(windowFromNode(ctx.body) ?? win);
  }
}

/** 进行中的总结流（按容器追踪；重新生成前取消旧流） */
const runningTokens = new WeakMap<HTMLElement, CancelToken>();

/**
 * 总结流程（最新任务渲染到 #ztr-*-summary；历史条目渲染到内联容器）。
 * @param container 内联容器（历史条目场景）；省略 = 最新任务容器
 * 导出供单测驱动真实流程；销毁守卫见 isStale。
 */
export async function runSummary(
  ctx: SectionCtx,
  source: SummarySource,
  container?: HTMLElement,
): Promise<void> {
  const sbox = container ?? summaryBox(ctx);
  if (!sbox || !summaryManager || ctx.destroyed) return;
  const doc = ctx.doc;
  // 起始是否挂在真实文档上：仅当起始已连接、之后脱离才算失效；
  // 从未挂载的测试 DOM（isConnected=false/undefined）不据此误杀正常流程。
  const wasConnected = (sbox as { isConnected?: unknown }).isConnected === true;
  // 重新生成/重复点击：先取消进行中的流
  runningTokens.get(sbox)?.cancel();
  const token = createCancelToken();
  runningTokens.set(sbox, token);
  ctx.summaryTokens.add(token);

  sbox.replaceChildren();
  const card = el(doc, "div");
  card.className = "ztr-card";
  const head = el(doc, "div");
  head.className = "ztr-card-status";
  const badge = el(doc, "span");
  badge.className = "ztr-badge ztr-badge-processing";
  badge.textContent = getString("ztr-summarizing");
  head.append(badge);
  card.append(head);

  const text = el(doc, "div");
  text.className = "ztr-result-text ztr-streaming";
  card.append(text);

  // 销毁/被新流取代后失效：destroyCtx 置 destroyed 并取消 token、删除
  // runningTokens 登记；用户点「取消」仅取消 token（登记仍在、区块存活），
  // 不算失效，仍照常显示已取消状态。
  const isStale = (): boolean =>
    ctx.destroyed ||
    runningTokens.get(sbox) !== token ||
    (wasConnected &&
      ((card as { isConnected?: unknown }).isConnected === false ||
        (sbox as { isConnected?: unknown }).isConnected === false ||
        (ctx.body as { isConnected?: unknown }).isConnected === false));

  const actions = el(doc, "div");
  actions.className = "ztr-card-actions";
  const hint = el(doc, "span");
  hint.className = "ztr-muted";
  hint.hidden = true;
  const setHint = (msg: string) => {
    if (isStale()) return;
    hint.textContent = msg;
    hint.hidden = false;
  };
  actions.append(hint);
  // 流式期间提供"取消"（§7：取消/失败有状态）
  const cancelBtn = actionButton(doc, getString("ztr-cancel"), () => {
    token.cancel();
  });
  actions.append(cancelBtn);
  card.append(actions);
  sbox.append(card);

  try {
    const { text: result } = await summaryManager.summarize(
      source.translatedText,
      (delta) => {
        if (!isStale()) {
          text.textContent += delta;
        }
      },
      token,
    );
    // await 完成时区块可能已销毁/被取代：不得把结果写回脱离 DOM 的卡片
    if (isStale()) return;
    badge.textContent = getString("ztr-status-success");
    badge.className = "ztr-badge ztr-badge-success";
    text.classList.remove("ztr-streaming");
    finalizeMarkdownContent(text, result);
    cancelBtn.remove();
    actions.append(
      // D5 操作区：复制 / 存入历史 / 写入笔记 / 重新生成
      actionButton(doc, getString("ztr-copy-summary"), () => {
        copyText(result);
        setHint(getString("ztr-summary-copied"));
      }),
      actionButton(doc, getString("ztr-save-summary"), () => {
        void saveSummaryToHistory(source, result).then((ok) => {
          setHint(
            ok
              ? getString("ztr-summary-saved")
              : getString("ztr-summary-save-fail"),
          );
        });
      }),
      noteActionButton(doc, source.itemID, getString("ztr-save-note"), () => {
        void summaryManager!.saveNote(source.itemID, result).then((note) => {
          setHint(
            note
              ? getString("ztr-note-saved")
              : getString("ztr-note-save-fail"),
          );
        });
      }),
      actionButton(doc, getString("ztr-regenerate"), () => {
        void runSummary(ctx, source, container);
      }),
    );
  } catch (e) {
    // 已销毁/被取代时丢弃错误渲染，不写回失效卡片、不抛异常
    if (isStale()) {
      // 仅走 finally 清理登记
    } else if (e instanceof CancelError) {
      badge.textContent = getString("ztr-status-cancelled");
    } else {
      badge.textContent = getString("ztr-status-fail");
      const err = el(doc, "div");
      err.className = "ztr-error";
      err.textContent = (e as Error).message;
      card.append(err);
    }
  } finally {
    // finally 只清理登记（Set/Map 删除），不写 DOM；销毁后亦为空操作
    ctx.summaryTokens.delete(token);
    if (runningTokens.get(sbox) === token) {
      runningTokens.delete(sbox);
    }
  }
}

/** 写笔记按钮：无关联条目（itemID 为 null）时禁用并提示（D8） */
function noteActionButton(
  doc: Document,
  itemID: number | null,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = actionButton(doc, label, onClick);
  if (itemID == null) {
    btn.disabled = true;
    btn.title = getString("ztr-no-note-item");
  }
  return btn;
}

/**
 * 保存总结到历史：
 * - 历史条目场景：historyID 直接定位；
 * - 最新任务场景：按 formattedText 哈希查历史条目再写入 summary 字段。
 */
async function saveSummaryToHistory(
  source: SummarySource,
  summary: string,
): Promise<boolean> {
  try {
    if (!summaryManager) return false;
    if (source.historyID != null) {
      await summaryManager.saveSummary(source.historyID, summary);
      return true;
    }
    const { hashSource, queryCache } = await import("../modules/history");
    const hash = hashSource(source.formattedText);
    const entry = await queryCache(
      hash,
      prefs.targetLang,
      source.engine ?? "bing",
    );
    if (!entry) return false;
    await summaryManager.saveSummary(entry.id, summary);
    return true;
  } catch {
    return false;
  }
}

/**
 * 快捷键桥（D6）：对最近成功任务触发总结，渲染到指定窗格。
 * @param readerContextId 发起总结的阅读器上下文（优先匹配同一标签侧栏）
 * @returns 是否已处理（无任务/无窗格时返回 false，由调用方提示）
 */
export function summarizeTaskIn(
  kind: "reader" | "item",
  task: TranslateTaskInfo,
  readerContextId?: string,
): boolean {
  if (!summaryManager) return false;
  const live = [...contexts.values()].filter(
    (c) => !c.destroyed && c.rendered && c.body.isConnected,
  );
  // 1) 只要有阅读器上下文（发起参数或任务自带），就只认对应上下文的区块：
  //    找不到直接返回 false，禁止按 itemID 回退到同文献的另一标签侧栏。
  const taskContextId = readerContextId ?? task.readerContextId;
  if (taskContextId) {
    const ctx =
      live.find(
        (c) => c.kind === kind && c.readerContextId === taskContextId,
      ) ??
      live.find((c) => c.readerContextId === taskContextId) ??
      live.find((c) => refreshCtxReaderContextId(c) === taskContextId);
    if (!ctx) return false;
    return startSummary(ctx, taskToSummarySource(task));
  }
  // 2) 无上下文的旧任务：才允许按 itemID 唯一匹配安全回退，绝不任取一个
  const byItem = live.filter(
    (c) => c.kind === kind && task.itemID != null && c.itemID === task.itemID,
  );
  const ctx = byItem.length === 1 ? byItem[0] : undefined;
  if (!ctx) return false;
  return startSummary(ctx, taskToSummarySource(task));
}

// ---------------------------------------------------------------------------
// 小部件
// ---------------------------------------------------------------------------

function emptyState(doc: Document, text: string): HTMLDivElement {
  const div = el(doc, "div");
  div.className = "ztr-empty";
  div.textContent = text;
  return div;
}

function actionButton(
  doc: Document,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = el(doc, "button");
  btn.className = "ztr-btn";
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

function buildCompare(doc: Document, task: TranslateTaskInfo): HTMLElement {
  const details = el(doc, "details");
  details.className = "ztr-compare";
  const summary = el(doc, "summary");
  summary.textContent = getString("ztr-compare-label");
  details.append(summary);

  const src = el(doc, "div");
  src.className = "ztr-compare-block";
  src.append(compareHeading(doc, getString("ztr-original")));
  src.append(compareText(doc, task.sourceText));
  details.append(src);

  if (task.formattedText && task.formattedText !== task.sourceText) {
    const fmt = el(doc, "div");
    fmt.className = "ztr-compare-block";
    fmt.append(compareHeading(doc, getString("ztr-formatted")));
    fmt.append(compareText(doc, task.formattedText));
    details.append(fmt);
  }

  const tr = el(doc, "div");
  tr.className = "ztr-compare-block";
  tr.append(compareHeading(doc, getString("ztr-translated")));
  tr.append(compareText(doc, task.translatedText));
  details.append(tr);
  return details;
}

function compareHeading(doc: Document, label: string): HTMLDivElement {
  const div = el(doc, "div");
  div.className = "ztr-compare-heading";
  div.textContent = label;
  return div;
}

function compareText(doc: Document, text: string): HTMLDivElement {
  const div = el(doc, "div");
  div.className = "ztr-compare-text";
  renderContent(div, text, { mode: "markdown" });
  return div;
}

function statusLabel(status: TranslateTaskInfo["status"]): string {
  switch (status) {
    case "waiting":
      return getString("ztr-status-waiting");
    case "processing":
      return getString("ztr-status-processing");
    case "success":
      return getString("ztr-status-success");
    case "fail":
      return getString("ztr-status-fail");
    case "cancelled":
      return getString("ztr-status-cancelled");
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function copyText(text: string): void {
  const clipboard = Cc["@mozilla.org/widget/clipboardhelper;1"].getService(
    Ci.nsIClipboardHelper,
  );
  clipboard.copyString(text);
}
