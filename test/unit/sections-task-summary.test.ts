import { expect } from "chai";
import {
  dispatchTaskToCtx,
  getCtx,
  registerSections,
  runSummary,
  unregisterSectionsRuntime,
  type SummarySource,
} from "../../src/ui/sections";
import { CancelError } from "../../src/utils/cancel";

/** 构造最小任务对象（只填分发逻辑用到的字段） */
function fakeTask(overrides: Record<string, unknown> = {}): any {
  return {
    id: "task-1",
    status: "success",
    itemID: 42,
    readerContextId: "tab:a",
    sourceText: "source",
    formattedText: "source",
    translatedText: "translated",
    channelId: "mymemory",
    createdAt: 0,
    token: undefined,
    ...overrides,
  };
}

/** 构造最小区块上下文（readerContextId 已预置，body 不挂 DOM） */
function fakeCtx(overrides: Record<string, unknown> = {}): any {
  return {
    rendered: true,
    destroyed: false,
    itemID: 42,
    readerContextId: "tab:b",
    reader: null,
    body: {},
    ...overrides,
  };
}

function countingDeps() {
  const calls = { render: 0, refresh: 0 };
  return {
    calls,
    deps: {
      renderCard: () => {
        calls.render += 1;
      },
      refreshHistory: () => {
        calls.refresh += 1;
      },
      hasRoot: () => true,
    },
  };
}

