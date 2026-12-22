import { expect } from "chai";
import {
  clearReaderWindowMappings,
  forgetReaderWindowMapping,
  forgetReaderWindowMappingForWindow,
  getReaderByTabID,
  getReaderForDocument,
  getReaderForNode,
  getReaderForWindow,
  getWindowForReader,
  getTabPresenceByPublicInfo,
  getSelectedTabID,
  getTabIDForNode,
  hasTabBar,
  listMainWindows,
  logicalItemID,
  listMappedWindows,
  noteReaderForWindow,
  findMainWindowForTabID,
  resolveReaderHostWindow,
  topWindowFrom,
  windowOwnsTabID,
  windowFromDocument,
  windowFromNode,
} from "../../src/modules/window-context";

/** 最小窗口 stub：top 指向自身；Zotero_Tabs 可选；document.hasFocus 可控 */
function fakeWindow(
  opts: {
    selectedID?: string;
    withTabs?: boolean;
    focused?: boolean;
    parentTop?: unknown;
  } = {},
): any {
  const win: any = {
    document: {
      hasFocus: () => opts.focused ?? false,
    },
  };
  win.top = opts.parentTop ?? win;
  if (opts.withTabs !== false) {
    win.Zotero_Tabs = { selectedID: opts.selectedID ?? "" };
  }
  return win;
}

function fakeDoc(win: any): any {
  return { defaultView: win };
}

/** chrome 窗口枚举 stub：Services.wm.getEnumerator(null) 依次返回 wins */
function installChromeWindows(wins: any[]): void {
  (globalThis as any).Services = {
    wm: {
      getEnumerator: () => {
        let index = 0;
        return {
          hasMoreElements: () => index < wins.length,
          getNext: () => wins[index++],
        };
      },
    },
  };
}

/** 给窗口 document 补 [data-tab-id] 归属 stub（无 querySelectorAll 时为空） */
function stubTabDOM(win: any, tabIDs: string[]): void {
  win.document.querySelectorAll = (selector: string) =>
    selector === "[data-tab-id]"
      ? tabIDs.map((tabID) => ({
          getAttribute: (name: string) =>
            name === "data-tab-id" ? tabID : null,
        }))
      : [];
}

/** 节点 stub：closest 按选择器返回带 data-tab-id 的祖先元素（可嵌套多层） */
function fakeNode(opts: {
  ownerWin?: any;
  itemDetailsTabID?: string | null;
  anyTabID?: string | null;
}): any {
  const elFor = (tabID: string | null | undefined) =>
    tabID === undefined
      ? null
      : {
          getAttribute: (name: string) =>
            name === "data-tab-id" ? tabID : null,
          dataset: { tabId: tabID ?? "" },
        };
  return {
    ownerDocument: opts.ownerWin ? fakeDoc(opts.ownerWin) : undefined,
    closest: (selector: string) => {
      if (selector === "item-details[data-tab-id]") {
        return elFor(opts.itemDetailsTabID);
      }
      if (selector === "[data-tab-id]") return elFor(opts.anyTabID);
      return null;
    },
  };
}

