/**
 * 打开阅读器并等到 translator-reader 区块可见。
 * 布局回归、多窗口与划选测试共用同一份内嵌 PDF，避免各用例复制附件流程。
 *
 * 只用公开 API：
 * - `Zotero.Reader.open()` 返回值与公开的 `Zotero.Reader.getByTabID(tabID)`；
 * - `Zotero.Reader.registerEventListener("renderToolbar", ...)` 事件捕获
 *   reader 与其顶层窗口（独立阅读器窗口场景），用完同引用注销；
 * - 阅读器公开方法 `setContextPaneOpen?.()` / `setSidebarOpen?.()`、
 *   `Zotero_Tabs.select` / 公开 `Zotero_Tabs.close(ids)`（`ids` 可为单个
 *   id 或 id 数组，见 zotero-types 的 `close(ids: string | string[])`）、
 *   公开 DOM 属性操作展开上下文窗格。
 * 不读取阅读器私有数组，也不点击阅读器内部 iframe 控件。
 */

/** 当前可见的阅读器区块（阅读器 tab 的 context pane 中 hidden=false 的那个） */
export function visibleReaderSection(win: any): HTMLElement | null {
  return (
    (Array.from(win.document.querySelectorAll("item-pane-custom-section")).find(
      (s: any) =>
        !(s as HTMLElement).hidden &&
        String(s.getAttribute("data-pane") ?? "").includes("translator-reader"),
    ) as HTMLElement | undefined) ?? null
  );
}

/** 全部存活浏览器窗口（window-mediator 枚举；不可用时回退主窗口列表） */
export function allBrowserWindows(): any[] {
  try {
    const CcAny = (globalThis as any).Cc;
    const CiAny = (globalThis as any).Ci;
    if (CcAny && CiAny) {
      const wm = CcAny["@mozilla.org/appshell/window-mediator;1"].getService(
        CiAny.nsIWindowMediator,
      );
      const enumerator = wm.getEnumerator(null);
      const out: any[] = [];
      while (enumerator.hasMoreElements()) out.push(enumerator.getNext());
      return out.filter((w: any) => w && !w.closed);
    }
  } catch {
    // 回退到公开主窗口列表
  }
  try {
    return (((Zotero as any).getMainWindows?.() ?? []) as any[]).filter(
      (w: any) => w && !w.closed,
    );
  } catch {
    return [];
  }
}

/** 历史对话框窗口计数（窗口名 ztr-history 或 URL 含 history.xhtml） */
export function countHistoryWindows(): number {
  return allBrowserWindows().filter((w: any) => {
    try {
      const href = String(w.location?.href ?? "");
      return w.name === "ztr-history" || href.includes("history.xhtml");
    } catch {
      return false;
    }
  }).length;
}

/**
 * 显式选择目标主窗口（集成测试入口）：
 * 优先调用方传入的窗口，其次焦点窗口、全局窗口、唯一候选窗口。
 * 多窗口且无焦点信息时调用方必须显式传 preferred，本函数不替调用方猜测。
 */
export function pickMainWindow(preferred?: any): any {
  const wins = (((Zotero as any).getMainWindows?.() ?? []) as any[]).filter(
    (w: any) => w && !w.closed,
  );
  if (
    preferred &&
    !preferred.closed &&
    (wins.includes(preferred) ||
      preferred.ZoteroPane ||
      (preferred.document && preferred.Zotero_Tabs))
  ) {
    return preferred;
  }
  const withPane = wins.filter((w: any) => w?.ZoteroPane);
  const focused = withPane.find((w: any) => {
    try {
      return Boolean(w.document?.hasFocus?.());
    } catch {
      return false;
    }
  });
  if (focused) return focused;
  const globalWin = (globalThis as any).window;
  if (globalWin && withPane.includes(globalWin)) return globalWin;
  if (withPane.length === 1) return withPane[0];
  if (withPane.length > 1) {
    throw new Error(
      "存在多个主窗口且无法确定焦点窗口，请向 pickMainWindow 显式传入目标窗口",
    );
  }
  // 无 ZoteroPane 的候选不算确定主窗口：多窗口/无能力场景不回退到 wins[0] 猜测
  return withPane[0] ?? null;
}

/**
 * 带原因地跳过当前用例：本仓库 Mocha 的 `Context.skip()` 不接受消息参数，
 * 故先把可诊断原因写入日志并附到当前用例对象，再调用原生 skip()。
 */
export function skipWithReason(ctx: any, reason: string): never {
  try {
    console.warn(`[skip] ${reason}`);
  } catch {
    // 日志不可用时仍走原生 skip
  }
  try {
    const testObj = ctx?.test ?? ctx?.currentTest;
    if (testObj) testObj.skipReason = reason;
  } catch {
    // 忽略（仅诊断信息）
  }
  ctx.skip();
  throw new Error(`skipWithReason 未能跳过用例: ${reason}`);
}