describe("sections: 任务分发与总结守卫", function () {
  describe("dispatchTaskToCtx 任务分发（卡片按标签隔离、历史按文献共享）", function () {
    it("同文献另一标签的成功任务：不渲染本卡片，但刷新本区块历史", function () {
      const { calls, deps } = countingDeps();
      // 任务属于 tab:a，本区块是同文献 42 的 tab:b
      dispatchTaskToCtx(fakeCtx(), fakeTask(), deps);
      expect(calls.render).to.equal(0);
      expect(calls.refresh).to.equal(1);
    });

    it("本标签的成功任务：渲染卡片并刷新历史", function () {
      const { calls, deps } = countingDeps();
      dispatchTaskToCtx(
        fakeCtx(),
        fakeTask({ readerContextId: "tab:b" }),
        deps,
      );
      expect(calls.render).to.equal(1);
      expect(calls.refresh).to.equal(1);
    });

    it("不同文献另一标签的成功任务：既不渲染也不刷新", function () {
      const { calls, deps } = countingDeps();
      dispatchTaskToCtx(fakeCtx(), fakeTask({ itemID: 99 }), deps);
      expect(calls.render).to.equal(0);
      expect(calls.refresh).to.equal(0);
    });

    it("无上下文旧任务：仍按 itemID 渲染与刷新，不受本次改动影响", function () {
      const { calls, deps } = countingDeps();
      dispatchTaskToCtx(
        fakeCtx(),
        fakeTask({ readerContextId: undefined }),
        deps,
      );
      expect(calls.render).to.equal(1);
      expect(calls.refresh).to.equal(1);

      const other = countingDeps();
      dispatchTaskToCtx(
        fakeCtx(),
        fakeTask({ readerContextId: undefined, itemID: 99 }),
        other.deps,
      );
      expect(other.calls.render).to.equal(0);
      expect(other.calls.refresh).to.equal(0);
    });

    it("同文献另一标签的未成功任务：不渲染也不刷新历史", function () {
      const { calls, deps } = countingDeps();
      dispatchTaskToCtx(fakeCtx(), fakeTask({ status: "processing" }), deps);
      expect(calls.render).to.equal(0);
      expect(calls.refresh).to.equal(0);
    });

    it("区块未渲染或已销毁时：不渲染也不刷新", function () {
      const unrendered = countingDeps();
      dispatchTaskToCtx(
        fakeCtx({ rendered: false }),
        fakeTask(),
        unrendered.deps,
      );
      expect(unrendered.calls.render).to.equal(0);
      expect(unrendered.calls.refresh).to.equal(0);

      const destroyed = countingDeps();
      dispatchTaskToCtx(
        fakeCtx({ destroyed: true }),
        fakeTask({ readerContextId: "tab:b" }),
        destroyed.deps,
      );
      expect(destroyed.calls.render).to.equal(0);
      expect(destroyed.calls.refresh).to.equal(0);
    });
  });

  // ---------------------------------------------------------------------------
  // runSummary 销毁守卫：用最小 Fake DOM 驱动真实 registerSections/onDestroy
  // ---------------------------------------------------------------------------

  class FakeEl {
    children: FakeEl[] = [];
    dataset: Record<string, string> = {};
    hidden = false;
    disabled = false;
    ownerDocument: unknown;
    private _text = "";
    private _connected = false;
    private _parent: FakeEl | null = null;
    private _classes = new Set<string>();
    private _handlers = new Map<string, Array<() => void>>();

    constructor(
      public tag: string,
      doc: unknown,
    ) {
      this.ownerDocument = doc;
    }

    get isConnected(): boolean {
      return this._parent ? this._parent.isConnected : this._connected;
    }

    set isConnected(value: boolean) {
      this._connected = value;
    }

    get className(): string {
      return [...this._classes].join(" ");
    }

    set className(value: string) {
      this._classes = new Set(value.split(/\s+/).filter(Boolean));
    }

    classList = {
      add: (c: string) => {
        this._classes.add(c);
      },
      remove: (c: string) => {
        this._classes.delete(c);
      },
      contains: (c: string) => this._classes.has(c),
    };

    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join("");
    }

    set textContent(value: string) {
      this._text = value;
      this.children = [];
    }

    append(...nodes: FakeEl[]): void {
      for (const node of nodes) {
        node._parent = this;
        this.children.push(node);
      }
    }

    appendChild(node: FakeEl): void {
      this.append(node);
    }

    replaceChildren(...nodes: FakeEl[]): void {
      this.children = [];
      this._text = "";
      this.append(...nodes);
    }

    remove(): void {
      if (this._parent) {
        this._parent.children = this._parent.children.filter((c) => c !== this);
        this._parent = null;
      }
    }

    addEventListener(event: string, cb: () => void): void {
      const list = this._handlers.get(event) ?? [];
      list.push(cb);
      this._handlers.set(event, list);
    }

    click(): void {
      for (const cb of this._handlers.get("click") ?? []) cb();
    }

    contains(node: unknown): boolean {
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }

    closest(): null {
      return null;
    }

    querySelector(): null {
      return null;
    }

    querySelectorAll(): FakeEl[] {
      return [];
    }

    getAttribute(): null {
      return null;
    }

    setAttribute(): void {
      // 桩无需实现
    }
  }

  class FakeDoc {
    createElementNS(_ns: string, tag: string): FakeEl {
      return new FakeEl(tag, this);
    }
  }

  class FakeSummaryManager {
    onDelta: ((delta: string) => void) | null = null;
    token: unknown = null;
    private _resolve: ((v: { text: string }) => void) | null = null;
    private _reject: ((e: unknown) => void) | null = null;

    hasAvailableLLM(): boolean {
      return true;
    }

    summarize(
      _text: string,
      onDelta: (delta: string) => void,
      token: unknown,
    ): Promise<{ text: string }> {
      this.onDelta = onDelta;
      this.token = token;
      return new Promise((resolve, reject) => {
        this._resolve = resolve;
        this._reject = reject;
      });
    }

    resolveWith(text: string): void {
      this._resolve?.({ text });
    }

    rejectWith(error: unknown): void {
      this._reject?.(error);
    }
  }

  const SUMMARY_SOURCE: SummarySource = {
    translatedText: "译文全文",
    formattedText: "原文全文",
    engine: "mymemory",
    itemID: 42,
    historyID: null,
  };

  describe("runSummary 销毁守卫", function () {
    let capturedConfig: any;
    let summary: FakeSummaryManager;
    let g: Record<string, unknown>;

    /** sbox 卡片内部结构固定：card > [head>badge, text, actions>[hint, cancel]] */
    function cardParts(sbox: FakeEl) {
      const card = sbox.children[0];
      return {
        card,
        badge: card.children[0].children[0],
        text: card.children[1],
        actions: card.children[2],
      };
    }

    function setup(connected = false) {
      const doc = new FakeDoc();
      const body = new FakeEl("div", doc);
      const sbox = new FakeEl("div", doc);
      body.append(sbox);
      body.isConnected = connected;
      body.querySelector = ((selector: string) =>
        selector === "#ztr-reader-summary" ? sbox : null) as never;
      capturedConfig.onInit({
        body,
        refresh: async () => undefined,
      });
      const ctx = getCtx(body as never);
      expect(ctx, "onInit 应创建区块上下文").to.be.a("object");
      return { doc, body, sbox, ctx: ctx as any };
    }

    beforeEach(function () {
      g = globalThis as Record<string, unknown>;
      capturedConfig = null;
      summary = new FakeSummaryManager();
      g.Zotero = {
        Prefs: {
          get: () => undefined,
          set: () => undefined,
        },
        Reader: {},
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
      const fakeTranslate = {
        subscribe: () => () => undefined,
      };
      const fakeSelection = {
        subscribe: () => () => undefined,
      };
      registerSections(
        fakeTranslate as never,
        summary as never,
        fakeSelection as never,
      );
      expect(capturedConfig, "registerSection 应被调用").to.be.a("object");
    });

    afterEach(function () {
      unregisterSectionsRuntime();
      delete g.Zotero;
      delete g.addon;
      delete g.ztoolkit;
    });

    it("正常流程（未挂载测试 DOM）：流式写入、完成渲染成功状态与操作按钮", async function () {
      const { sbox, ctx } = setup(false);
      const pending = runSummary(ctx, SUMMARY_SOURCE, sbox as never);
      summary.onDelta?.("增量");
      const before = cardParts(sbox);
      expect(before.text.textContent).to.equal("增量");

      summary.resolveWith("最终总结");
      await pending;

      const after = cardParts(sbox);
      expect(after.badge.textContent).to.include("ztr-status-success");
      expect(after.text.textContent).to.equal("最终总结");
      // 操作区：hint + 复制/存历史/写笔记/重新生成（取消按钮已被移除）
      expect(after.actions.children.length).to.equal(5);
      expect(ctx.summaryTokens.size).to.equal(0);
    });

    it("销毁后流式增量与成功结果都不写 DOM，不抛异常且清理 token 登记", async function () {
      const { body, sbox, ctx } = setup(false);
      const pending = runSummary(ctx, SUMMARY_SOURCE, sbox as never);
      summary.onDelta?.("销毁前");
      const before = cardParts(sbox);
      expect(before.text.textContent).to.equal("销毁前");
      const badgeTextBefore = before.badge.textContent;
      const actionsCountBefore = before.actions.children.length;

      // 真实销毁路径：置 destroyed、取消 token、清理 runningTokens
      capturedConfig.onDestroy({ body });
      expect(ctx.destroyed).to.equal(true);

      summary.onDelta?.("销毁后增量");
      summary.resolveWith("不应写入的结果");
      await pending; // 不应抛异常

      const after = cardParts(sbox);
      expect(after.text.textContent).to.equal("销毁前");
      expect(after.badge.textContent).to.equal(badgeTextBefore);
      expect(after.actions.children.length).to.equal(actionsCountBefore);
      expect(ctx.summaryTokens.size).to.equal(0);

      // 同一容器换新上下文后可正常重新总结（无失效登记残留干扰）
      const again = setup(false);
      const pending2 = runSummary(again.ctx, SUMMARY_SOURCE, sbox as never);
      summary.onDelta?.("新流");
      summary.resolveWith("新结果");
      await pending2;
      expect(cardParts(sbox).text.textContent).to.equal("新结果");
      expect(cardParts(sbox).badge.textContent).to.include(
        "ztr-status-success",
      );
    });

    it("销毁后失败/CancelError 同样不回写卡片", async function () {
      const failSetup = setup(false);
      const pendingFail = runSummary(
        failSetup.ctx,
        SUMMARY_SOURCE,
        failSetup.sbox as never,
      );
      const failParts = cardParts(failSetup.sbox);
      const badgeBefore = failParts.badge.textContent;
      capturedConfig.onDestroy({ body: failSetup.body });
      summary.rejectWith(new Error("boom"));
      await pendingFail; // 不应抛异常
      expect(cardParts(failSetup.sbox).badge.textContent).to.equal(badgeBefore);
      // 未追加错误条（card 仍只有 head/text/actions 三部分）
      expect(cardParts(failSetup.sbox).card.children.length).to.equal(3);
      expect(failSetup.ctx.summaryTokens.size).to.equal(0);

      const cancelSetup = setup(false);
      const pendingCancel = runSummary(
        cancelSetup.ctx,
        SUMMARY_SOURCE,
        cancelSetup.sbox as never,
      );
      const cancelBadgeBefore = cardParts(cancelSetup.sbox).badge.textContent;
      capturedConfig.onDestroy({ body: cancelSetup.body });
      summary.rejectWith(new CancelError());
      await pendingCancel;
      expect(cardParts(cancelSetup.sbox).badge.textContent).to.equal(
        cancelBadgeBefore,
      );
      expect(cancelSetup.ctx.summaryTokens.size).to.equal(0);
    });

    it("用户点击取消（非销毁）：仍正常显示已取消状态", async function () {
      const { sbox, ctx } = setup(false);
      const pending = runSummary(ctx, SUMMARY_SOURCE, sbox as never);
      const { actions } = cardParts(sbox);
      // actions 子节点：[hint, cancelBtn]
      actions.children[1].click();
      summary.rejectWith(new CancelError());
      await pending;
      expect(cardParts(sbox).badge.textContent).to.include(
        "ztr-status-cancelled",
      );
      expect(ctx.summaryTokens.size).to.equal(0);
    });

    it("真实挂载后脱离文档：脱离后的增量与结果不再写入", async function () {
      const { body, sbox } = setup(true);
      const pending = runSummary(
        getCtx(body as never) as never,
        SUMMARY_SOURCE,
        sbox as never,
      );
      summary.onDelta?.("挂载中");
      expect(cardParts(sbox).text.textContent).to.equal("挂载中");
      const badgeBefore = cardParts(sbox).badge.textContent;

      body.isConnected = false; // 模拟窗口/区块整体脱离文档（未经 onDestroy）
      summary.onDelta?.("脱离后");
      summary.resolveWith("不应写入");
      await pending;

      expect(cardParts(sbox).text.textContent).to.equal("挂载中");
      expect(cardParts(sbox).badge.textContent).to.equal(badgeBefore);
    });
  });
});