describe("window-context 窗口解析", function () {
  let savedZotero: unknown;
  let savedServices: unknown;
  let savedServicesCaptured = false;
  let savedCaptured = false;
  let readersByTab: Record<string, unknown>;

  beforeEach(function () {
    if (!savedCaptured) {
      savedZotero = (globalThis as any).Zotero;
      savedServices = (globalThis as any).Services;
      savedServicesCaptured = true;
      savedCaptured = true;
    }
    readersByTab = {};
    (globalThis as any).Zotero = {
      Reader: {
        getByTabID: (tabID: string) => readersByTab[tabID],
      },
      getMainWindows: () => [],
      Items: { get: () => undefined },
    };
  });

  afterEach(function () {
    clearReaderWindowMappings();
    if (savedZotero === undefined) {
      delete (globalThis as any).Zotero;
    } else {
      (globalThis as any).Zotero = savedZotero;
    }
    if (savedServicesCaptured) {
      if (savedServices === undefined) {
        delete (globalThis as any).Services;
      } else {
        (globalThis as any).Services = savedServices;
      }
    }
  });

  it("topWindowFrom：iframe 窗口归一化到顶层，空值返回 undefined", function () {
    const top = fakeWindow();
    const iframeWin = fakeWindow({ parentTop: top });
    expect(topWindowFrom(iframeWin)).to.equal(top);
    expect(topWindowFrom(top)).to.equal(top);
    expect(topWindowFrom(null)).to.equal(undefined);
    expect(topWindowFrom(undefined)).to.equal(undefined);
  });

  it("topWindowFrom：top 访问抛错时安全回退入参窗口", function () {
    const win: any = { document: {} };
    Object.defineProperty(win, "top", {
      get() {
        throw new Error("cross-origin");
      },
    });
    expect(topWindowFrom(win)).to.equal(win);
  });

  it("windowFromDocument / windowFromNode：从 iframe 文档与节点取顶层窗口", function () {
    const top = fakeWindow();
    const iframeWin = fakeWindow({ parentTop: top });
    expect(windowFromDocument(fakeDoc(iframeWin))).to.equal(top);
    expect(windowFromDocument(null)).to.equal(undefined);
    expect(windowFromDocument(undefined)).to.equal(undefined);
    const node = { ownerDocument: fakeDoc(iframeWin) };
    expect(windowFromNode(node as any)).to.equal(top);
    expect(windowFromNode(null)).to.equal(undefined);
  });

  it("windowFromDocument：优先 topChromeWindow，其次 browsingContext，再回退 top", function () {
    const wrongTop = fakeWindow();
    const chromeWin = fakeWindow();
    // 内容窗口（阅读器 iframe）自带 topChromeWindow，宿主窗口才是它；top 是干扰项
    const iframeWin: any = fakeWindow({ parentTop: wrongTop });
    iframeWin.topChromeWindow = chromeWin;
    expect(windowFromDocument(fakeDoc(iframeWin))).to.equal(chromeWin);

    const chromeWin2 = fakeWindow();
    const iframeWin2: any = fakeWindow({ parentTop: wrongTop });
    iframeWin2.browsingContext = { topChromeWindow: chromeWin2 };
    expect(windowFromDocument(fakeDoc(iframeWin2))).to.equal(chromeWin2);

    // wrappedJSObject 兼容：raw 上没有，wrapped 上才有
    const chromeWin3 = fakeWindow();
    const iframeWin3: any = fakeWindow({ parentTop: wrongTop });
    iframeWin3.wrappedJSObject = { topChromeWindow: chromeWin3 };
    expect(windowFromDocument(fakeDoc(iframeWin3))).to.equal(chromeWin3);

    const chromeWin4 = fakeWindow();
    const iframeWin4: any = fakeWindow({ parentTop: wrongTop });
    iframeWin4.wrappedJSObject = {
      browsingContext: { topChromeWindow: chromeWin4 },
    };
    expect(windowFromDocument(fakeDoc(iframeWin4))).to.equal(chromeWin4);

    // topChromeWindow 访问抛错时安全回退 top
    const iframeWin5: any = fakeWindow({ parentTop: wrongTop });
    Object.defineProperty(iframeWin5, "topChromeWindow", {
      get() {
        throw new Error("denied");
      },
    });
    expect(windowFromDocument(fakeDoc(iframeWin5))).to.equal(wrongTop);
  });

  it("clearReaderWindowMappings 同时清掉反向映射（getWindowForReader 不残留）", function () {
    const win = fakeWindow({ withTabs: false });
    const reader = { tabID: "", itemID: 77 };
    noteReaderForWindow(win, reader);
    clearReaderWindowMappings();
    expect(getReaderForWindow(win)).to.equal(undefined);
    expect(getWindowForReader(reader)).to.equal(undefined);
    // 反向映射已重建：重新 note 后正反向一致；clear 后旧反向不残留到新映射上
    const win2 = fakeWindow({ withTabs: false });
    noteReaderForWindow(win2, reader);
    expect(getReaderForWindow(win2)).to.equal(reader);
    expect(getWindowForReader(reader)).to.equal(win2);
  });

  it("主窗口（有 Zotero_Tabs）：只按当前选中 tab 解析 reader", function () {
    const reader = { tabID: "tab-r", itemID: 5 };
    readersByTab["tab-r"] = reader;
    const win = fakeWindow({ selectedID: "tab-r" });
    expect(hasTabBar(win)).to.equal(true);
    expect(getSelectedTabID(win)).to.equal("tab-r");
    expect(getReaderForWindow(win)).to.equal(reader);
    // 解析后已登记窗口映射（供反查），但切到非 reader 标签时绝不回退旧映射
    win.Zotero_Tabs.selectedID = "zotero-pane";
    expect(getReaderForWindow(win)).to.equal(undefined);
    expect(getReaderForDocument(fakeDoc(win))).to.equal(undefined);
  });

  it("主窗口选中空 tabID 时不解析到任何 reader", function () {
    const win = fakeWindow({ selectedID: "" });
    expect(getSelectedTabID(win)).to.equal(undefined);
    expect(getReaderForWindow(win)).to.equal(undefined);
  });

  it("无标签栏独立 reader 窗口：使用事件回填的窗口映射", function () {
    const reader = { tabID: "", itemID: 8 };
    const win = fakeWindow({ withTabs: false });
    expect(hasTabBar(win)).to.equal(false);
    expect(getReaderForWindow(win)).to.equal(undefined);
    noteReaderForWindow(win, reader);
    expect(getReaderForWindow(win)).to.equal(reader);
    // 经 iframe document / node 同样解析到该窗口的 reader
    const iframeWin = fakeWindow({ parentTop: win });
    expect(getReaderForDocument(fakeDoc(iframeWin))).to.equal(reader);
    expect(
      getReaderForNode({ ownerDocument: fakeDoc(iframeWin) } as any),
    ).to.equal(reader);
  });

  it("note/forget 清理：按 reader 与按窗口注销均生效", function () {
    const reader = { tabID: "", itemID: 8 };
    const win = fakeWindow({ withTabs: false });
    noteReaderForWindow(win, reader);
    forgetReaderWindowMapping(reader);
    expect(getReaderForWindow(win)).to.equal(undefined);

    noteReaderForWindow(win, reader);
    forgetReaderWindowMappingForWindow(win);
    expect(getReaderForWindow(win)).to.equal(undefined);

    // 空入参不抛错
    forgetReaderWindowMapping(undefined);
    forgetReaderWindowMappingForWindow(null);
    noteReaderForWindow(null, reader);
    noteReaderForWindow(win, null);
  });

  it("clearReaderWindowMappings 清空全部映射", function () {
    const win = fakeWindow({ withTabs: false });
    noteReaderForWindow(win, { tabID: "", itemID: 1 });
    clearReaderWindowMappings();
    expect(getReaderForWindow(win)).to.equal(undefined);
  });

  it("noteReaderForWindow：reader 从 A 窗迁到 B 窗后，A 不再映射该 reader", function () {
    const winA = fakeWindow({ withTabs: false });
    const winB = fakeWindow({ withTabs: false });
    const reader = { tabID: "", itemID: 31 };
    noteReaderForWindow(winA, reader);
    expect(getReaderForWindow(winA)).to.equal(reader);
    expect(getWindowForReader(reader)).to.equal(winA);

    noteReaderForWindow(winB, reader);
    expect(getReaderForWindow(winA)).to.equal(undefined);
    expect(listMappedWindows()).to.not.include(winA);
    expect(getReaderForWindow(winB)).to.equal(reader);
    expect(getWindowForReader(reader)).to.equal(winB);
  });

  it("noteReaderForWindow：同窗口 R1 换 R2 后，旧 R1 反向查询失效", function () {
    const win = fakeWindow({ withTabs: false });
    const reader1 = { tabID: "", itemID: 32 };
    const reader2 = { tabID: "", itemID: 33 };
    noteReaderForWindow(win, reader1);
    expect(getWindowForReader(reader1)).to.equal(win);

    noteReaderForWindow(win, reader2);
    expect(getWindowForReader(reader1)).to.equal(undefined);
    expect(getReaderForWindow(win)).to.equal(reader2);
    expect(getWindowForReader(reader2)).to.equal(win);
  });

  it("getReaderByTabID：无公开 API 或 API 抛错时返回 undefined（能力检测）", function () {
    (globalThis as any).Zotero = { Reader: {} };
    expect(getReaderByTabID("tab-x")).to.equal(undefined);
    (globalThis as any).Zotero = {
      Reader: {
        getByTabID: () => {
          throw new Error("boom");
        },
      },
    };
    expect(getReaderByTabID("tab-x")).to.equal(undefined);
    expect(getReaderByTabID("")).to.equal(undefined);
    expect(getReaderByTabID(null)).to.equal(undefined);
  });

  it("listMainWindows：无 API 时返回空数组，有 API 时透传", function () {
    (globalThis as any).Zotero = {};
    expect(listMainWindows()).to.deep.equal([]);
    const w1 = fakeWindow();
    const w2 = fakeWindow();
    (globalThis as any).Zotero = { getMainWindows: () => [w1, w2] };
    expect(listMainWindows()).to.deep.equal([w1, w2]);
  });

  it("Zotero_Tabs.getState() 返回项没有 id：窗口解析只依赖 selectedID，不读 getState 的 id", function () {
    // Zotero 11 真实 getState() 返回项只有 type/title/timeUnselected/
    // data?/pinned?/selected?，没有 id 字段。任何"按 getState().id 核查
    // tabID 是否存在"的模型都是错的（永远查不到）；窗口解析不得依赖它，
    // 标签存在/关闭判定走 Notifier 的 add/close 事件（见 reader.ts）。
    const reader = { tabID: "tab-live", itemID: 5 };
    readersByTab["tab-live"] = reader;
    const win = fakeWindow({ selectedID: "tab-live" });
    win.Zotero_Tabs.getState = () => [
      {
        type: "reader-unloaded",
        title: "Some Paper",
        timeUnselected: 123,
        selected: false,
      },
      {
        type: "reader",
        title: "Other Paper",
        timeUnselected: 456,
        selected: true,
      },
    ];
    expect(hasTabBar(win)).to.equal(true);
    expect(getSelectedTabID(win)).to.equal("tab-live");
    expect(getReaderForWindow(win)).to.equal(reader);
  });

  it("getTabPresenceByPublicInfo：任一窗口 getTabInfo 返回匹配 id → true（unload 重加）", function () {
    const otherWin = fakeWindow();
    otherWin.Zotero_Tabs.getTabInfo = () => ({});
    const win = fakeWindow();
    win.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-unloaded"
        ? { id: "tab-unloaded", type: "reader-unloaded" }
        : {};
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [otherWin, win, win],
    };
    expect(getTabPresenceByPublicInfo("tab-unloaded")).to.equal(true);
    // 全部窗口都不匹配 → false
    expect(getTabPresenceByPublicInfo("tab-gone")).to.equal(false);
  });

  it("getTabPresenceByPublicInfo：仅靠全局窗口（主窗口列表为空）也能检出存在", function () {
    const win = fakeWindow();
    win.Zotero_Tabs.getTabInfo = () => ({
      id: "tab-global",
      type: "reader-unloaded",
    });
    (globalThis as any).window = win;
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [],
    };
    try {
      expect(getTabPresenceByPublicInfo("tab-global")).to.equal(true);
    } finally {
      delete (globalThis as any).window;
    }
  });

  it("getTabPresenceByPublicInfo：所有窗口无 getTabInfo 时返回 undefined（能力缺失）", function () {
    const win = fakeWindow();
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [win],
    };
    expect(getTabPresenceByPublicInfo("tab-x")).to.equal(undefined);
    // 无任何窗口时同样 undefined，而不是 false
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [],
    };
    expect(getTabPresenceByPublicInfo("tab-x")).to.equal(undefined);
  });

  it("getTabPresenceByPublicInfo：getTabInfo 抛错安全跳过，不抛、仅抛错窗口返回 undefined", function () {
    const badWin = fakeWindow();
    badWin.Zotero_Tabs.getTabInfo = () => {
      throw new Error("boom");
    };
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [badWin],
    };
    expect(getTabPresenceByPublicInfo("tab-x")).to.equal(undefined);
    // 另有窗口成功调用并返回 {} → false（抛错窗口不阻断）
    const okWin = fakeWindow();
    okWin.Zotero_Tabs.getTabInfo = () => ({});
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [badWin, okWin],
    };
    expect(getTabPresenceByPublicInfo("tab-x")).to.equal(false);
  });

  it("getTabPresenceByPublicInfo：空 tabID 返回 undefined 且不调用 getTabInfo", function () {
    let calls = 0;
    const win = fakeWindow();
    win.Zotero_Tabs.getTabInfo = () => {
      calls++;
      return { id: "tab-live", type: "reader" };
    };
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [win],
    };
    expect(getTabPresenceByPublicInfo("")).to.equal(undefined);
    expect(getTabPresenceByPublicInfo(null)).to.equal(undefined);
    expect(calls).to.equal(0);
  });

  it("getTabIDForNode：优先 item-details 的 data-tab-id，其次任意祖先", function () {
    // 嵌套在 item-details 内的节点（closest 沿祖先命中）
    expect(
      getTabIDForNode(
        fakeNode({ itemDetailsTabID: "tab-A", anyTabID: "tab-A" }),
      ),
    ).to.equal("tab-A");
    // 无 item-details 祖先时回退 [data-tab-id]
    expect(
      getTabIDForNode(fakeNode({ itemDetailsTabID: null, anyTabID: "tab-C" })),
    ).to.equal("tab-C");
    // item-details 优先于外层 [data-tab-id]
    expect(
      getTabIDForNode(
        fakeNode({ itemDetailsTabID: "tab-inner", anyTabID: "tab-outer" }),
      ),
    ).to.equal("tab-inner");
  });

  it("getTabIDForNode：空值/无 closest/抛错时安全返回 undefined", function () {
    expect(getTabIDForNode(null)).to.equal(undefined);
    expect(getTabIDForNode(undefined)).to.equal(undefined);
    expect(getTabIDForNode({} as any)).to.equal(undefined);
    expect(
      getTabIDForNode(fakeNode({ itemDetailsTabID: null, anyTabID: null })),
    ).to.equal(undefined);
    expect(
      getTabIDForNode(fakeNode({ itemDetailsTabID: "", anyTabID: "" })),
    ).to.equal(undefined);
    const throwing: any = {
      closest: () => {
        throw new Error("boom");
      },
    };
    expect(getTabIDForNode(throwing)).to.equal(undefined);
  });

  it("getReaderForNode：节点属后台标签 A 时精确绑定 A，不串到窗口当前选中 B", function () {
    const readerA = { tabID: "tab-A", itemID: 1 };
    const readerB = { tabID: "tab-B", itemID: 2 };
    readersByTab["tab-A"] = readerA;
    readersByTab["tab-B"] = readerB;
    const win = fakeWindow({ selectedID: "tab-B" });
    const nodeA = fakeNode({
      ownerWin: win,
      itemDetailsTabID: "tab-A",
      anyTabID: "tab-A",
    });
    expect(getReaderForNode(nodeA)).to.equal(readerA);
    expect(getReaderForNode(nodeA)).to.not.equal(readerB);
  });

  it("getReaderForNode：所属标签 reader 未加载时返回 undefined，绝不回退当前选中标签", function () {
    const readerB = { tabID: "tab-B", itemID: 2 };
    readersByTab["tab-B"] = readerB;
    const win = fakeWindow({ selectedID: "tab-B" });
    const nodeA = fakeNode({
      ownerWin: win,
      itemDetailsTabID: "tab-A-lazy",
      anyTabID: "tab-A-lazy",
    });
    expect(getReaderForNode(nodeA)).to.equal(undefined);
  });

  it("getReaderForNode：节点无所属标签时才按窗口当前选中标签解析", function () {
    const readerB = { tabID: "tab-B", itemID: 2 };
    readersByTab["tab-B"] = readerB;
    const win = fakeWindow({ selectedID: "tab-B" });
    const bare = fakeNode({
      ownerWin: win,
      itemDetailsTabID: null,
      anyTabID: null,
    });
    expect(getReaderForNode(bare)).to.equal(readerB);
    // 无 closest 的旧 stub 节点同样走窗口路径
    expect(getReaderForNode({ ownerDocument: fakeDoc(win) } as any)).to.equal(
      readerB,
    );
    // 窗口选中 library 标签且节点无标签时仍返回 undefined
    win.Zotero_Tabs.selectedID = "zotero-pane";
    expect(getReaderForNode(bare)).to.equal(undefined);
  });

  it("logicalItemID：附件 ID 归一化为父条目 ID，异常时原样返回", function () {
    (globalThis as any).Zotero = {
      Items: {
        get: (id: number) =>
          id === 100
            ? { parentID: 55 }
            : id === 101
              ? { parentID: undefined }
              : null,
      },
    };
    expect(logicalItemID(100)).to.equal(55);
    expect(logicalItemID(101)).to.equal(101);
    expect(logicalItemID(999)).to.equal(999);
    expect(logicalItemID(null)).to.equal(null);
    expect(logicalItemID(undefined)).to.equal(null);
    (globalThis as any).Zotero = {
      Items: {
        get: () => {
          throw new Error("no items");
        },
      },
    };
    expect(logicalItemID(100)).to.equal(100);
  });

  it("windowOwnsTabID：getTabInfo 命中时以 info.id 为准，不看旧 selectedID/DOM", function () {
    const win = fakeWindow({ selectedID: "tab-other" });
    win.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-owned" ? { id: "tab-owned", type: "reader" } : {};
    stubTabDOM(win, ["tab-other"]);
    expect(windowOwnsTabID(win, "tab-owned")).to.equal(true);
    expect(windowOwnsTabID(win, "tab-other")).to.equal(false);
  });

  it("windowOwnsTabID：getTabInfo 返回 {} 或 null 时不被旧 selectedID/DOM 误判", function () {
    for (const info of [{}, null] as const) {
      const win = fakeWindow({ selectedID: "tab-stale" });
      win.Zotero_Tabs.getTabInfo = () => info;
      // 旧 selectedID 与公开 DOM 都声称拥有该 tab，但 API 已明确不拥有
      stubTabDOM(win, ["tab-stale"]);
      expect(windowOwnsTabID(win, "tab-stale")).to.equal(false);
    }
  });

  it("windowOwnsTabID：无 getTabInfo 时回退 selectedID 与公开 DOM", function () {
    const bySelected = fakeWindow({ selectedID: "tab-sel" });
    stubTabDOM(bySelected, []);
    expect(windowOwnsTabID(bySelected, "tab-sel")).to.equal(true);

    const byDOM = fakeWindow({ selectedID: "tab-other" });
    stubTabDOM(byDOM, ["tab-bg", "tab-other"]);
    expect(windowOwnsTabID(byDOM, "tab-bg")).to.equal(true);
    expect(windowOwnsTabID(byDOM, "tab-missing")).to.equal(false);

    expect(windowOwnsTabID(null, "tab-sel")).to.equal(false);
    expect(windowOwnsTabID(bySelected, "")).to.equal(false);
    expect(windowOwnsTabID(bySelected, null)).to.equal(false);
  });

  it("windowOwnsTabID：getTabInfo 抛错时回退 selectedID 与公开 DOM", function () {
    const win = fakeWindow({ selectedID: "tab-sel" });
    win.Zotero_Tabs.getTabInfo = () => {
      throw new Error("boom");
    };
    stubTabDOM(win, ["tab-dom"]);
    expect(windowOwnsTabID(win, "tab-sel")).to.equal(true);
    expect(windowOwnsTabID(win, "tab-dom")).to.equal(true);
    expect(windowOwnsTabID(win, "tab-other")).to.equal(false);
  });

  it("findMainWindowForTabID：多主窗口按 getTabInfo 精确命中，不取第一个", function () {
    const first = fakeWindow({ selectedID: "tab-target" });
    first.Zotero_Tabs.getTabInfo = () => ({});
    stubTabDOM(first, ["tab-target"]);
    const second = fakeWindow({ selectedID: "tab-second" });
    second.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-target" ? { id: "tab-target", type: "reader" } : {};
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [first, second],
    };
    expect(findMainWindowForTabID("tab-target")).to.equal(second);
    expect(findMainWindowForTabID("tab-absent")).to.equal(undefined);
    expect(findMainWindowForTabID("")).to.equal(undefined);
  });

  it("findMainWindowForTabID：主窗口列表为空时经 Services.wm 枚举带标签栏窗口", function () {
    const standalone = fakeWindow({ withTabs: false });
    const main = fakeWindow({ selectedID: "tab-chrome" });
    installChromeWindows([standalone, main]);
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [],
    };
    expect(findMainWindowForTabID("tab-chrome")).to.equal(main);
  });

  it("resolveReaderHostWindow：内容文档窗口无标签栏时按 reader.tabID 找正确主窗口且不串窗", function () {
    const winA = fakeWindow({ selectedID: "tab-A" });
    winA.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-A" ? { id: "tab-A", type: "reader" } : {};
    const winB = fakeWindow({ selectedID: "tab-B" });
    winB.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-B" ? { id: "tab-B", type: "reader" } : {};
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [winA, winB],
    };
    // 跨进程阅读器内容文档所在窗口无标签栏（无 topChromeWindow）
    const contentWin = fakeWindow({ withTabs: false });
    const doc = fakeDoc(contentWin);
    expect(
      resolveReaderHostWindow({ tabID: "tab-B", itemID: 2 }, doc),
    ).to.equal(winB);
    expect(
      resolveReaderHostWindow({ tabID: "tab-A", itemID: 1 }, doc),
    ).to.equal(winA);
  });

  it("resolveReaderHostWindow：Zotero 10 独立阅读器窗口按 win.reader 精确匹配", function () {
    const reader = { tabID: "", itemID: 42 };
    const otherReader = { tabID: "", itemID: 43 };
    const otherStandalone = fakeWindow({ withTabs: false });
    otherStandalone.reader = otherReader;
    const standalone = fakeWindow({ withTabs: false });
    standalone.reader = reader;
    installChromeWindows([otherStandalone, standalone]);
    expect(resolveReaderHostWindow(reader)).to.equal(standalone);
    expect(resolveReaderHostWindow(otherReader)).to.equal(otherStandalone);
  });

  it("resolveReaderHostWindow：无 win.reader 时仅唯一 #zotero-reader 独立窗口可回退认领", function () {
    const reader = { tabID: "", itemID: 44 };
    const withReaderEl = fakeWindow({ withTabs: false });
    withReaderEl.document.getElementById = (id: string) =>
      id === "zotero-reader" ? { id } : null;
    const withoutReaderEl = fakeWindow({ withTabs: false });
    withoutReaderEl.document.getElementById = () => null;
    installChromeWindows([withoutReaderEl, withReaderEl]);
    expect(resolveReaderHostWindow(reader)).to.equal(withReaderEl);

    // 两个窗口都含 #zotero-reader 时不任意认领
    const another = fakeWindow({ withTabs: false });
    another.document.getElementById = (id: string) =>
      id === "zotero-reader" ? { id } : null;
    installChromeWindows([withReaderEl, another]);
    expect(resolveReaderHostWindow(reader)).to.equal(undefined);
  });

  it("resolveReaderHostWindow：reader 换窗后优先按当前 tabID 解析新窗口，不用旧映射", function () {
    const reader = { tabID: "tab-new", itemID: 45 };
    const oldWin = fakeWindow({ selectedID: "tab-new" });
    oldWin.Zotero_Tabs.getTabInfo = () => ({});
    stubTabDOM(oldWin, ["tab-new"]);
    const newWin = fakeWindow({ selectedID: "tab-other" });
    newWin.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-new" ? { id: "tab-new", type: "reader" } : {};
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      getMainWindows: () => [oldWin, newWin],
    };
    noteReaderForWindow(oldWin, reader);
    expect(getWindowForReader(reader)).to.equal(oldWin);
    const contentWin = fakeWindow({ withTabs: false });
    expect(resolveReaderHostWindow(reader, fakeDoc(contentWin))).to.equal(
      newWin,
    );
  });
});