/** 取窗口的 Zotero_Tabs 公开对象（无标签栏窗口为 undefined） */
function tabsOf(win: any): any {
  return win?.Zotero_Tabs ?? undefined;
}

/**
 * 公开能力取标签状态：`Zotero_Tabs.getState()` 返回项只有
 * type/title/timeUnselected/data?/pinned?/selected?，没有 id（真实
 * Zotero 11 源码约 847-870 行），故本函数只供读取选中项 type 等
 * 无 id 信息，不可据此定位标签；其次兼容 `ZoteroPane.getState().tabs`
 * （同样不可假设含 id）。两者都不可用时返回空数组。
 */
export function getTabState(win: any): any[] {
  const tabs = tabsOf(win);
  try {
    const state = tabs?.getState?.();
    if (Array.isArray(state)) return state;
  } catch {
    // 继续尝试 ZoteroPane.getState()
  }
  try {
    const paneState = win?.ZoteroPane?.getState?.();
    if (Array.isArray(paneState?.tabs)) return paneState.tabs;
  } catch {
    // 无公开状态能力时返回空数组，由调用方明确失败
  }
  return [];
}

/** 公开判断一条标签信息是否为 library 标签：type/subType 为 "library"，或 type 为 "library-unloaded"（getTabInfo 原样返回未加载 library 标签的 type；getState 则已把 *-unloaded 归一为基础 type） */
export function isLibraryTabInfo(tab: any): boolean {
  return (
    tab?.type === "library" ||
    tab?.type === "library-unloaded" ||
    tab?.subType === "library"
  );
}

/**
 * 从公开 DOM 枚举标签 id：标签栏 `#tab-bar-container .tab[data-id]`
 * （源码约 1665、1913 行的公开选择器），必要时兼容
 * `#tabs-deck > tab-content[id]`（tab-content 的 id 即标签 id，见源码
 * `getTabContent` / `add` 约 559、999 行）。只枚举 id，不在此判断类型。
 */
function enumeratePublicTabIDs(win: any): string[] {
  const doc = win?.document;
  if (!doc) return [];
  const ids = new Set<string>();
  try {
    for (const el of doc.querySelectorAll("#tab-bar-container .tab[data-id]")) {
      const id = el.getAttribute?.("data-id");
      if (id) ids.add(String(id));
    }
  } catch {
    // 继续尝试 tab-content 枚举
  }
  try {
    for (const el of doc.querySelectorAll("#tabs-deck > tab-content[id]")) {
      const id = el.getAttribute?.("id") ?? (el as HTMLElement).id;
      if (id) ids.add(String(id));
    }
  } catch {
    // 无公开 DOM 标签栏时返回已枚举到的 id（可能为空）
  }
  return [...ids];
}

/**
 * 用公开 API 判断某个标签 id 是否为 library 标签（仅公开 API，
 * 兼容 Zotero 10/11）：
 * 1. 若公开 `tabs.isLibraryTab(id)` 存在（Zotero 11），用它判断；
 * 2. 未命中时若公开 `tabs.getTabInfo(id)` 存在（Zotero 10 约 1333 行、
 *    Zotero 11 约 2124 行；Zotero 10 无 isLibraryTab），调用并判断返回
 *    条目（含 id/type/subType）的 type/subType 为 library（兼容
 *    "library" / "library-unloaded"）；标签不存在时返回 {}，不命中。
 */
function publicTabIsLibrary(tabs: any, id: string): boolean {
  try {
    if (typeof tabs?.isLibraryTab === "function" && tabs.isLibraryTab(id)) {
      return true;
    }
  } catch {
    // 继续尝试 getTabInfo
  }
  try {
    if (typeof tabs?.getTabInfo === "function") {
      const info = tabs.getTabInfo(id);
      if (
        info &&
        (!info.id || String(info.id) === id) &&
        isLibraryTabInfo(info)
      ) {
        return true;
      }
    }
  } catch {
    // 无公开 getTabInfo 判据时不命中
  }
  return false;
}

/**
 * 按公开 API/DOM 定位 library 标签 id（绝不从 getState 项取 id，
 * 也不读取私有字段）：
 * 1. 当前选中的 `selectedID` 能被公开判据（selectedIsLibrary 字段 /
 *    isLibraryTab(selectedID) / getTabInfo(selectedID) / selectedType /
 *    getState 选中项 type）
 *    认定为 library 时直接返回 selectedID；
 * 2. 否则用公开 DOM 枚举全部标签 id，再逐个用公开
 *    `tabs.isLibraryTab(id)`（Zotero 11）判断，未命中时再用公开
 *    `tabs.getTabInfo(id)`（Zotero 10/11）判断，首个命中即返回。
 * 找不到可靠定位时返回 null（Zotero 11 的 library tab 不固定叫某个硬编码 id）。
 */
