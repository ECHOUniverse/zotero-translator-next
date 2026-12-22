/**
 * 窗口 / 阅读器解析适配层（Zotero 10 / 11 多窗口）。
 *
 * 原则：
 * - 一切从调用方手里的 Document / Window / Node 动态解析，禁止读取
 *   固定取主窗口列表第一项猜"当前窗口"。
 * - 优先能力检测（如 `Zotero.Reader.getByTabID`、`win.Zotero_Tabs` 是否存在），
 *   不做版本号分支；公开字段（`reader.tabID` / `reader.itemID`）优先，
 *   不依赖阅读器内部下划线命名的私有字段。
 * - Zotero 11 的多主窗口 / 无库视图窗口 / 标签跨窗口移动，解析结果随
 *   每次调用实时计算；跨窗移动时同一 reader 实例的 tabID 会变化，
 *   节点解析必须按节点所属标签的当前 tabID 精确定位（见 getReaderForNode），
 *   不能假设 tabID 不变，也不能在标签明确时回退到窗口当前选中标签。
 * - Zotero 10 的独立阅读器窗口没有 `Zotero_Tabs`，单靠选中标签查不到
 *   reader。此时用 Reader 的 `renderToolbar` 事件回填
 *   窗口到阅读器映射（见 noteReaderForWindow）作为回退。
 */

/** 适配层需要的最小阅读器形态（公开字段子集，不绑内部类型）。 */
export interface ReaderLike {
  /** 公开字段：标签 id；独立阅读器窗口可能为空字符串 / undefined */
  tabID?: string;
  /** 公开字段：附件条目 id */
  itemID?: number | null;
}

type WindowWithTabs = Window & {
  Zotero_Tabs?: {
    selectedID?: string;
    /**
     * 公开 API：按 tabID 取标签信息。标签已关闭时 `_getTab` 为空、返回
     * 空对象 `{}`；标签仍在（含后台 unload 后以同 id 重加为
     * `reader-unloaded`）时返回含 `id`/`type` 的信息。不依赖私有字段。
     */
    getTabInfo?: (
      tabID: string,
    ) => { id?: string; type?: string } | null | undefined;
  };
};

/** 窗口到最近一次在该窗口出现过的阅读器（键为顶层运行窗口） */
let readerByWindow = new WeakMap<object, ReaderLike>();
/** 阅读器到最近一次出现过的窗口（反查，便于注销时清理正向映射） */
let windowByReader = new WeakMap<object, Window>();
/** 已登记映射的顶层窗口（供"从全部窗口里找当前 reader"扫描；unload 时移除） */
const knownTopWindows = new Set<Window>();

/**
 * 安全取顶层运行窗口：Reader 事件里的 doc.defaultView 可能是阅读器
 * iframe，其 top 才是宿主主窗口 / Zotero 10 独立阅读器窗口。
 * 顶层窗口自身 top 为自身；跨域/异常时回退入参窗口（try/catch）。
 */
export function topWindowFrom(
  win: Window | null | undefined,
): Window | undefined {
  if (!win) return undefined;
  try {
    return (win.top as Window | null) ?? win;
  } catch {
    return win;
  }
}

/** 是否带标签栏的主窗口（能力检测：Zotero_Tabs 对象存在即视为有标签栏） */
export function hasTabBar(win: Window | null | undefined): boolean {
  const top = topWindowFrom(win);
  return Boolean(top && (top as WindowWithTabs).Zotero_Tabs);
}

interface ChromeWindowCarrier {
  topChromeWindow?: unknown;
  browsingContext?: { topChromeWindow?: unknown } | null;
  wrappedJSObject?: ChromeWindowCarrier | null;
}

