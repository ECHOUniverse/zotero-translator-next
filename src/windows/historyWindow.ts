/**
 * 全部历史浏览窗口（独立 bundle，由 addon/content/history.xhtml 加载）。
 *
 * - 打开时默认停在当前文章的历史 tab（openDialog 传入 { initialItemID }）
 * - 顶部横向滚动 tab 条：每篇一个 tab（截断标题）；末尾固定「未关联条目」tab；
 *   已删除条目标「(已删除)」，历史不丢
 * - 当前 tab 全量显示（不限条数），操作与侧栏一致：展开/收起、AI 总结（内联）、
 *   单条删除、「清空本条」
 *
 * l10n：独立 Fluent 实例 + history.xhtml 内 localization link。
 * 注意：本 bundle 与主 bundle 独立打包，模块内 import 会重复打包但无副作用。
 */

import {
  ensureHistoryTable,
  getHistoryItemGroups,
  getHistoryByItem,
  getOrphanHistory,
  deleteHistory,
  deleteHistoryByItem,
  type HistoryEntry,
} from "../modules/history";
import { channelRegistry } from "../services";
import {
  createCancelToken,
  CancelError,
  type CancelToken,
} from "../utils/cancel";
import { config } from "../../package.json";
import { renderContent, finalizeMarkdownContent } from "../utils/renderContent";

// 窗口页面脚本运行在 chrome 文档上下文；tsconfig 无 DOM lib，这里显式声明
// （esbuild 编译期仅按类型擦除处理，运行时由 Firefox 提供）
declare const document: Document;
declare const window: Window & {
  arguments?: unknown[];
  confirm?(message?: string): boolean;
  alert?(message?: string): void;
};

const ADDON_INSTANCE = "ZoteroTranslatorNext";
const ALL_LIMIT = 100000; // 全量（getHistoryByItem 的 LIMIT 上限）

function hasUsableZotero(win: any): boolean {
  try {
    return Boolean(win && !win.closed && win.Zotero);
  } catch {
    return false;
  }
}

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

/** 遍历某类型全部窗口（getEnumerator/hasMoreElements/getNext 能力检测） */
function enumerateWindows(type: string): any[] {
  const windows: any[] = [];
  const wm = getWindowMediator();
  if (!wm) return windows;
  try {
    const enumerator = wm.getEnumerator?.(type);
    while (enumerator?.hasMoreElements?.()) {
      windows.push(enumerator.getNext());
    }
  } catch {
    // 枚举不可用时返回空列表，由最近窗口回退处理
  }
  return windows;
}

/**
 * 独立 chrome 窗口无 Zotero 全局；按顺序找可用窗口注入 globalThis：
 * 1) globalThis/自身 window 2) opener（发起 openDialog 的窗口）
 * 3) mediator 遍历全部 navigator:browser 窗口 4) 最近窗口
 */