export function findLibraryTabID(win: any): string | null {
  const tabs = tabsOf(win);
  if (!tabs) return null;
  const selectedID =
    typeof tabs.selectedID === "string" && tabs.selectedID
      ? tabs.selectedID
      : null;
  if (selectedID && selectedIsLibrary(win) === true) {
    return selectedID;
  }
  if (selectedID && publicTabIsLibrary(tabs, selectedID)) {
    return selectedID;
  }
  if (selectedID && tabs.selectedType === "library") {
    return selectedID;
  }
  if (
    typeof tabs.isLibraryTab === "function" ||
    typeof tabs.getTabInfo === "function"
  ) {
    for (const id of enumeratePublicTabIDs(win)) {
      if (publicTabIsLibrary(tabs, id)) return id;
    }
  }
  return null;
}

/** library 标签引用：created 为 true 时是本测试新建的标签，清理时应关闭 */
export type LibraryTabRef = { id: string; created: boolean };

/**
 * 优先用公开 `Zotero_Tabs.addLibraryTab({...}={})` 新建真实 library 标签
 * 并以其返回值 id 定位；无该能力（或新建未回传可用 id）时回退到
 * `findLibraryTabID` 定位的现有 library 标签（Zotero 10 兼容）。
 * 两者都不可用时返回 null，由调用方带明确原因 skip。
 * created=false 的现有主 library 标签绝不能在清理时被关闭。
 */
export function createOrFindLibraryTab(win: any): LibraryTabRef | null {
  const tabs = tabsOf(win);
  if (typeof tabs?.addLibraryTab === "function") {
    try {
      const returned = tabs.addLibraryTab({});
      if (typeof returned === "string" && returned) {
        return { id: returned, created: true };
      }
      // 兼容未回传 id 的形态：仅当新选中标签可被公开判据认定为 library 才算新建成功
      if (
        typeof tabs.selectedID === "string" &&
        tabs.selectedID &&
        selectedIsLibrary(win) === true
      ) {
        return { id: String(tabs.selectedID), created: true };
      }
    } catch {
      // 新建失败时回退到定位现有 library 标签
    }
  }
  const existing = findLibraryTabID(win);
  return existing ? { id: existing, created: false } : null;
}

/**
 * 选中 library 标签并返回其真实 id；无法按公开能力定位时抛明确错误，
 * 由调用方决定断言失败或带原因 skip。绝不硬编码 library 标签 id。
 */
export function selectLibraryTab(win: any): string {
  const libTabID = findLibraryTabID(win);
  if (!libTabID) {
    const tabs = tabsOf(win);
    throw new Error(
      "无法按公开 API/DOM 定位 library tab（selectedID 的公开判据 selectedIsLibrary/isLibraryTab/getTabInfo/selectedType 及对公开 DOM 枚举 id 逐个 isLibraryTab/getTabInfo 均未命中 library；注意 getState() 返回项不含 id），" +
        `Zotero_Tabs keys: ${tabs ? Object.keys(tabs).slice(0, 20).join(",") : "无"}`,
    );
  }
  const tabs = tabsOf(win);
  if (typeof tabs?.select !== "function") {
    throw new Error("当前窗口无公开 Zotero_Tabs.select，无法选择 library tab");
  }
  tabs.select(libTabID);
  return libTabID;
}

/**
 * 公开判据判断当前选中标签是否为 library：
 * 依次 `selectedIsLibrary` 字段（若为布尔）→ `isLibraryTab(selectedID)`
 * （若公开存在）→ `getTabInfo(selectedID)`（若公开存在，Zotero 10/11；
 * 返回条目 type/subType 判 library，空 {} 不算）→ `selectedType`
 * → `getState()` 选中项 type。
 * 无任何公开判据时返回 undefined。注意 getState 项无 id，本函数只读其 type。
 */
export function selectedIsLibrary(win: any): boolean | undefined {
  const tabs = tabsOf(win);
  if (!tabs) return undefined;
  try {
    if (typeof tabs.selectedIsLibrary === "boolean") {
      return tabs.selectedIsLibrary;
    }
  } catch {
    // 继续尝试其它公开判据
  }
  try {
    if (typeof tabs.isLibraryTab === "function" && tabs.selectedID) {
      return Boolean(tabs.isLibraryTab(tabs.selectedID));
    }
  } catch {
    // 继续尝试 selectedType
  }
  try {
    if (typeof tabs.getTabInfo === "function" && tabs.selectedID) {
      const info = tabs.getTabInfo(tabs.selectedID);
      if (
        info &&
        (!info.id || String(info.id) === tabs.selectedID) &&
        typeof info.type === "string"
      ) {
        return isLibraryTabInfo(info);
      }
    }
  } catch {
    // 继续尝试 selectedType
  }
  if (typeof tabs.selectedType === "string" && tabs.selectedType) {
    return tabs.selectedType === "library";
  }
  const selected = getTabState(win).find((t: any) => t?.selected);
  if (selected) return isLibraryTabInfo(selected);
  return undefined;
}