/** 从窗口对象上安全取宿主 Chrome 窗口（raw 与 wrappedJSObject 均试，异常跳过） */
function chromeWindowFrom(win: unknown): Window | undefined {
  const carriers: unknown[] = [win];
  try {
    const wrapped = (win as ChromeWindowCarrier | null | undefined)
      ?.wrappedJSObject;
    if (wrapped) carriers.push(wrapped);
  } catch {
    // wrappedJSObject 访问异常时只试 raw 对象
  }
  for (const carrier of carriers) {
    try {
      const direct = (carrier as ChromeWindowCarrier)?.topChromeWindow;
      if (direct) return direct as Window;
    } catch {
      // 继续试下一条路径
    }
    try {
      const viaContext = (carrier as ChromeWindowCarrier)?.browsingContext
        ?.topChromeWindow;
      if (viaContext) return viaContext as Window;
    } catch {
      // 继续回退
    }
  }
  return undefined;
}

/**
 * 从 Document 取宿主窗口：优先内容窗口的 topChromeWindow /
 * browsingContext.topChromeWindow（含 wrappedJSObject），再回退 topWindowFrom。
 * 阅读器 iframe 的 top 本身也是宿主窗口形态，若误用 iframe/top 可能串窗，
 * 故 Chrome 窗口优先。
 */
export function windowFromDocument(
  doc: Document | null | undefined,
): Window | undefined {
  const view = doc?.defaultView ?? undefined;
  try {
    return chromeWindowFrom(view) ?? topWindowFrom(view);
  } catch {
    return topWindowFrom(view);
  }
}

/** 从任意 DOM 节点取其归属顶层窗口（区块的 body 元素即走此路） */
export function windowFromNode(
  node: Node | null | undefined,
): Window | undefined {
  return windowFromDocument(node?.ownerDocument ?? undefined);
}

/** 插件代码自身所在的全局窗口（仅作无显式窗口时的最后回退） */
export function getGlobalWindow(): Window | undefined {
  const win = (globalThis as { window?: Window }).window;
  return topWindowFrom(win ?? undefined);
}

/** 记录"该窗口出现过该阅读器"（由 Reader 事件回填，主要服务 Zotero 10 独立窗口） */
export function noteReaderForWindow(
  win: Window | null | undefined,
  reader: ReaderLike | null | undefined,
): void {
  if (!win || !reader) return;
  const top = topWindowFrom(win) ?? win;
  // 同窗口换新 reader：旧 reader 不再经本窗口反查到（正向映射即将被覆盖）
  const previousReader = readerByWindow.get(top);
  if (
    previousReader &&
    previousReader !== reader &&
    windowByReader.get(previousReader) === top
  ) {
    windowByReader.delete(previousReader);
  }
  // reader 迁到新窗口：旧窗口不再正向映射到同一 reader
  const previousWindow = windowByReader.get(reader);
  if (
    previousWindow &&
    previousWindow !== top &&
    readerByWindow.get(previousWindow) === reader
  ) {
    readerByWindow.delete(previousWindow);
    knownTopWindows.delete(previousWindow);
  }
  readerByWindow.set(top, reader);
  windowByReader.set(reader, top);
  knownTopWindows.add(top);
}

/** 取事件回填得到的窗口到阅读器映射（无映射返回 undefined） */
export function getMappedReaderForWindow(
  win: Window | null | undefined,
): ReaderLike | undefined {
  const top = topWindowFrom(win);
  return top ? readerByWindow.get(top) : undefined;
}

/** 取阅读器最近出现过的窗口 */
export function getWindowForReader(
  reader: ReaderLike | null | undefined,
): Window | undefined {
  return reader ? windowByReader.get(reader) : undefined;
}

/** 注销阅读器与窗口的映射（窗口关闭 / 阅读器销毁时调用，不影响按 itemID 的选区） */
export function forgetReaderWindowMapping(
  reader: ReaderLike | null | undefined,
): void {
  if (!reader) return;
  const win = windowByReader.get(reader);
  if (win && readerByWindow.get(win) === reader) {
    readerByWindow.delete(win);
    knownTopWindows.delete(win);
  }
  windowByReader.delete(reader);
}

/** 注销某顶层窗口的全部映射（窗口 unload 时调用） */
export function forgetReaderWindowMappingForWindow(
  win: Window | null | undefined,
): void {
  const top = topWindowFrom(win);
  if (!top) return;
  const reader = readerByWindow.get(top) as ReaderLike | undefined;
  readerByWindow.delete(top);
  knownTopWindows.delete(top);
  if (reader && windowByReader.get(reader) === top) {
    windowByReader.delete(reader);
  }
}