function bindZoteroGlobal(): boolean {
  if (typeof (globalThis as any).Zotero !== "undefined") return true;
  try {
    if (hasUsableZotero(window) && (window as any) !== (globalThis as any)) {
      (globalThis as any).Zotero = (window as any).Zotero;
      return true;
    }
  } catch {
    // ignore
  }
  try {
    const opener = (window as any).opener;
    if (hasUsableZotero(opener)) {
      (globalThis as any).Zotero = opener.Zotero;
      return true;
    }
  } catch {
    // ignore
  }
  for (const candidate of enumerateWindows("navigator:browser")) {
    if (hasUsableZotero(candidate)) {
      (globalThis as any).Zotero = candidate.Zotero;
      return true;
    }
  }
  try {
    const mainWin =
      getWindowMediator()?.getMostRecentWindow?.("navigator:browser");
    if (hasUsableZotero(mainWin)) {
      (globalThis as any).Zotero = mainWin.Zotero;
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

let windowL10n: any = null;

function el(tag: string, className = ""): any {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function initWindowL10n(): void {
  if (windowL10n) return;
  const L10nCtor =
    typeof Localization !== "undefined"
      ? Localization
      : (globalThis as any).Localization;
  if (!L10nCtor) return;
  windowL10n = new L10nCtor([`${config.addonRef}-addon.ftl`], true);
}

/** 独立窗口内 Fluent（不依赖主 bundle 的 locale 实例） */
function str(id: string): string {
  try {
    initWindowL10n();
    const msg = windowL10n?.formatMessagesSync([
      { id: `${config.addonRef}-${id}` },
    ])[0];
    return msg?.value ?? id;
  } catch {
    return id;
  }
}

/** 与 Zotero 主窗口主题同步（独立 chrome 文档不继承 :root 变量） */
function syncThemeFromMainWindow(): void {
  try {
    const root = document.documentElement;
    const body = document.body;
    if (!root || !body) return;
    // 多主窗口：找任意有明确配色的主窗口取色（遍历，不固定第一个）
    let scheme: string | null | undefined;
    const mains =
      typeof (Zotero as any).getMainWindows === "function"
        ? ((Zotero as any).getMainWindows() ?? [])
        : enumerateWindows("navigator:browser");
    for (const mainWin of mains) {
      const candidate =
        mainWin?.document?.documentElement?.getAttribute("data-color-scheme");
      if (candidate === "dark" || candidate === "light") {
        scheme = candidate;
        break;
      }
    }
    if (!scheme) {
      for (const mainWin of enumerateWindows("navigator:browser")) {
        const candidate =
          mainWin?.document?.documentElement?.getAttribute("data-color-scheme");
        if (candidate === "dark" || candidate === "light") {
          scheme = candidate;
          break;
        }
      }
    }
    if (!scheme) {
      try {
        const openerScheme = (
          window as any
        ).opener?.document?.documentElement?.getAttribute?.(
          "data-color-scheme",
        );
        if (openerScheme === "dark" || openerScheme === "light") {
          scheme = openerScheme;
        }
      } catch {
        // ignore
      }
    }
    if (scheme === "dark" || scheme === "light") {
      root.setAttribute("data-color-scheme", scheme);
      body.setAttribute("data-color-scheme", scheme);
      return;
    }
    const prefersDark = window.matchMedia?.(
      "(prefers-color-scheme: dark)",
    )?.matches;
    if (prefersDark) {
      root.setAttribute("data-color-scheme", "dark");
      body.setAttribute("data-color-scheme", "dark");
    }
  } catch {
    // 忽略
  }
}

function resolveInitialItemID(): number | null {
  // 优先 __ztrPendingItemID（存在性判断，支持 null=未关联条目），
  // 其次 dialog arguments 的 initialItemID
  const pendingOwner = window as any;
  if ("__ztrPendingItemID" in pendingOwner) {
    const pending = pendingOwner.__ztrPendingItemID;
    return typeof pending === "number" ? pending : null;
  }
  const args = (window as any).arguments?.[0];
  if (args && typeof args === "object" && "initialItemID" in args) {
    const value = (args as any).initialItemID;
    return typeof value === "number" ? value : null;
  }
  return null;
}

function showFatalError(message: string): void {
  const content = document.getElementById("ztr-window-content");
  if (!content) return;
  const err = el("div", "ztr-error");
  err.textContent = message;
  content.replaceChildren(err);
}

function itemTitle(itemID: number): string {
  try {
    const item = Zotero.Items.get(itemID);
    if (!item) return "";
    const t = item.getField("title");
    return t ? String(t) : "";
  } catch {
    return "";
  }
}

function summaryManager(): any {
  try {
    return (Zotero as any)[ADDON_INSTANCE]?.data?.summary ?? null;
  } catch {
    return null;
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

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

interface Group {
  itemID: number | null;
  count: number;
}

let groups: Group[] = [];
let currentTab: number | null | undefined = undefined; // undefined=未选择

/** init 完成信号（showItem 等待它，并发请求由 showChain 串行、最终落在最后一次） */
let resolveInitReady: () => void = () => undefined;
const initReadyPromise = new Promise<void>((resolve) => {
  resolveInitReady = resolve;
});
let showSeq = 0;
let showChain: Promise<void> = Promise.resolve();
/** 窗口已卸载标记：其后一切异步回调不得再写 DOM（unregister 时置位） */
let windowUnloaded = false;
/** loadItem 单调序号：快速切 tab 时旧请求过期 */
let loadSeq = 0;
/** reloadGroups 单调序号：与 loadItem 分开计数，互不误伤 */
let reloadSeq = 0;

/** 本窗口的单例控制器（身份引用，注销时只删自己那份） */
const historyController = {
  win: null as any,
  showItem: (itemID: number | null): Promise<void> => {
    if (windowUnloaded) return Promise.resolve();
    const seq = ++showSeq;
    const run = async (): Promise<void> => {
      try {
        (window as any).focus?.();
      } catch {
        // 聚焦失败不阻断切换
      }
      await initReadyPromise;
      if (windowUnloaded || seq !== showSeq) return; // 已卸载或被更新的请求取代
      await reloadGroups(itemID, true);
    };
    showChain = showChain.then(run, run);
    return showChain;
  },
};

function registerHistoryController(): void {
  try {
    historyController.win = window as any;
    const data = (Zotero as any)[ADDON_INSTANCE]?.data;
    if (data) {
      data.historyWindowController = historyController;
      if (data.historyWindowOpeningWindow === (window as any)) {
        delete data.historyWindowOpeningWindow;
      }
    }
  } catch {
    // 无插件实例时静默（窗口仍可独立使用）
  }
}

function unregisterHistoryController(): void {
  // 先置卸载标记并失效全部进行中的 load/reload/show，再取消总结
  windowUnloaded = true;
  loadSeq++;
  reloadSeq++;
  showSeq++;
  // 取消本窗口进行中的总结
  for (const token of activeSummaryTokens) {
    try {
      token.cancel();
    } catch {
      // 忽略
    }
  }
  activeSummaryTokens.clear();
  try {
    const data = (Zotero as any)[ADDON_INSTANCE]?.data;
    if (data?.historyWindowController === historyController) {
      delete data.historyWindowController;
    }
    if (data?.historyWindowOpeningWindow === (window as any)) {
      delete data.historyWindowOpeningWindow;
    }
  } catch {
    // 忽略
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

async function init(): Promise<void> {
  if (!bindZoteroGlobal()) {
    showFatalError("Zotero API unavailable in history window");
    return;
  }

  registerHistoryController();
  try {
    window.addEventListener("unload", unregisterHistoryController, {
      once: true,
    });
  } catch {
    // ignore
  }

  syncThemeFromMainWindow();
  initWindowL10n();

  const initialItemID = resolveInitialItemID();

  try {
    await Zotero.initializationPromise;
    await ensureHistoryTable();
  } catch (e) {
    if (windowUnloaded) return;
    showFatalError((e as Error).message);
    return;
  }
  if (windowUnloaded) return;

  document.title = str("ztr-history-window-title");
  const title = document.getElementById("ztr-window-title");
  if (title) title.textContent = str("ztr-history-window-title");

  const clearBtn = document.getElementById(
    "ztr-window-clear",
  ) as HTMLButtonElement | null;
  if (clearBtn) {
    clearBtn.textContent = "🗑";
    clearBtn.title = str("ztr-clear-item-history");
    clearBtn.addEventListener("click", async () => {
      if (currentTab === undefined) return;
      if (!window.confirm(str("ztr-clear-item-history-confirm"))) return;
      const clearedTab = currentTab;
      try {
        await deleteHistoryByItem(clearedTab);
      } catch {
        return;
      }
      if (windowUnloaded) return;
      // 非显式 reload：优先保留用户当前 tab（可能已在等待期间切走），
      // 当前组被删时由 reloadGroups 按既有规则选第一个分组，不跳回初始条目
      await reloadGroups(clearedTab);
    });
  }

  try {
    await reloadGroups(initialItemID);
  } catch (e) {
    if (windowUnloaded) return;
    showFatalError((e as Error).message);
  }
}

/** 重新加载分组 → 重建 tab 条；尽量保持当前 tab */
async function reloadGroups(
  initialItemID: number | null,
  explicit = false,
): Promise<void> {
  if (windowUnloaded) return;
  const seq = ++reloadSeq;
  const raw = await getHistoryItemGroups();
  if (windowUnloaded || seq !== reloadSeq) return; // 过期请求：不写 DOM、不覆盖 groups
  groups = raw.map((g) => ({ itemID: g.itemID, count: g.count }));

  // 选 tab 优先级：
  // 1) explicit（showItem 显式请求）→ 请求条目（单例复用时切到发起方条目）
  // 2) 非显式 reload（如清空本条后）→ 保留用户当前 tab（currentTab 还存在时）
  // 3) 首次加载（currentTab 未选择）→ initialItemID
  // 4) 以上都无 → 第一个分组；孤儿记录存在时「未关联」
  let target: number | null | undefined;
  if (groups.length === 0) {
    target = undefined;
  } else if (explicit && groups.some((g) => g.itemID === initialItemID)) {
    target = initialItemID;
  } else if (
    currentTab !== undefined &&
    groups.some((g) => g.itemID === currentTab)
  ) {
    target = currentTab;
  } else if (
    currentTab === undefined &&
    initialItemID != null &&
    groups.some((g) => g.itemID === initialItemID)
  ) {
    target = initialItemID;
  } else {
    const firstWithItem = groups.find((g) => g.itemID != null);
    target = firstWithItem?.itemID ?? groups[0].itemID;
  }

  if (windowUnloaded || seq !== reloadSeq) return;
  renderTabs(target);
  if (target === undefined) {
    renderEmpty();
  } else {
    await loadItem(target);
  }
}

// ---------------------------------------------------------------------------
// Tab 条
// ---------------------------------------------------------------------------

function renderTabs(active: number | null | undefined): void {
  const tabsBox = document.getElementById("ztr-window-tabs");
  if (!tabsBox) return;
  tabsBox.replaceChildren();

  for (const g of groups) {
    const tab = el("button", "ztr-window-tab");
    tab.type = "button";
    tab.dataset.itemID = g.itemID === null ? "__null__" : String(g.itemID);
    if (g.itemID === null) {
      // 孤儿记录（未关联条目）
      tab.textContent = str("ztr-unattached");
      tab.title = str("ztr-unattached");
    } else {
      const t = itemTitle(g.itemID);
      tab.textContent = t ? t : str("ztr-deleted-item");
      tab.title = `${tab.textContent}（${g.count}）`;
    }
    if (g.itemID === active) tab.classList.add("active");
    const id = g.itemID;
    tab.addEventListener("click", () => {
      void loadItem(id);
    });
    tabsBox.append(tab);
  }
}

// ---------------------------------------------------------------------------
// 内容区：当前 tab 的全量历史
// ---------------------------------------------------------------------------

function renderEmpty(): void {
  const content = document.getElementById("ztr-window-content");
  if (!content) return;
  const empty = el("div", "ztr-empty");
  empty.textContent = str("ztr-empty-history");
  content.replaceChildren(empty);
}

async function loadItem(itemID: number | null): Promise<void> {
  if (windowUnloaded) return;
  const seq = ++loadSeq;
  currentTab = itemID;
  // 高亮当前 tab（按 dataset.itemID 匹配）
  document
    .querySelectorAll<HTMLElement>(".ztr-window-tab")
    .forEach((t: HTMLElement) => {
      const key = itemID === null ? "__null__" : String(itemID);
      t.classList.toggle("active", t.dataset.itemID === key);
    });

  const content = document.getElementById("ztr-window-content");
  if (!content) return;

  let entries: HistoryEntry[] = [];
  let loadError: string | null = null;
  try {
    entries =
      itemID === null
        ? await getOrphanHistory(ALL_LIMIT)
        : await getHistoryByItem(itemID, ALL_LIMIT);
  } catch (e) {
    loadError = (e as Error).message;
  }
  // 已卸载/已切到别的 tab/有更新的 load 请求：丢弃，不写 DOM
  if (windowUnloaded || seq !== loadSeq || currentTab !== itemID) return;

  content.replaceChildren();
  if (loadError) {
    const err = el("div", "ztr-error");
    err.textContent = loadError;
    content.append(err);
    return;
  }
  if (entries.length === 0) {
    const empty = el("div", "ztr-empty");
    empty.textContent = str("ztr-empty-history");
    content.append(empty);
    return;
  }

  // 顶部：文章标题 + 条数
  const head = el("div", "ztr-window-item-head");
  const titleSpan = el("span");
  titleSpan.className = "ztr-window-item-title";
  titleSpan.textContent =
    itemID === null
      ? str("ztr-unattached")
      : itemTitle(itemID) || str("ztr-deleted-item");
  head.append(titleSpan);
  const countSpan = el("span", "ztr-muted");
  countSpan.textContent = `${entries.length}`;
  head.append(countSpan);
  content.append(head);

  const list = el("div", "ztr-history-list");
  const measurable: { preview: HTMLDivElement; toggle: HTMLButtonElement }[] =
    [];
  for (const entry of entries) {
    const { row, container, preview, toggle } = historyItem(entry);
    list.append(row, container);
    measurable.push({ preview, toggle });
  }
  content.append(list);
  for (const { preview, toggle } of measurable) {
    toggle.hidden = preview.scrollHeight <= preview.clientHeight;
  }
}

// ---------------------------------------------------------------------------
// 历史条目卡片（与侧栏同构；含内联总结容器）
// ---------------------------------------------------------------------------

function historyItem(entry: HistoryEntry): {
  row: HTMLDivElement;
  container: HTMLDivElement;
  preview: HTMLDivElement;
  toggle: HTMLButtonElement;
} {
  const row = el("div", "ztr-history-item");
  const head = el("div", "ztr-history-head");
  const time = el("span", "ztr-muted");
  time.textContent = formatTime(entry.createdAt);
  head.append(time);
  const engine = el("span", "ztr-badge ztr-badge-channel");
  engine.textContent = engineName(entry.engine);
  head.append(engine);
  const tools = el("span", "ztr-history-tools");
  const summarizeBtn = el("button", "ztr-icon-btn");
  summarizeBtn.textContent = "✨";
  summarizeBtn.title = str("ztr-summarize");
  summarizeBtn.addEventListener("click", () => {
    container.hidden = false;
    void runSummary(entry, container);
  });
  tools.append(summarizeBtn);
  const del = el("button", "ztr-icon-btn");
  del.textContent = "🗑";
  del.title = str("ztr-delete");
  del.addEventListener("click", async () => {
    await deleteHistory(entry.id);
    if (currentTab === undefined) return;
    void loadItem(currentTab);
  });
  tools.append(del);
  head.append(tools);
  row.append(head);

  const preview = el("div", "ztr-history-preview");
  renderContent(preview, entry.translatedText, { mode: "markdown" });
  row.append(preview);

  const toggle = el("button", "ztr-history-toggle");
  toggle.hidden = true;
  toggle.textContent = `${str("ztr-expand")} ▾`;
  toggle.addEventListener("click", () => {
    const expanded = row.classList.toggle("expanded");
    toggle.textContent =
      (expanded ? str("ztr-collapse") : str("ztr-expand")) +
      (expanded ? " ▴" : " ▾");
  });
  row.append(toggle);

  const container = el("div", "ztr-inline-summary");
  container.hidden = true;
  return { row, container, preview, toggle };
}

function engineName(id: string): string {
  return channelRegistry.get(id as any)?.name ?? id;
}

// ---------------------------------------------------------------------------
// 内联 AI 总结（与侧栏 runSummary 同构的简化版）
// ---------------------------------------------------------------------------

const runningTokens = new WeakMap<HTMLElement, CancelToken>();
/** 本窗口全部进行中的总结 token（unload 时统一取消） */
const activeSummaryTokens = new Set<CancelToken>();

async function runSummary(
  entry: HistoryEntry,
  container: HTMLElement,
): Promise<void> {
  if (windowUnloaded || !container.isConnected) return;
  const sm = summaryManager();
  if (!sm) return;
  if (!sm.hasAvailableLLM()) {
    window.alert(str("ztr-summary-no-llm"));
    return;
  }

  runningTokens.get(container)?.cancel();
  const token = createCancelToken();
  runningTokens.set(container, token);
  activeSummaryTokens.add(token);

  container.replaceChildren();
  const card = el("div", "ztr-card");
  const head = el("div", "ztr-card-status");
  const badge = el("span", "ztr-badge ztr-badge-processing");
  badge.textContent = str("ztr-summarizing");
  head.append(badge);
  card.append(head);

  const text = el("div", "ztr-result-text ztr-streaming");
  card.append(text);

  const actions = el("div", "ztr-card-actions");
  const hint = el("span", "ztr-muted");
  hint.hidden = true;
  const setHint = (msg: string) => {
    if (windowUnloaded || !container.isConnected) return;
    hint.textContent = msg;
    hint.hidden = false;
  };
  actions.append(hint);
  const cancelBtn = el("button", "ztr-btn");
  cancelBtn.textContent = str("ztr-cancel");
  cancelBtn.addEventListener("click", () => token.cancel());
  actions.append(cancelBtn);
  card.append(actions);
  container.append(card);

  try {
    const { text: result } = await sm.summarize(
      entry.translatedText,
      (delta: string) => {
        if (windowUnloaded || !container.isConnected) return;
        text.textContent += delta;
      },
      token,
    );
    if (windowUnloaded || !container.isConnected) return;
    badge.textContent = str("ztr-status-success");
    badge.className = "ztr-badge ztr-badge-success";
    text.classList.remove("ztr-streaming");
    finalizeMarkdownContent(text, result);
    cancelBtn.remove();

    const copyBtn = el("button", "ztr-btn");
    copyBtn.textContent = str("ztr-copy-summary");
    copyBtn.addEventListener("click", () => {
      copyText(result);
      setHint(str("ztr-summary-copied"));
    });
    actions.append(copyBtn);

    const saveBtn = el("button", "ztr-btn");
    saveBtn.textContent = str("ztr-save-summary");
    saveBtn.addEventListener("click", async () => {
      try {
        await sm.saveSummary(entry.id, result);
        setHint(str("ztr-summary-saved"));
      } catch {
        setHint(str("ztr-summary-save-fail"));
      }
    });
    actions.append(saveBtn);

    const noteBtn = el("button", "ztr-btn");
    noteBtn.textContent = str("ztr-save-note");
    if (entry.itemID == null) {
      noteBtn.disabled = true;
      noteBtn.title = str("ztr-no-note-item");
    } else {
      noteBtn.addEventListener("click", async () => {
        try {
          const note = await sm.saveNote(entry.itemID, result);
          setHint(note ? str("ztr-note-saved") : str("ztr-note-save-fail"));
        } catch {
          setHint(str("ztr-note-save-fail"));
        }
      });
    }
    actions.append(noteBtn);

    const regenBtn = el("button", "ztr-btn");
    regenBtn.textContent = str("ztr-regenerate");
    regenBtn.addEventListener("click", () => {
      void runSummary(entry, container);
    });
    actions.append(regenBtn);
  } catch (e) {
    if (windowUnloaded || !container.isConnected) return;
    if (e instanceof CancelError) {
      badge.textContent = str("ztr-status-cancelled");
    } else {
      badge.textContent = str("ztr-status-fail");
      const err = el("div", "ztr-error");
      err.textContent = (e as Error).message;
      card.append(err);
    }
  } finally {
    activeSummaryTokens.delete(token);
    if (runningTokens.get(container) === token) {
      runningTokens.delete(container);
    }
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

bindZoteroGlobal();
void init()
  .catch(() => undefined)
  .finally(() => resolveInitReady());
