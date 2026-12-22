import { expect } from "chai";
import {
  getCtx,
  registerSections,
  unregisterSectionsRuntime,
} from "../../src/ui/sections";
import { ReaderContextStore } from "../../src/modules/reader-context";

/**
 * 语义边界：readerContextStore 上下文按「阅读器标签」保存，library 标签
 * 的区块（onInit/onItemChange/onRender）不得新建上下文；reader 标签在
 * reader 未加载时仍可按 tabID 恢复/创建，reader 已加载时在 onInit 阶段
 * （tabType 尚为默认 library）仍可经 reader 分支解析。
 */

class FakeEl {
  dataset: Record<string, string> = {};
  ownerDocument: unknown;

  constructor(doc: unknown) {
    this.ownerDocument = doc;
  }

  closest(): unknown {
    return null;
  }

  querySelector(): null {
    return null;
  }

  querySelectorAll(): unknown[] {
    return [];
  }

  contains(): boolean {
    return false;
  }
}

class FakeDoc {
  createElementNS(_ns: string, _tag: string): FakeEl {
    return new FakeEl(this);
  }
}

describe("sections: library 标签不得创建 reader 上下文", function () {
  let capturedConfig: any;
  let store: ReaderContextStore;
  let readersByTabID: Record<string, any>;
  let g: Record<string, unknown>;

  /** body 桩：closest 命中的祖先带 data-tab-id（模拟 item-details[data-tab-id]） */
  function makeBody(tabID: string): any {
    const doc = new FakeDoc();
    const body: any = new FakeEl(doc);
    const owner = {
      getAttribute: (name: string) => (name === "data-tab-id" ? tabID : null),
    };
    body.closest = () => owner;
    return body;
  }

  function itemChange(body: any, tabType: string, itemID = 7): void {
    capturedConfig.onItemChange({
      body,
      item: { id: itemID },
      tabType,
      setEnabled: () => undefined,
    });
  }

  beforeEach(function () {
    capturedConfig = null;
    store = new ReaderContextStore();
    readersByTabID = {};
    g = globalThis as Record<string, unknown>;
    g.Zotero = {
      Prefs: { get: () => undefined, set: () => undefined },
      Reader: {
        getByTabID: (tabID: string) => readersByTabID[tabID],
      },
      ItemPaneManager: {
        registerSection: (config: unknown) => {
          capturedConfig = config;
        },
      },
    };
    g.addon = {
      data: {
        locale: {
          current: {
            formatMessagesSync: (reqs: Array<{ id: string }>) =>
              reqs.map((r) => ({ value: r.id })),
          },
        },
      },
    };
    g.ztoolkit = { log: () => undefined };
    const fakeTranslate = { subscribe: () => () => undefined };
    const fakeSummary = {};
    const fakeSelection = { subscribe: () => () => undefined };
    registerSections(
      fakeTranslate as never,
      fakeSummary as never,
      fakeSelection as never,
      store,
    );
    expect(capturedConfig, "registerSection 应被调用").to.be.a("object");
  });

  afterEach(function () {
    unregisterSectionsRuntime();
    delete g.Zotero;
    delete g.addon;
    delete g.ztoolkit;
  });

  it("library 标签：onInit/onItemChange/onRender 都不创建上下文", function () {
    const body = makeBody("zotero-pane");
    capturedConfig.onInit({ body, refresh: async () => undefined });
    let ctx: any = getCtx(body);
    expect(ctx, "onInit 应创建区块上下文").to.be.an("object");
    expect(store.getByTabID("zotero-pane")).to.equal(undefined);
    expect(ctx.readerContextId).to.equal(null);

    itemChange(body, "library");
    ctx = getCtx(body);
    expect(store.getByTabID("zotero-pane")).to.equal(undefined);
    expect(ctx.readerContextId).to.equal(null);

    capturedConfig.onRender({ body, item: { id: 7 } });
    ctx = getCtx(body);
    expect(store.getByTabID("zotero-pane")).to.equal(undefined);
    expect(ctx.readerContextId).to.equal(null);
  });

  it("reader 标签 reader 未加载：onItemChange 置 reader 后按 tabID 创建，加载后复用同一上下文", function () {
    const body = makeBody("tab-reader-1");
    capturedConfig.onInit({ body, refresh: async () => undefined });
    // onInit 时 tabType 尚为默认 library、reader 未加载：暂不创建
    expect(store.getByTabID("tab-reader-1")).to.equal(undefined);

    itemChange(body, "reader");
    const created = store.getByTabID("tab-reader-1");
    expect(created, "置 reader 后应按 tabID 创建上下文").to.be.an("object");
    expect(getCtx(body)?.readerContextId).to.equal(created?.id);

    // reader 加载完成后渲染：经 reader 分支解析到同一份上下文，不新建
    readersByTabID["tab-reader-1"] = { tabID: "tab-reader-1", itemID: 99 };
    capturedConfig.onRender({ body, item: { id: 7 } });
    expect(store.getByTabID("tab-reader-1")).to.equal(created);
    expect(getCtx(body)?.readerContextId).to.equal(created?.id);
  });

  it("reader 标签 reader 已加载：onInit 阶段即可解析上下文", function () {
    readersByTabID["tab-reader-2"] = { tabID: "tab-reader-2", itemID: 99 };
    const body = makeBody("tab-reader-2");
    capturedConfig.onInit({ body, refresh: async () => undefined });
    const ctx: any = getCtx(body);
    const created = store.getByTabID("tab-reader-2");
    expect(created, "reader 已存在时 onInit 应能创建上下文").to.be.an("object");
    expect(ctx.readerContextId).to.equal(created?.id);
  });
});