/** 清空全部窗口映射（插件 destroy 时调用） */
export function clearReaderWindowMappings(): void {
  // WeakMap 无法枚举删除，正向与反向都整表重建
  readerByWindow = new WeakMap<object, ReaderLike>();
  windowByReader = new WeakMap<object, Window>();
  knownTopWindows.clear();
}

/** 列出已登记映射的顶层窗口（扫描无显式目标的旧接口回退用） */
export function listMappedWindows(): Window[] {
  return [...knownTopWindows].filter((win) => {
    try {
      return !(win as Window & { closed?: boolean }).closed;
    } catch {
      return true;
    }
  });
}

/** 从窗口取当前选中标签 id；窗口没有标签栏（独立阅读器窗口）时 undefined */
export function getSelectedTabID(
  win: Window | null | undefined,
): string | undefined {
  const tabID = (win as WindowWithTabs | null | undefined)?.Zotero_Tabs
    ?.selectedID;
  return tabID ? tabID : undefined;
}

/**
 * 用公开 `Zotero_Tabs.getTabInfo(tabID)` 能力检测某标签是否仍存在于任一窗口。
 * 遍历全部主窗口（含插件自身所在全局窗口、已登记映射窗口，去重到顶层窗口），
 * 仅在窗口有 `getTabInfo` 函数时调用：
 * - 任一窗口返回 `info.id === tabID` → true（标签仍在，如后台 unload 重加）；
 * - 至少一个窗口成功调用该 API 且均无匹配（含真关闭时返回 `{}`）→ false；
 * - 全部窗口都不具备该 API（或该 API 全部抛错）→ undefined，交调用方降级处理。
 * 空 tabID 直接返回 undefined（真实实现会把空值当作当前选中标签，不得调用）。
 * 全程 try/catch，单个窗口失败不阻断其余窗口，也不读取私有字段。
 */
export function getTabPresenceByPublicInfo(
  tabID: string | null | undefined,
): boolean | undefined {
  if (!tabID) return undefined;
  const candidates = new Set<Window>();
  for (const win of listMainWindows()) {
    const top = topWindowFrom(win);
    if (top) candidates.add(top);
  }
  const globalWin = getGlobalWindow();
  if (globalWin) candidates.add(globalWin);
  for (const win of listMappedWindows()) candidates.add(win);
  let sawWorkingAPI = false;
  for (const win of candidates) {
    try {
      const tabs = (win as WindowWithTabs).Zotero_Tabs;
      const getTabInfo = tabs?.getTabInfo;
      if (typeof getTabInfo !== "function") continue;
      const info: { id?: string; type?: string } | null | undefined =
        getTabInfo.call(tabs, tabID);
      // 调用成功才算该窗口具备可用 API；抛错窗口不计入（见 catch）
      sawWorkingAPI = true;
      if (info?.id === tabID) return true;
    } catch {
      // 单个窗口的 getTabInfo 抛错时跳过，不据此判定标签不存在
    }
  }
  return sawWorkingAPI ? false : undefined;
}

/** 按 tabID 取阅读器实例（能力检测：旧版本无此 API 时返回 undefined） */
export function getReaderByTabID(
  tabID: string | null | undefined,
): ReaderLike | undefined {
  if (!tabID) return undefined;
  const byTabID = (
    Zotero.Reader as unknown as {
      getByTabID?: (id: string) => ReaderLike | undefined;
    }
  ).getByTabID;
  if (typeof byTabID !== "function") return undefined;
  try {
    return byTabID.call(Zotero.Reader, tabID);
  } catch {
    return undefined;
  }
}

/** 列出全部主窗口（能力检测；不取首个，调用方按 Document/Window 自行匹配） */
export function listMainWindows(): Window[] {
  const getMainWindows = (
    Zotero as unknown as { getMainWindows?: () => Window[] }
  ).getMainWindows;
  if (typeof getMainWindows !== "function") return [];
  try {
    return getMainWindows.call(Zotero) ?? [];
  } catch {
    return [];
  }
}