/**
 * 用公开 `Zotero_Tabs.close(ids)` 关闭标签（ids 传数组，兼容签名
 * `close(ids: string | string[])`）；返回是否已调用公开 close。
 * 不存在公开 close 时返回 false，由调用方回退 reader.close()/window.close()。
 */
export function dismissTabByID(win: any, tabID: string): boolean {
  const tabs = tabsOf(win);
  if (!tabID || typeof tabs?.close !== "function") return false;
  try {
    tabs.close([tabID]);
    return true;
  } catch {
    try {
      tabs.close(tabID);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 按 reader 定位其 translator 区块，支持两种 UI 形态：
 * 1. 主窗口标签形态：`item-pane-custom-section[data-pane*=translator-reader]`，
 *    按所属 `item-details[data-tab-id]` 匹配 reader.tabID（暂时 hidden 也返回，
 *    是否可见由调用方用 isSectionVisible 判断）；有 tabID 时匹配不到精确返回
 *    null，绝不回退到第一个/可见区块（后台标签会串台）。
 *    无 tabID（独立窗口）时按独立面板或首个可见区块处理。
 * 2. Zotero 10 独立阅读器窗口形态：`#ztr-standalone-reader-panel`
 *    或其内的 `#ztr-reader-section`。
 */
export function sectionForReader(win: any, reader: any): HTMLElement | null {
  const doc = win?.document;
  if (!doc) return null;
  const standalonePanel = doc.querySelector(
    "#ztr-standalone-reader-panel",
  ) as HTMLElement | null;
  if (standalonePanel) return standalonePanel;
  const readerSectionRoot = doc.querySelector(
    "#ztr-reader-section",
  ) as HTMLElement | null;
  const standalone =
    readerSectionRoot && !readerSectionRoot.closest("item-pane-custom-section")
      ? readerSectionRoot
      : null;
  if (standalone) return standalone;
  const sections = Array.from(
    doc.querySelectorAll("item-pane-custom-section"),
  ) as HTMLElement[];
  const readerSections = sections.filter((s) =>
    String(s.getAttribute("data-pane") ?? "").includes("translator-reader"),
  );
  if (reader?.tabID) {
    const matched = readerSections.find((s) => {
      const owner = s.closest("[data-tab-id]");
      return owner?.getAttribute("data-tab-id") === reader.tabID;
    });
    return matched ?? null;
  }
  return readerSections.find((s) => !s.hidden) ?? null;
}

/** 区块是否当前可见（公开 DOM：hidden 属性 / checkVisibility） */
export function isSectionVisible(section: HTMLElement | null): boolean {
  if (!section) return false;
  try {
    const doc = section.ownerDocument;
    const win = doc?.defaultView as any;
    const selectedID = win?.Zotero_Tabs?.selectedID;
    if (selectedID) {
      const owner = section.closest("[data-tab-id]");
      const ownerTabID = owner?.getAttribute?.("data-tab-id");
      if (ownerTabID && ownerTabID !== selectedID) return false;
    }
  } catch {
    // 继续走布局可见性判断
  }
  try {
    if (typeof section.checkVisibility === "function") {
      return section.checkVisibility();
    }
  } catch {
    // 继续走 hidden 判断
  }
  return !section.hidden && !section.closest("[hidden]");
}

/**
 * 等待标签内容加载完成（使用公开 getLoadPromise；能力缺失时立即返回）。
 * unload -> select 重建路径上该 promise 可能永不 resolve，故加有限超时：
 * 超时后静默返回，交给后续 DOM/reader 轮询判定，不无限卡住。
 */
export async function waitForTabLoad(
  win: any,
  tabID: string | null | undefined,
  timeoutMs = 5000,
): Promise<void> {
  if (!win || !tabID) return;
  try {
    const promise = win.Zotero_Tabs?.getLoadPromise?.(tabID);
    if (!promise) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve(promise).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    // 无 getLoadPromise 或标签已经加载时由后续 DOM 轮询判定
  }
}

function sectionReady(section: HTMLElement | null): boolean {
  if (!section?.querySelector(".ztr-toolbar")) return false;
  // 独立窗口面板没有标签页 hidden 语义，渲染出工具栏即就绪；
  // 主窗口标签区块须当前可见才算就绪（后台标签区块存在但不可见）。
  const doc = section.ownerDocument;
  const standalone = doc.querySelector("#ztr-standalone-reader-panel");
  return standalone ? true : isSectionVisible(section);
}

export type OpenReaderOptions = {
  /**
   * 仅用于「加载已存在的未加载 tab」这一合法 Reader.open 用途（官方语义：
   * tabID 选项是加载已存在的未加载 tab，不能传任意新造 tabID）。
   * 新开标签（双开同文献等）禁止传本字段，应传 allowDuplicate + window，
   * 再断言实际得到两个不同 reader/tabID。
   */
  tabID?: string;
  /** 允许同一附件重复打开（同文献双标签用例） */
  allowDuplicate?: boolean;
  /**
   * 在新窗口打开：Zotero 11 是只有 reader tab 的主窗口，
   * Zotero 10 是独立 ReaderWindow。按实际窗口形态分支，不按版本号硬编码。
   */
  openInWindow?: boolean;
  /**
   * 显式目标主窗口（多窗口时必传，避免取第一个窗口的假设）：
   * Zotero 11 多窗口时 Reader.open 必须显式传 `window: ownerWindow`，
   * 本 helper 会把它放进 open 的 options。
   */
  window?: any;
  /** 等待区块渲染的总超时（ms），默认 60000 */
  timeoutMs?: number;
};

/** 公开能力判断窗口的标签栏是否拥有该 tabID（getTabInfo → selectedID → DOM） */
function windowOwnsTabID(win: any, tabID: string): boolean {
  if (!win || !tabID) return false;
  const top = (() => {
    try {
      return win.top ?? win;
    } catch {
      return win;
    }
  })();
  try {
    const tabs = top.Zotero_Tabs;
    if (!tabs) return false;
    if (tabs && typeof tabs.getTabInfo === "function") {
      try {
        const info = tabs.getTabInfo(tabID);
        return info?.id === tabID;
      } catch {
        // getTabInfo 调用失败时继续走公开回退判据
      }
    }
    if (tabs?.selectedID === tabID) return true;
  } catch {
    // 继续尝试 DOM 判据
  }
  try {
    for (const node of Array.from(
      top.document?.querySelectorAll?.("[data-tab-id]") ?? [],
    )) {
      if ((node as Element).getAttribute("data-tab-id") === tabID) return true;
    }
  } catch {
    // 忽略
  }
  return false;
}

/** Zotero 10 独立阅读器窗口（无 Zotero_Tabs，含 #zotero-reader 或窗口级 reader 引用） */
function isStandaloneReaderWindow(win: any): boolean {
  if (!win || win.closed) return false;
  try {
    if (win.Zotero_Tabs) return false;
    if (win.reader) return true;
    return Boolean(win.document?.getElementById?.("zotero-reader"));
  } catch {
    return false;
  }
}

/**
 * 按公开信息定位 reader 的宿主窗口（不依赖阅读器内容窗口的 top/topChromeWindow：
 * Zotero 11 跨进程内容窗口拿不到 chrome 窗口）：
 * 1) reader.tabID 所在的主窗口（getTabInfo/selectedID/DOM [data-tab-id]）；
 * 2) Zotero 10 独立阅读器窗口（窗口级 reader 引用或 #zotero-reader）；
 * 3) 明确显式传入且拥有该 tabID 的 preferred 窗口。
 */
function findWindowForReader(reader: any, preferred?: any): any {
  if (!reader) {
    if (preferred) return preferred;
    return null;
  }
  const tabID: string | undefined = reader.tabID || undefined;
  if (tabID) {
    const candidates = [
      ...(((Zotero as any).getMainWindows?.() ?? []) as any[]),
      ...allBrowserWindows(),
    ];
    for (const win of candidates) {
      if (win && !win.closed && windowOwnsTabID(win, tabID)) return win;
    }
  }
  const all = allBrowserWindows();
  for (const win of all) {
    if (!win || win.closed) continue;
    try {
      if ((win as any).reader === reader) return win;
    } catch {
      // 忽略
    }
  }
  const standalone = all.filter(isStandaloneReaderWindow);
  if (standalone.length === 1) return standalone[0];
  if (
    preferred &&
    !preferred.closed &&
    (!tabID || windowOwnsTabID(preferred, tabID))
  ) {
    return preferred;
  }
  return null;
}

/** 用公开能力展开阅读器上下文窗格/侧栏并选中目标标签（无公开方法时仅做公开 DOM 操作） */
export async function expandReaderUI(win: any, reader: any): Promise<void> {
  try {
    if (reader?.tabID && typeof win?.Zotero_Tabs?.select === "function") {
      win.Zotero_Tabs.select(reader.tabID);
    }
  } catch {
    // 忽略（测试环境 UI 辅助操作）
  }
  // Zotero 上下文窗格（右侧栏）由窗口级 ZoteroContextPane.collapsed 控制；
  // reader.setContextPaneOpen 是阅读器内部侧栏，不是这里要展开的区块容器。
  try {
    if (win?.ZoteroContextPane) {
      if (win.ZoteroContextPane.collapsed) {
        win.ZoteroContextPane.collapsed = false;
      }
    }
  } catch {
    // 继续尝试 DOM 兜底
  }
  try {
    const doc = win?.document;
    doc?.getElementById("zotero-context-pane")?.removeAttribute("collapsed");
    doc
      ?.getElementById("zotero-context-pane-inner")
      ?.removeAttribute("collapsed");
    const splitter = doc?.getElementById("zotero-context-splitter");
    if (splitter && splitter.getAttribute("state") === "collapsed") {
      splitter.setAttribute("state", "open");
    }
  } catch {
    // 忽略（测试环境 UI 辅助操作）
  }
  for (const method of ["setContextPaneOpen", "setSidebarOpen"] as const) {
    try {
      if (typeof reader?.[method] === "function") reader[method](true);
    } catch {
      // 忽略单个公开方法的失败，继续尝试其他展开方式
    }
  }
  try {
    if (reader?.tabID && win?.document) {
      const itemDetails = win.document.querySelector(
        `item-details[data-tab-id="${reader.tabID}"]`,
      );
      if (itemDetails) {
        itemDetails.removeAttribute("collapsed");
        itemDetails
          .closest("context-pane, item-pane")
          ?.removeAttribute("collapsed");
        if (typeof itemDetails.render === "function") {
          await itemDetails.render();
        }
      }
    }
  } catch {
    // 忽略（测试环境 UI 辅助操作）
  }
}

/** 创建测试条目并导入内嵌 PDF 附件，返回 parent 与 attachment */
export async function createTestAttachment(
  title = `ZTR Reader ${Date.now()}`,
): Promise<{ parent: any; attachment: any }> {
  const pdfBytes = Uint8Array.from(atob(TEST_PDF_BASE64), (c) =>
    c.charCodeAt(0),
  );
  const pdfPath = PathUtils.join(
    PathUtils.tempDir,
    `ztr-reader-${Date.now()}.pdf`,
  );
  await IOUtils.write(pdfPath, pdfBytes);
  const parent = new Zotero.Item("journalArticle");
  parent.setField("title", title);
  await parent.saveTx();
  const attachment = await Zotero.Attachments.importFromFile({
    file: pdfPath,
    parentItemID: parent.id,
  });
  if (!attachment?.id) {
    throw new Error("附件创建失败");
  }
  return { parent, attachment };
}

type ToolbarCapture = { reader: any };

/**
 * 为已创建的附件打开阅读器并等到其所属窗口的插件区块渲染。
 * 解析顺序：renderToolbar 事件捕获（同附件取最近一次）→ open() 返回值 →
 * 期望 tabID 的 getByTabID → 目标窗口当前选中标签的 getByTabID。
 * 目标窗口顺序：renderToolbar 事件顶层窗口 → 显式传入窗口 →
 * 按 tabID 在各主窗口中定位 → openInWindow 时的新窗口。
 */
export async function openReaderForAttachment(
  win: any,
  attachment: any,
  options: OpenReaderOptions = {},
): Promise<{ reader: any; section: HTMLElement; window: any }> {
  const { tabID, allowDuplicate, openInWindow } = options;
  const timeoutMs = options.timeoutMs ?? 60000;
  const beforeWindows = new Set<any>(allBrowserWindows());
  const captures: ToolbarCapture[] = [];
  const onRenderToolbar = (event: any) => {
    if (event?.reader) {
      captures.push({ reader: event.reader });
    }
  };
  let watching = false;
  try {
    (Zotero.Reader as any).registerEventListener?.(
      "renderToolbar",
      onRenderToolbar,
    );
    watching = true;
  } catch {
    watching = false;
  }

  try {
    const preferredWin = options.window ?? win ?? null;
    let opened: any;
    // Zotero 11 多窗口必须显式传 window: ownerWindow；新开标签不传自造 tabID
    // （tabID 仅用于加载已存在的未加载 tab，见 OpenReaderOptions.tabID 说明）。
    const openOptions: Record<string, any> = {
      allowDuplicate: allowDuplicate ?? false,
      openInWindow: openInWindow ?? false,
    };
    if (preferredWin) openOptions.window = preferredWin;
    if (tabID) openOptions.tabID = tabID;
    try {
      opened = await (Zotero.Reader as any).open(
        attachment.id,
        undefined,
        openOptions,
      );
    } catch (firstError) {
      if (!tabID) throw firstError;
      // 仅当带 tabID（加载已存在未加载 tab）的尝试失败时，去掉 tabID 重试一次，
      // 仍显式保留 window/allowDuplicate/openInWindow，绝不静默退回无窗口打开。
      const retryOptions: Record<string, any> = {
        allowDuplicate: allowDuplicate ?? false,
        openInWindow: openInWindow ?? false,
      };
      if (preferredWin) retryOptions.window = preferredWin;
      opened = await (Zotero.Reader as any).open(
        attachment.id,
        undefined,
        retryOptions,
      );
    }
    const getByTabID =
      typeof (Zotero.Reader as any).getByTabID === "function"
        ? (id: string) => (Zotero.Reader as any).getByTabID(id)
        : null;

    const deadline = Date.now() + timeoutMs;
    let reader: any = null;
    let targetWin: any = null;
    let lastExpandAt = 0;
    while (Date.now() < deadline) {
      const matchingCaptures = captures.filter(
        (c) => c.reader?.itemID === attachment.id,
      );
      const latestCapture =
        matchingCaptures[matchingCaptures.length - 1] ??
        captures.find((c) => c.reader === opened);
      // open() 的返回值若为对象，具有最高确定性（双开时能区分具体实例）；
      // 其次才是本次事件捕获、期望 tabID、目标窗口选中标签。
      const candidates: any[] = [];
      if (opened && typeof opened === "object") candidates.push(opened);
      if (latestCapture?.reader) candidates.push(latestCapture.reader);
      if (tabID && getByTabID) candidates.push(getByTabID(tabID));
      const selectedTabID =
        (preferredWin?.Zotero_Tabs?.selectedID as string | undefined) ??
        (targetWin?.Zotero_Tabs?.selectedID as string | undefined);
      if (selectedTabID && getByTabID)
        candidates.push(getByTabID(selectedTabID));
      // 严格校验：候选必须 === open() 返回值，或 itemID === 目标附件 id；
      // 「只要对象有 tabID 就接受」会误收其他文献/其他标签的 reader，必须禁止。
      // 期望 tabID（加载已存在 tab）时还必须与之精确相等。
      reader =
        candidates.find(
          (r: any) =>
            r &&
            (r === opened || r.itemID === attachment.id) &&
            (!tabID || r.tabID === tabID),
        ) ?? null;

      targetWin =
        findWindowForReader(reader ?? latestCapture?.reader, preferredWin) ??
        (openInWindow
          ? (allBrowserWindows().find(
              (w: any) =>
                !beforeWindows.has(w) &&
                w &&
                !w.closed &&
                (Boolean(w.Zotero_Tabs) || isStandaloneReaderWindow(w)),
            ) ?? null)
          : null) ??
        preferredWin ??
        pickMainWindow();

      if (reader && targetWin) {
        if (Date.now() - lastExpandAt > 2500) {
          lastExpandAt = Date.now();
          await expandReaderUI(targetWin, reader);
        }
        const section = sectionForReader(targetWin, reader);
        if (sectionReady(section)) {
          return { reader, section: section as HTMLElement, window: targetWin };
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(
      `阅读器区块未在超时内渲染: reader=${Boolean(reader)} tabID=${String(
        reader?.tabID ?? "",
      )} targetHasTabs=${Boolean(targetWin?.Zotero_Tabs)} captures=${captures.length}`,
    );
  } finally {
    if (watching) {
      try {
        (Zotero.Reader as any).unregisterEventListener?.(
          "renderToolbar",
          onRenderToolbar,
        );
      } catch {
        // 忽略（清理）
      }
    }
  }
}

export async function openTestReader(
  win: any,
  title = `ZTR Reader ${Date.now()}`,
  options: OpenReaderOptions = {},
): Promise<{
  reader: any;
  parent: any;
  attachment: any;
  section: HTMLElement;
  window: any;
}> {
  const targetWin = options.window ?? pickMainWindow(win);
  const { parent, attachment } = await createTestAttachment(title);
  const opened = await openReaderForAttachment(targetWin, attachment, {
    ...options,
    window: targetWin,
  });
  return {
    reader: opened.reader,
    parent,
    attachment,
    section: opened.section,
    window: opened.window,
  };
}

/**
 * 关闭阅读器标签或独立窗口（能力检测）：
 * 优先公开 `Zotero_Tabs.close([tabID])`，其次 reader.close()，
 * 最后独立窗口自身的 close()（不在有标签栏主窗口上误关窗口）。
 * 返回是否成功发起关闭动作。
 */
export function closeReaderTab(win: any, reader: any): boolean {
  if (!reader && !win) return false;
  try {
    if (reader?.tabID && dismissTabByID(win, reader.tabID)) {
      return true;
    }
  } catch {
    // 继续尝试其他关闭方式
  }
  try {
    if (typeof reader?.close === "function") {
      reader.close();
      return true;
    }
  } catch {
    // 继续尝试其他关闭方式
  }
  try {
    // 无标签栏的独立阅读器窗口：关闭窗口本身（不在有标签栏的主窗口上误关）
    if (win && !win.Zotero_Tabs && typeof win.close === "function") {
      win.close();
      return true;
    }
  } catch {
    // 忽略（测试环境不稳定的 UI 辅助操作）
  }
  return false;
}

/** 测试用 PDF（reportlab 生成，含 3 行英文文本），base64 内嵌避免 node 依赖 */
export const TEST_PDF_BASE64 =
  "JVBERi0xLjMKJZOMi54gUmVwb3J0TGFiIEdlbmVyYXRlZCBQREYgZG9jdW1lbnQgKG9wZW5zb3VyY2UpCjEgMCBvYmoKPDwKL0YxIDIgMCBSCj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9OYW1lIC9GMSAvU3VidHlwZSAvVHlwZTEgL1R5cGUgL0ZvbnQKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL0NvbnRlbnRzIDcgMCBSIC9NZWRpYUJveCBbIDAgMCA1OTUuMjc1NiA4NDEuODg5OCBdIC9QYXJlbnQgNiAwIFIgL1Jlc291cmNlcyA8PAovRm9udCAxIDAgUiAvUHJvY1NldCBbIC9QREYgL1RleHQgL0ltYWdlQiAvSW1hZ2VDIC9JbWFnZUkgXQo+PiAvUm90YXRlIDAgL1RyYW5zIDw8Cgo+PiAKICAvVHlwZSAvUGFnZQo+PgplbmRvYmoKNCAwIG9iago8PAovUGFnZU1vZGUgL1VzZU5vbmUgL1BhZ2VzIDYgMCBSIC9UeXBlIC9DYXRhbG9nCj4+CmVuZG9iago1IDAgb2JqCjw8Ci9BdXRob3IgKGFub255bW91cykgL0NyZWF0aW9uRGF0ZSAoRDoyMDI2MDgxMzE3MDcwMyswOCcwMCcpIC9DcmVhdG9yIChhbm9ueW1vdXMpIC9LZXl3b3JkcyAoKSAvTW9kRGF0ZSAoRDoyMDI2MDgxMzE3MDcwMyswOCcwMCcpIC9Qcm9kdWNlciAoUmVwb3J0TGFiIFBERiBMaWJyYXJ5IC0gXChvcGVuc291cmNlXCkpIAogIC9TdWJqZWN0ICh1bnNwZWNpZmllZCkgL1RpdGxlICh1bnRpdGxlZCkgL1RyYXBwZWQgL0ZhbHNlCj4+CmVuZG9iago2IDAgb2JqCjw8Ci9Db3VudCAxIC9LaWRzIFsgMyAwIFIgXSAvVHlwZSAvUGFnZXMKPj4KZW5kb2JqCjcgMCBvYmoKPDwKL0ZpbHRlciBbIC9BU0NJSTg1RGVjb2RlIC9GbGF0ZURlY29kZSBdIC9MZW5ndGggMjUwCj4+CnN0cmVhbQpHYXMzLF8vQCtEJGpQV086W29PW0tOTmo8aixDP1ojQiZUKzZMJUg5KUwkPStmMCk4R20nJFJjcm9KY15sKkVbPGEnPylsSjtxT2tdN0YsIzxcVl9tJnBCMGw0OEomV0lZbFpGOicnKldxRVo4MUhLZGFWNmBPOk9qLGM7PDI3VVI7ZDtobTIsOWAySHElTioscEEnX05nZEc/WzUwclJrZlFZYjY8OlolL1xTMmZMNzojbVkjanU9ai4+UHNyQzQ0IUNTZ2MiaGZWPCFNVUcwSlY8N1s7TSQ7LzgsSkEtMTUxcSVgWyNMbE1oLU44RkRhVFxyLz5KQ34+ZW5kc3RyZWFtCmVuZG9iagp4cmVmCjAgOAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwNjEgMDAwMDAgbiAKMDAwMDAwMDA5MiAwMDAwMCBuIAowMDAwMDAwMTk5IDAwMDAwIG4gCjAwMDAwMDA0MDIgMDAwMDAgbiAKMDAwMDAwMDQ3MCAwMDAwMCBuIAowMDAwMDAwNzMxIDAwMDAwIG4gCjAwMDAwMDA3OTAgMDAwMDAgbiAKdHJhaWxlcgo8PAovSUQgCls8N2E3MjA3MzdiMzU5YzQ1NWNiMWJlZTgyY2Y2ZjBlMzM+PDdhNzIwNzM3YjM1OWM0NTVjYjFiZWU4MmNmNmYwZTMzPl0KJSBSZXBvcnRMYWIgZ2VuZXJhdGVkIFBERiBkb2N1bWVudCAtLSBkaWdlc3QgKG9wZW5zb3VyY2UpCgovSW5mbyA1IDAgUgovUm9vdCA0IDAgUgovU2l6ZSA4Cj4+CnN0YXJ0eHJlZgoxMTMwCiUlRU9GCg==";
