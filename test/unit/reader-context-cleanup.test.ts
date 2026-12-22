import { expect } from "chai";
import { ReaderModule } from "../../src/modules/reader";
import { ReaderContextStore } from "../../src/modules/reader-context";
import {
  clearReaderWindowMappings,
  getWindowForReader,
  noteReaderForWindow,
} from "../../src/modules/window-context";

const PREFIX = "extensions.zotero.zotero-translator-next.";

function fakeWindow(withTabs: boolean): any {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const win: any = {
    document: { hasFocus: () => false },
    _listeners: listeners,
    addEventListener: (type: string, handler: (e: unknown) => void) => {
      (listeners[type] ??= []).push(handler);
    },
    removeEventListener: (type: string, handler: (e: unknown) => void) => {
      const list = listeners[type] ?? [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
  };
  win.top = win;
  if (withTabs) win.Zotero_Tabs = { selectedID: "tab-other" };
  return win;
}

function fireUnload(win: any): void {
  for (const handler of [...(win._listeners.unload ?? [])]) handler({});
}

/** 等待延迟清理定时器（setTimeout 0）到期 */
async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

describe("ReaderModule 标签关闭清理（Notifier tab add/close）", function () {
  let prefStore: Record<string, string | number | boolean>;
  let readersByTab: Record<string, unknown>;
  let released: string[];
  let translateRequests: Record<string, unknown>[];
  let capturedNotify: ((...args: unknown[]) => void) | null;
  let unregisteredObserver: string[];
  let store: ReaderContextStore;
  let module_: ReaderModule;
  let mountImpl:
    | ((win: Window, reader: unknown) => (() => void) | null | void)
    | null;

  function makeModule(): ReaderModule {
    const fakeTranslate: any = {
      subscribe: () => () => undefined,
      releaseContext: (id: string) => {
        released.push(id);
      },
      getLastSuccessTaskByContext: () => null,
      translate: async (request: Record<string, unknown>) => {
        translateRequests.push(request);
        return { id: "t1", ...request };
      },
    };
    return new ReaderModule(fakeTranslate, {} as never, {
      readerContexts: store,
      onStandaloneReaderWindow: mountImpl
        ? (win, reader) => mountImpl!(win, reader)
        : undefined,
    });
  }

  beforeEach(function () {
    prefStore = {
      [`${PREFIX}channelsOrder`]: '["mymemory"]',
      [`${PREFIX}mymemory.enabled`]: true,
      [`${PREFIX}cacheEnabled`]: false,
    };
    readersByTab = {};
    released = [];
    translateRequests = [];
    capturedNotify = null;
    unregisteredObserver = [];
    mountImpl = null;
    (globalThis as any).Zotero = {
      Prefs: {
        get: (key: string) => prefStore[key],
        set: (key: string, value: string | number | boolean) => {
          prefStore[key] = value;
        },
      },
      Reader: {
        registerEventListener: () => undefined,
        unregisterEventListener: () => undefined,
        getByTabID: (tabID: string) => readersByTab[tabID],
      },
      Notifier: {
        registerObserver: (ref: { notify: unknown }, types: string[]) => {
          expect(types).to.deep.equal(["tab"]);
          capturedNotify = ref.notify as (...args: unknown[]) => void;
          return "obs-1";
        },
        unregisterObserver: (id: string) => {
          unregisteredObserver.push(id);
        },
      },
      getMainWindows: () => [],
      Items: { get: () => undefined },
    };
    (globalThis as any).ztoolkit = { log: () => undefined };
    store = new ReaderContextStore();
    module_ = makeModule();
  });

  afterEach(function () {
    try {
      module_.destroy();
    } catch {
      // 已销毁时忽略
    }
    clearReaderWindowMappings();
    delete (globalThis as any).Zotero;
    delete (globalThis as any).ztoolkit;
    delete (globalThis as any).window;
  });

  it("跨窗口移动：旧 tabID 关闭不删上下文、不释放任务索引，只刷新映射", async function () {
    const reader: { tabID: string; itemID: number } = {
      tabID: "tab-A",
      itemID: 42,
    };
    const ctx = store.getOrCreateForReader(reader);
    store.setLastSelection(ctx.id, "move-me");
    expect(store.getReaderForContext(ctx.id)).to.equal(reader);

    reader.tabID = "tab-B";
    module_.handleTabClosed("tab-A");
    await tick();

    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(ctx.tabID).to.equal("tab-B");
    expect(ctx.lastSelectionText).to.equal("move-me");
    expect(released).to.deep.equal([]);
    expect(store.getByTabID("tab-B")).to.equal(ctx);
  });

  it("真正关闭：无后续 add 时延迟到 timer 后清上下文、释放任务索引并清理窗口映射", async function () {
    const win = fakeWindow(true);
    const reader = { tabID: "tab-close", itemID: 43 };
    const ctx = store.getOrCreateForReader(reader);
    noteReaderForWindow(win, reader);
    expect(getWindowForReader(reader)).to.equal(win);

    module_.handleTabClosed("tab-close");
    // 延迟清理：timer 到期前上下文仍在（等待同 id 的 add 取消）
    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(released).to.deep.equal([]);
    await tick();

    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(store.getByTabID("tab-close")).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
    expect(getWindowForReader(reader)).to.equal(undefined);
  });

  it("Notifier 注册后 notify(close, tab, ids) 走同一延迟清理路径，destroy 先注销观察者", async function () {
    module_.registerSelectionPopup();
    expect(capturedNotify).to.be.a("function");
    const reader = { tabID: "tab-notify", itemID: 44 };
    const ctx = store.getOrCreateForReader(reader);
    capturedNotify!("close", "tab", ["tab-notify"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
    // 非 tab/非 close 事件忽略
    const reader2 = { tabID: "tab-notify2", itemID: 44 };
    const ctx2 = store.getOrCreateForReader(reader2);
    capturedNotify!("open", "tab", ["tab-notify2"], {});
    capturedNotify!("modify", "tab", ["tab-notify2"], {});
    capturedNotify!("close", "item", ["tab-notify2"], {});
    capturedNotify!("add", "item", ["tab-notify2"], {});
    await tick();
    expect(store.getById(ctx2.id)).to.equal(ctx2);
    module_.destroy();
    expect(unregisteredObserver).to.deep.equal(["obs-1"]);
  });

  it("后台 unload：close 后同 id add 取消延迟清理 → 保留上下文与最近划选，不释放", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-unload", itemID: 45 };
    readersByTab["tab-unload"] = reader;
    const ctx = store.getOrCreateForReader(reader);
    store.setLastSelection(ctx.id, "unload 后应保留");
    // Zotero 11 unload 顺序：同步 close（同 id 标签已关闭）后立即以同 id
    // add 重加为 reader-unloaded。Notifier 通知异步到达，故 close 只安排
    // 延迟清理，随后的同 id add 取消它。真实 getState() 返回项没有 id
    // 字段（type/title/timeUnselected/data?/pinned?/selected?），不得依赖它。

    capturedNotify!("close", "tab", ["tab-unload"], { "tab-unload": {} });
    capturedNotify!("add", "tab", ["tab-unload"], {});
    await tick();

    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(ctx.lastSelectionText).to.equal("unload 后应保留");
    expect(released).to.deep.equal([]);
    // 后台重建同 tabID 新 reader 对象仍找回同一上下文
    delete readersByTab["tab-unload"];
    const rebuilt = { tabID: "tab-unload", itemID: 45 };
    expect(store.getOrCreateForReader(rebuilt)).to.equal(ctx);
  });

  it("真关闭：close 后无 add，延迟到期才释放", async function () {
    const reader = { tabID: "tab-real-close", itemID: 46 };
    const ctx = store.getOrCreateForReader(reader);
    module_.handleTabClosed("tab-real-close");
    expect(store.getById(ctx.id)).to.equal(ctx);
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("竞态 close→add→close：add 取消前一次，最新 close 仍安排最终清理（只释放一次）", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-race", itemID: 46 };
    const ctx = store.getOrCreateForReader(reader);
    capturedNotify!("close", "tab", ["tab-race"], {});
    capturedNotify!("add", "tab", ["tab-race"], {});
    capturedNotify!("close", "tab", ["tab-race"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("重复 close：同一 tabID 只留最新定时器，最终只清理一次", async function () {
    const reader = { tabID: "tab-dup-close", itemID: 46 };
    const ctx = store.getOrCreateForReader(reader);
    module_.handleTabClosed("tab-dup-close");
    module_.handleTabClosed("tab-dup-close");
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("move：reader.tabID 已变新 ID 时 close 不启用清理（优先于延迟清理）", async function () {
    const reader: { tabID: string; itemID: number } = {
      tabID: "tab-move-old",
      itemID: 47,
    };
    const ctx = store.getOrCreateForReader(reader);
    reader.tabID = "tab-move-new";
    module_.handleTabClosed("tab-move-old");
    await tick();
    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(ctx.tabID).to.equal("tab-move-new");
    expect(released).to.deep.equal([]);
  });

  it("延迟期间 reader 迁到新 tabID：timer 到期复查后只刷新映射、不清理", async function () {
    const reader: { tabID: string; itemID: number } = {
      tabID: "tab-lazy-old",
      itemID: 47,
    };
    const ctx = store.getOrCreateForReader(reader);
    module_.handleTabClosed("tab-lazy-old");
    // close 已安排延迟清理，此后 reader 才换到新 tabID（async 通知竞态）
    reader.tabID = "tab-lazy-new";
    await tick();
    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(ctx.tabID).to.equal("tab-lazy-new");
    expect(released).to.deep.equal([]);
  });

  it("destroy 取消全部 pending close 定时器：销毁后 timer 不触发 release/复活", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-destroy-pending", itemID: 48 };
    const ctx = store.getOrCreateForReader(reader);
    capturedNotify!("close", "tab", ["tab-destroy-pending"], {});
    module_.destroy();
    await tick();
    // destroy 本身只清上下文存储、不走 cleanupContext 的 releaseContext；
    // 若 pending 定时器在销毁后仍触发，会多出一次 released 记录
    expect(released).to.deep.equal([]);
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(store.list()).to.have.length(0);
  });

  it("getTabInfo 复核：返回匹配 id（reader-unloaded）且无 add 通知时，延迟到期仍保留上下文与划选", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-info-unloaded", itemID: 49 };
    const ctx = store.getOrCreateForReader(reader);
    store.setLastSelection(ctx.id, "unloaded 也要保留");
    const mainWin = fakeWindow(true);
    mainWin.Zotero_Tabs.getTabInfo = (tabID: string) =>
      tabID === "tab-info-unloaded"
        ? { id: "tab-info-unloaded", type: "reader-unloaded" }
        : {};
    (globalThis as any).Zotero.getMainWindows = () => [mainWin];
    // 只发 close、不发 add（模拟 add 通知晚于 timer 的竞态）
    capturedNotify!("close", "tab", ["tab-info-unloaded"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(ctx.lastSelectionText).to.equal("unloaded 也要保留");
    expect(released).to.deep.equal([]);
  });

  it("getTabInfo 复核：返回 {}（标签已不存在）时延迟到期清理", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-info-gone", itemID: 50 };
    const ctx = store.getOrCreateForReader(reader);
    const mainWin = fakeWindow(true);
    mainWin.Zotero_Tabs.getTabInfo = () => ({});
    (globalThis as any).Zotero.getMainWindows = () => [mainWin];
    capturedNotify!("close", "tab", ["tab-info-gone"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("无 getTabInfo API 时降级：close→add 仍取消清理，随后真 close 无 add 仍到期清理", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-no-info-api", itemID: 51 };
    const ctx = store.getOrCreateForReader(reader);
    // 主窗口存在但没有 getTabInfo（旧桩/能力缺失）→ presence 为 undefined
    const mainWin = fakeWindow(true);
    (globalThis as any).Zotero.getMainWindows = () => [mainWin];
    capturedNotify!("close", "tab", ["tab-no-info-api"], {});
    capturedNotify!("add", "tab", ["tab-no-info-api"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(ctx);
    expect(released).to.deep.equal([]);
    capturedNotify!("close", "tab", ["tab-no-info-api"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("getTabInfo 抛错时不阻断：presence 降级 undefined，到期照常清理", async function () {
    module_.registerSelectionPopup();
    const reader = { tabID: "tab-info-throws", itemID: 52 };
    const ctx = store.getOrCreateForReader(reader);
    const mainWin = fakeWindow(true);
    mainWin.Zotero_Tabs.getTabInfo = () => {
      throw new Error("boom");
    };
    (globalThis as any).Zotero.getMainWindows = () => [mainWin];
    capturedNotify!("close", "tab", ["tab-info-throws"], {});
    await tick();
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(released).to.deep.equal([ctx.id]);
  });

  it("显式 readerContextId 找不到 reader 时不扫描其他窗口回退，itemID 用上下文归一化", async function () {
    const otherReader = { tabID: "tab-other", itemID: 999 };
    readersByTab["tab-other"] = otherReader;
    const mainWin = fakeWindow(true);
    (globalThis as any).window = mainWin;
    (globalThis as any).Zotero.getMainWindows = () => [mainWin];
    // 目标上下文有追踪 reader（tabID 在全局表中查不到），itemID 应来自该 reader/上下文
    const missingReader = { tabID: "tab-missing", itemID: 123 };
    const ctx = store.getOrCreateForReader(missingReader);
    store.setLastSelection(ctx.id, "secret text");

    await module_.translateSelection({ readerContextId: ctx.id });
    expect(translateRequests).to.have.length(1);
    expect(translateRequests[0].itemID).to.equal(123);
    expect(translateRequests[0].readerContextId).to.equal(ctx.id);

    // 上下文存在但无追踪 reader 且按 tabID 查不到：itemID 为 null，绝不借 otherReader 的 999
    const orphan = store.getOrCreateByTabID("tab-orphan");
    store.setLastSelection(orphan.id, "orphan text");
    await module_.translateSelection({ readerContextId: orphan.id });
    expect(translateRequests).to.have.length(2);
    expect(translateRequests[1].itemID).to.equal(null);
  });

  it("mountStandaloneReader：返回 null 不登记、后续可重试；返回函数才登记", function () {
    const win = fakeWindow(false);
    const reader = { tabID: "", itemID: 7 };
    let calls = 0;
    mountImpl = () => {
      calls++;
      return calls === 1 ? null : () => undefined;
    };
    const mod = makeModule();
    (mod as any).mountStandaloneReader(win, reader);
    expect(calls).to.equal(1);
    expect((mod as any).standaloneReaders.has(win)).to.equal(false);
    (mod as any).mountStandaloneReader(win, reader);
    expect(calls).to.equal(2);
    expect((mod as any).standaloneReaders.get(win)).to.equal(reader);
    mod.destroy();
  });

  it("独立窗口 unload 释放其上下文；主窗口 unload 不删标签上下文", function () {
    // 独立（无标签栏）窗口
    const standaloneWin = fakeWindow(false);
    const standaloneReader = { tabID: "", itemID: 88 };
    const standaloneCtx = store.getOrCreateForReader(standaloneReader);
    noteReaderForWindow(standaloneWin, standaloneReader);
    module_.registerShortcuts(standaloneWin);
    fireUnload(standaloneWin);
    expect(store.getById(standaloneCtx.id)).to.equal(undefined);
    expect(released).to.include(standaloneCtx.id);

    // 主窗口（有标签栏）：unload 只摘快捷键，不删其标签上下文
    const mainWin = fakeWindow(true);
    const mainReader = { tabID: "tab-main", itemID: 89 };
    const mainCtx = store.getOrCreateForReader(mainReader);
    noteReaderForWindow(mainWin, mainReader);
    module_.registerShortcuts(mainWin);
    fireUnload(mainWin);
    expect(store.getById(mainCtx.id)).to.equal(mainCtx);
  });

  it("destroy 后 toolbarHandler 有 destroyed 守卫，不再新建上下文", function () {
    const reader = { tabID: "tab-after-destroy", itemID: 90 };
    module_.destroy();
    expect(store.list()).to.have.length(0);
    const doc: any = { defaultView: fakeWindow(true) };
    (module_ as any).toolbarHandler({ reader, doc });
    expect(store.list()).to.have.length(0);
  });
});