/** 枚举全部 chrome 窗口（window-mediator 能力检测；不可用时返回空数组） */
function listAllChromeWindows(): Window[] {
  const out: Window[] = [];
  const pushUsable = (win: unknown): void => {
    try {
      if (win && !(win as { closed?: boolean }).closed) {
        out.push(win as Window);
      }
    } catch {
      // 忽略单个不可用窗口
    }
  };
  try {
    const wm = (globalThis as { Services?: { wm?: unknown } }).Services?.wm as
      | { getEnumerator?: (type: string | null) => unknown }
      | undefined;
    const enumerator = wm?.getEnumerator?.(null) as
      | { hasMoreElements?: () => boolean; getNext?: () => unknown }
      | undefined;
    if (enumerator) {
      while (enumerator.hasMoreElements?.()) pushUsable(enumerator.getNext?.());
      return out;
    }
  } catch {
    // 继续尝试 Cc 回退
  }
  try {
    const CcAny = (globalThis as { Cc?: Record<string, unknown> }).Cc;
    const CiAny = (globalThis as { Ci?: { nsIWindowMediator?: unknown } }).Ci;
    if (CcAny && CiAny?.nsIWindowMediator) {
      const wm = (
        CcAny["@mozilla.org/appshell/window-mediator;1"] as {
          getService?: (i: unknown) => unknown;
        }
      )?.getService?.(CiAny.nsIWindowMediator) as
        | { getEnumerator?: (type: string | null) => unknown }
        | undefined;
      const enumerator = wm?.getEnumerator?.(null) as
        | { hasMoreElements?: () => boolean; getNext?: () => unknown }
        | undefined;
      while (enumerator?.hasMoreElements?.()) {
        pushUsable(enumerator.getNext?.());
      }
    }
  } catch {
    // 无枚举能力时返回已收集结果
  }
  return out;
}

/**
 * 公开能力判断某窗口的标签栏是否拥有该 tabID：
 * 优先 `Zotero_Tabs.getTabInfo(tabID)` 返回的 id 精确相等（标签已关闭时
 * Zotero 返回 `{}`，不会误判），其次 selectedID，最后公开 DOM 的
 * `[data-tab-id]` 归属（后台标签的 item-details 也带 data-tab-id）。
 */
export function windowOwnsTabID(
  win: Window | null | undefined,
  tabID: string | null | undefined,
): boolean {
  if (!win || !tabID) return false;
  const top = topWindowFrom(win) ?? win;
  try {
    const tabs = (top as WindowWithTabs).Zotero_Tabs;
    if (!tabs) return false;
    if (typeof tabs.getTabInfo === "function") {
      try {
        const info = tabs.getTabInfo(tabID);
        return info?.id === tabID;
      } catch {
        // getTabInfo 调用失败时继续走公开回退判据
      }
    }
    if (tabs.selectedID === tabID) return true;
  } catch {
    // 继续尝试公开 DOM 判据
  }
  try {
    const doc = (top as Window & { document?: Document }).document;
    const nodes = doc?.querySelectorAll?.("[data-tab-id]") as
      | Iterable<Element>
      | undefined;
    for (const node of Array.from(nodes ?? [])) {
      if (node.getAttribute("data-tab-id") === tabID) return true;
    }
  } catch {
    // DOM 不可访问时按不匹配处理
  }
  return false;
}

/**
 * 按 reader 的公开 tabID 定位所属主窗口（Zotero 11 多主窗口、无库视图窗口、
 * 独立阅读器主窗口均由 Zotero.getMainWindows() 暴露；能力不全时兜底扫描
 * chrome 窗口中的带标签栏窗口）。找不到返回 undefined。
 */
export function findMainWindowForTabID(
  tabID: string | null | undefined,
): Window | undefined {
  if (!tabID) return undefined;
  for (const win of listMainWindows()) {
    const top = topWindowFrom(win);
    if (top && windowOwnsTabID(top, tabID)) return top;
  }
  for (const win of listAllChromeWindows()) {
    if (!hasTabBar(win)) continue;
    if (windowOwnsTabID(win, tabID)) return win;
  }
  return undefined;
}

/**
 * Zotero 10 独立阅读器窗口（无 Zotero_Tabs、windowtype="zotero:reader"）：
 * 阅读器窗口自身带 `reader` 实例引用，优先按该引用精确匹配；
 * 否则仅在恰有一个无标签栏且含 `#zotero-reader` 的窗口时认领。
 */
function findStandaloneReaderWindow(
  reader: ReaderLike | null | undefined,
): Window | undefined {
  if (!reader) return undefined;
  const windows = listAllChromeWindows().filter((win) => !hasTabBar(win));
  const direct = windows.filter((win) => {
    try {
      return (win as unknown as { reader?: ReaderLike }).reader === reader;
    } catch {
      return false;
    }
  });
  if (direct.length === 1) return direct[0];
  const domMatched = windows.filter((win) => {
    try {
      return Boolean(
        (win as Window & { document?: Document }).document?.getElementById(
          "zotero-reader",
        ),
      );
    } catch {
      return false;
    }
  });
  return domMatched.length === 1 ? domMatched[0] : undefined;
}

/**
 * 从 Reader 事件解析宿主窗口：
 * 1) 文档所在窗口本身带标签栏（同进程/已解析到 chrome 窗口）；
 * 2) Zotero 11 跨进程阅读器内容窗口无法拿到 topChromeWindow：按 reader.tabID
 *    在各主窗口中精确查找（含多主窗口/无库视图窗口/reader-only 主窗口）；
 * 3) 已登记映射；
 * 4) Zotero 10 独立阅读器窗口按窗口的 reader 引用或唯一 #zotero-reader 匹配；
 * 5) 最后才回退文档窗口（测试桩/旧形态）。
 */
export function resolveReaderHostWindow(
  reader: ReaderLike | null | undefined,
  doc?: Document | null,
): Window | undefined {
  const docWindow = windowFromDocument(doc);
  if (docWindow && hasTabBar(docWindow)) return docWindow;
  const tabID = reader?.tabID;
  if (tabID) {
    const byTab = findMainWindowForTabID(tabID);
    if (byTab) return byTab;
  }
  const mapped = getWindowForReader(reader);
  if (mapped && hasTabBar(mapped)) return mapped;
  const standalone = findStandaloneReaderWindow(reader);
  if (standalone) return standalone;
  return mapped ?? docWindow;
}

/**
 * 解析某窗口当前应归属的阅读器：
 * 1. 有标签栏（Zotero_Tabs 存在）的主窗口只按当前选中标签解析；
 *    选中图书馆/非 reader 标签时返回 undefined，绝不回退旧映射
 *    （该窗口可能映射着已切走的旧 reader）。
 * 2. 无标签栏的 Zotero 10 独立阅读器窗口使用事件回填映射。
 */
export function getReaderForWindow(
  win: Window | null | undefined,
): ReaderLike | undefined {
  if (!win) return undefined;
  const top = topWindowFrom(win) ?? win;
  if (hasTabBar(top)) {
    const byTab = getReaderByTabID(getSelectedTabID(top));
    if (byTab) noteReaderForWindow(top, byTab);
    return byTab;
  }
  return getMappedReaderForWindow(top);
}

/**
 * 无显式窗口时从全部窗口里寻找"当前选中确实是 reader"的窗口：
 * 先扫全部主窗口（按各自选中标签），再扫已登记映射的独立窗口
 * （优先有焦点的）。找不到返回 undefined，绝不固定取第一个窗口。
 */
export function findCurrentReaderWindow():
  | { win: Window; reader: ReaderLike }
  | undefined {
  const candidates = listMainWindows();
  const globalWin = getGlobalWindow();
  if (globalWin && !candidates.includes(globalWin)) candidates.push(globalWin);
  const readerWindows: { win: Window; reader: ReaderLike }[] = [];
  for (const win of candidates) {
    const top = topWindowFrom(win);
    if (!top || !hasTabBar(top)) continue;
    const reader = getReaderByTabID(getSelectedTabID(top));
    if (reader) readerWindows.push({ win: top, reader });
  }
  if (readerWindows.length === 1) return readerWindows[0];
  if (readerWindows.length > 1) {
    const focused = readerWindows.find((entry) => {
      try {
        return Boolean(
          (entry.win.document as Document | undefined)?.hasFocus?.(),
        );
      } catch {
        return false;
      }
    });
    if (focused) return focused;
    const globalTop = globalWin ? topWindowFrom(globalWin) : undefined;
    const own = globalTop
      ? readerWindows.find((entry) => entry.win === globalTop)
      : undefined;
    if (own) return own;
    // 多个阅读器窗口且无焦点信息：交给上层已选上下文回退，不任意指定
    return undefined;
  }
  const standalone: { win: Window; reader: ReaderLike }[] = [];
  for (const win of listMappedWindows()) {
    if (hasTabBar(win)) continue;
    const reader = getMappedReaderForWindow(win);
    if (reader) standalone.push({ win, reader });
  }
  const focused = standalone.find((entry) => {
    try {
      return Boolean(
        (entry.win.document as Document | undefined)?.hasFocus?.(),
      );
    } catch {
      return false;
    }
  });
  if (focused) return focused;
  return standalone.length === 1 ? standalone[0] : undefined;
}

/** 从 Document 解析其窗口的当前阅读器（弹层等 Reader 事件入口用） */
export function getReaderForDocument(
  doc: Document | null | undefined,
): ReaderLike | undefined {
  return getReaderForWindow(windowFromDocument(doc));
}

/**
 * 取 DOM 节点所属的阅读器标签 id：优先节点所在的
 * `item-details[data-tab-id]`（阅读器区块在该元素内渲染），
 * 没有时回退到任意祖先的 `[data-tab-id]`。空值 / 无 closest / 异常均
 * 返回 undefined，不抛错。
 */
export function getTabIDForNode(
  node: Node | null | undefined,
): string | undefined {
  try {
    const closest = (
      node as
        | {
            closest?: (selector: string) => Element | null;
          }
        | null
        | undefined
    )?.closest;
    if (!node || typeof closest !== "function") return undefined;
    // 空属性的元素（属性选择器本不应命中）不算命中，继续尝试下一选择器
    for (const selector of ["item-details[data-tab-id]", "[data-tab-id]"]) {
      const el = closest.call(node, selector);
      if (!el) continue;
      const attr =
        typeof el.getAttribute === "function"
          ? el.getAttribute("data-tab-id")
          : null;
      const value = attr ?? (el as HTMLElement).dataset?.tabId ?? null;
      if (value) return value;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 从 DOM 节点解析其归属窗口的当前阅读器（区块 body 等入口用） */
export function getReaderForNode(
  node: Node | null | undefined,
): ReaderLike | undefined {
  // 节点在哪个标签内就认哪个标签：后台标签的区块绝不能串到窗口当前选中的标签，
  // 该标签的 reader 尚未加载时返回 undefined，不回退。
  const tabID = getTabIDForNode(node);
  if (tabID) return getReaderByTabID(tabID);
  return getReaderForWindow(windowFromNode(node));
}

/**
 * 是否为主窗口（带标签栏）。独立阅读器窗口与偏好窗口无标签栏，返回 false。
 * 能力检测而非窗口类名/URL 猜测。
 */
export function isMainWindow(
  win: Window | null | undefined,
): win is Window & { Zotero_Tabs: NonNullable<WindowWithTabs["Zotero_Tabs"]> } {
  return hasTabBar(win);
}

/**
 * 附件条目 id 到逻辑条目（父条目）id。
 *
 * 阅读器 reader.itemID 是附件 id，而阅读器标签中区块上下文的 itemID 是
 * 父条目（Zotero 会提升附件为 parentItem）。任务若直接落附件 id，与区块
 * ctx.itemID 不一致：条目隔离渲染 / 历史按文章查询都会错位（表现为翻译
 * 成功但卡片不显示、历史区为空）。统一在此归一化。
 */
export function logicalItemID(
  readerItemID: number | null | undefined,
): number | null {
  if (readerItemID == null) return null;
  try {
    const item = Zotero.Items.get(readerItemID);
    if (!item) return readerItemID;
    const parentID = item.parentID;
    return typeof parentID === "number" ? parentID : readerItemID;
  } catch {
    return readerItemID;
  }
}
