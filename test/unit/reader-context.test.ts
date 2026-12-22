import { expect } from "chai";
import { ReaderContextStore } from "../../src/modules/reader-context";
import { SelectionManager } from "../../src/modules/selection";
import type { TranslateTaskInfo } from "../../src/modules/tasks";

/** 构造最小任务对象（只填上下文镜像用到的字段） */
function fakeTask(patch: Partial<TranslateTaskInfo>): TranslateTaskInfo {
  return {
    id: patch.id ?? "task-1",
    status: patch.status ?? "success",
    sourceText: patch.sourceText ?? "source",
    formattedText: patch.formattedText ?? "source",
    translatedText: patch.translatedText ?? "译文",
    channelId:
      patch.channelId ?? ("mymemory" as TranslateTaskInfo["channelId"]),
    createdAt: patch.createdAt ?? Date.now(),
    token: patch.token ?? ({ cancelled: false } as never),
    ...patch,
  } as TranslateTaskInfo;
}

describe("ReaderContextStore 按阅读器标签隔离", function () {
  it("同 tabID 跨窗口/不同 reader 对象仍是同一上下文", function () {
    const store = new ReaderContextStore();
    const readerInWin1 = { tabID: "tab-1", itemID: 42 };
    const readerInWin2 = { tabID: "tab-1", itemID: 42 };
    const ctx1 = store.getOrCreateForReader(readerInWin1);
    store.setLastSelection(ctx1.id, "hello");
    const ctx2 = store.getOrCreateForReader(readerInWin2);
    expect(ctx2).to.equal(ctx1);
    // id 是不透明稳定标识，不再从 tabID 派生
    expect(ctx2.id).to.match(/^ctx:\d+$/);
    expect(ctx2.lastSelectionText).to.equal("hello");
    expect(store.list()).to.have.length(1);
  });

  it("不同 tabID 隔离最近划选、显式渠道、最近任务与成功任务", function () {
    const store = new ReaderContextStore();
    const ctxA = store.getOrCreateByTabID("tab-a");
    const ctxB = store.getOrCreateByTabID("tab-b");
    store.setLastSelection(ctxA.id, "text A");
    store.setLastSelection(ctxB.id, "text B");
    store.setExplicitChannelId(ctxA.id, "bing");
    store.setExplicitChannelId(ctxB.id, "mymemory");
    store.noteTask(
      fakeTask({
        id: "a1",
        status: "success",
        sourceText: "source A",
        readerContextId: ctxA.id,
      }),
    );
    store.noteTask(
      fakeTask({
        id: "b1",
        status: "fail",
        sourceText: "source B",
        readerContextId: ctxB.id,
      }),
    );

    expect(store.getById(ctxA.id)?.lastSelectionText).to.equal("text A");
    expect(store.getById(ctxB.id)?.lastSelectionText).to.equal("text B");
    expect(store.getExplicitChannelId(ctxA.id)).to.equal("bing");
    expect(store.getExplicitChannelId(ctxB.id)).to.equal("mymemory");
    expect(store.getById(ctxA.id)?.lastTask?.id).to.equal("a1");
    expect(store.getById(ctxB.id)?.lastTask?.id).to.equal("b1");
    expect(store.getById(ctxA.id)?.lastSuccessTask?.id).to.equal("a1");
    // B 只有失败任务：不借用 A 的成功任务
    expect(store.getById(ctxB.id)?.lastSuccessTask).to.equal(null);
  });

  it("同文献双标签：渠道与任务镜像互不覆盖", function () {
    const store = new ReaderContextStore();
    const readerA = { tabID: "dup-a", itemID: 7 };
    const readerB = { tabID: "dup-b", itemID: 7 };
    const ctxA = store.getOrCreateForReader(readerA);
    const ctxB = store.getOrCreateForReader(readerB);
    expect(ctxA.id).to.not.equal(ctxB.id);
    store.setExplicitChannelId(ctxA.id, "bing");
    store.noteTask(
      fakeTask({
        id: "only-a",
        status: "success",
        readerContextId: ctxA.id,
        itemID: 7,
      }),
    );
    expect(store.getExplicitChannelId(ctxB.id)).to.equal(null);
    expect(store.getById(ctxB.id)?.lastTask).to.equal(null);
    expect(store.getById(ctxB.id)?.lastSuccessTask).to.equal(null);
  });

  it("无 tabID 的独立 reader 按对象身份隔离", function () {
    const store = new ReaderContextStore();
    const r1 = { itemID: 9 };
    const r2 = { itemID: 9 };
    const c1 = store.getOrCreateForReader(r1);
    const c2 = store.getOrCreateForReader(r2);
    expect(c1.id).to.match(/^ctx:\d+$/);
    expect(c2.id).to.match(/^ctx:\d+$/);
    expect(c1.id).to.not.equal(c2.id);
    // 同一对象再次取得仍是同一份
    expect(store.getOrCreateForReader(r1)).to.equal(c1);
    store.setLastSelection(c1.id, "only r1");
    expect(c2.lastSelectionText).to.equal("");
    // 空字符串 tabID 同样走对象身份
    const r3 = { tabID: "", itemID: 9 };
    expect(store.getOrCreateForReader(r3).id).to.match(/^ctx:\d+$/);
  });

  it("无 tabID 对象后续拿到 tabID 时同一上下文保留状态且 id 不变", function () {
    const store = new ReaderContextStore();
    const reader: { tabID?: string; itemID: number } = { itemID: 3 };
    const before = store.getOrCreateForReader(reader);
    store.setLastSelection(before.id, "keep me");
    store.setExplicitChannelId(before.id, "bing");
    reader.tabID = "tab-late";
    const after = store.getOrCreateForReader(reader);
    expect(after).to.equal(before);
    expect(after.id).to.equal(before.id);
    expect(after.tabID).to.equal("tab-late");
    expect(after.lastSelectionText).to.equal("keep me");
    expect(store.getExplicitChannelId(after.id)).to.equal("bing");
    // 新 tabID 映射可查到同一上下文
    expect(store.getOrCreateByTabID("tab-late")).to.equal(before);
    expect(store.list()).to.have.length(1);
  });

  it("同一 reader 实例 tabID A→B：id/划选/渠道/任务全保留，旧映射清除", function () {
    const store = new ReaderContextStore();
    const reader: { tabID: string; itemID: number } = {
      tabID: "tab-A",
      itemID: 11,
    };
    const before = store.getOrCreateForReader(reader);
    store.setLastSelection(before.id, "跨窗划选");
    store.setExplicitChannelId(before.id, "mymemory");
    store.noteTask(
      fakeTask({
        id: "inflight-1",
        status: "processing",
        readerContextId: before.id,
        itemID: 11,
      }),
    );
    store.noteTask(
      fakeTask({
        id: "done-1",
        status: "success",
        readerContextId: before.id,
        itemID: 11,
      }),
    );

    // Zotero 11 moveToWindow：同实例换新 tabID，旧 tab 关闭
    reader.tabID = "tab-B";
    const after = store.getOrCreateForReader(reader);

    expect(after).to.equal(before);
    expect(after.id).to.equal(before.id);
    expect(after.tabID).to.equal("tab-B");
    expect(after.lastSelectionText).to.equal("跨窗划选");
    expect(store.getExplicitChannelId(after.id)).to.equal("mymemory");
    expect(after.lastTask?.id).to.equal("done-1");
    expect(after.lastSuccessTask?.id).to.equal("done-1");
    expect(store.list()).to.have.length(1);

    // 新 tabID 映射到原稳定 id
    expect(store.getOrCreateByTabID("tab-B")).to.equal(before);
    expect(store.getForReader(reader)).to.equal(before);
    // 在途/后续任务用旧稳定 id 仍匹配同一上下文
    store.noteTask(
      fakeTask({
        id: "after-move",
        status: "success",
        readerContextId: before.id,
        itemID: 11,
      }),
    );
    expect(after.lastSuccessTask?.id).to.equal("after-move");

    // 旧 tabID 映射已清除：以旧 tabID 新建 reader 对象不再取回该上下文
    const stale = store.getOrCreateForReader({ tabID: "tab-A", itemID: 11 });
    expect(stale).to.not.equal(before);
    expect(stale.id).to.not.equal(before.id);
  });

  it("后台卸载重建：同 tabID 新 reader 对象取回同一上下文并更新对象映射", function () {
    const store = new ReaderContextStore();
    const original = { tabID: "tab-rebuild", itemID: 21 };
    const ctx = store.getOrCreateForReader(original);
    store.setLastSelection(ctx.id, "重建前划选");

    const rebuilt: { tabID: string; itemID: number } = {
      tabID: "tab-rebuild",
      itemID: 21,
    };
    const restored = store.getOrCreateForReader(rebuilt);
    expect(restored).to.equal(ctx);
    expect(restored.lastSelectionText).to.equal("重建前划选");
    expect(store.list()).to.have.length(1);
    // idByReader 已更新到新对象：新对象再换 tabID 仍是同一份
    rebuilt.tabID = "tab-rebuilt-new";
    expect(store.getOrCreateForReader(rebuilt)).to.equal(ctx);
    expect(store.getOrCreateByTabID("tab-rebuilt-new")).to.equal(ctx);
  });

  it("后台重建新对象取代旧对象后，旧 reader 不再解析/抢回该上下文，新 reader 正常复用", function () {
    const store = new ReaderContextStore();
    const original = { tabID: "tab-superseded", itemID: 71 };
    const ctx = store.getOrCreateForReader(original);
    store.setLastSelection(ctx.id, "重建前划选");

    const rebuilt = { tabID: "tab-superseded", itemID: 71 };
    expect(store.getOrCreateForReader(rebuilt)).to.equal(ctx);
    // 旧对象的对象身份映射已清理：不再解析到该上下文（即便 tabID 相同）
    expect(store.getForReader(original)).to.equal(undefined);
    expect(store.getReaderForContext(ctx.id)).to.equal(rebuilt);
    expect(store.getForReader(rebuilt)).to.equal(ctx);

    // 旧对象后续事件也不抢回：它只为自己取得新上下文，tabID 映射仍指向原上下文
    const stolen = store.getOrCreateForReader(original);
    expect(stolen).to.not.equal(ctx);
    expect(stolen.id).to.not.equal(ctx.id);
    expect(store.getByTabID("tab-superseded")).to.equal(ctx);
    expect(store.getReaderForContext(ctx.id)).to.equal(rebuilt);
    expect(store.getForReader(rebuilt)).to.equal(ctx);
    expect(store.list()).to.have.length(2);
  });

  it("deleteContext 清掉跨窗后全部 tabID 映射；clearAll 重置 seq", function () {
    const store = new ReaderContextStore();
    const reader: { tabID: string; itemID: number } = {
      tabID: "tab-del-A",
      itemID: 31,
    };
    const ctx = store.getOrCreateForReader(reader);
    reader.tabID = "tab-del-B";
    store.getOrCreateForReader(reader);

    expect(store.deleteContext(ctx.id)).to.equal(true);
    // B 映射已清除：同 B 新对象得到新上下文而非已删上下文
    const recreated = store.getOrCreateForReader({
      tabID: "tab-del-B",
      itemID: 31,
    });
    expect(recreated).to.not.equal(ctx);

    store.clearAll();
    expect(store.list()).to.have.length(0);
    const fresh = store.getOrCreateByTabID("tab-fresh");
    expect(fresh.id).to.equal("ctx:1");
  });

  it("deleteContext / clearAll 不影响按 itemID 共享的选区", function () {
    const store = new ReaderContextStore();
    const selection = new SelectionManager();
    selection.add(42, { pageIndex: 0, pageLabel: "p. 1", text: "跨区域选段" });
    const ctx = store.getOrCreateByTabID("tab-x");
    store.setExplicitChannelId(ctx.id, "bing");

    expect(store.deleteContext(ctx.id)).to.equal(true);
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(selection.get(42)).to.have.length(1);

    store.getOrCreateByTabID("tab-y");
    store.clearAll();
    expect(store.list()).to.have.length(0);
    expect(selection.get(42)[0].text).to.equal("跨区域选段");

    expect(store.deleteContext("tab:missing")).to.equal(false);
  });

  it("forgetReader 删除该 reader 的上下文", function () {
    const store = new ReaderContextStore();
    const reader = { tabID: "tab-forget", itemID: 1 };
    const ctx = store.getOrCreateForReader(reader);
    expect(store.forgetReader(reader)).to.equal(true);
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(store.forgetReader(reader)).to.equal(false);
  });

  it("tab:<tabID> 别名统一解析：getById/getExplicitChannelId/setLastSelection/deleteContext", function () {
    const store = new ReaderContextStore();
    const reader = { tabID: "tab-alias", itemID: 51 };
    const ctx = store.getOrCreateForReader(reader);
    store.setExplicitChannelId(ctx.id, "bing");
    expect(store.getById(`tab:${reader.tabID}`)).to.equal(ctx);
    expect(store.getExplicitChannelId(`tab:${reader.tabID}`)).to.equal("bing");
    store.setLastSelection(`tab:${reader.tabID}`, "别名划选");
    expect(store.getLastActiveContext()?.id).to.equal(ctx.id);
    expect(store.getById(ctx.id)?.lastSelectionText).to.equal("别名划选");
    expect(store.getReaderForContext(`tab:${reader.tabID}`)).to.equal(reader);
    expect(store.deleteContext(`tab:${reader.tabID}`)).to.equal(true);
    expect(store.getById(ctx.id)).to.equal(undefined);
    expect(store.getById(`tab:${reader.tabID}`)).to.equal(undefined);
    expect(store.getReaderForContext(ctx.id)).to.equal(undefined);
    expect(store.getLastActiveContext()).to.equal(undefined);
  });

  it("noteTask 只更新已存在上下文：已删/未知上下文不复活", function () {
    const store = new ReaderContextStore();
    const ctx = store.getOrCreateByTabID("tab-notask");
    store.deleteContext(ctx.id);
    store.noteTask(
      fakeTask({ id: "ghost", status: "success", readerContextId: ctx.id }),
    );
    expect(store.list()).to.have.length(0);
    store.noteTask(
      fakeTask({ id: "ghost2", status: "success", readerContextId: "ctx:999" }),
    );
    expect(store.list()).to.have.length(0);
    const alive = store.getOrCreateByTabID("tab-alive-note");
    store.noteTask(
      fakeTask({
        id: "via-alias",
        status: "success",
        readerContextId: `tab:tab-alive-note`,
      }),
    );
    expect(alive.lastTask?.id).to.equal("via-alias");
    expect(store.list()).to.have.length(1);
  });

  it("空 tabID 不清已有映射、也不把 context.tabID 覆盖为空", function () {
    const store = new ReaderContextStore();
    const reader: { tabID?: string; itemID: number } = {
      tabID: "tab-keep",
      itemID: 61,
    };
    const ctx = store.getOrCreateForReader(reader);
    store.setLastSelection(ctx.id, "保留划选");
    reader.tabID = "";
    const again = store.getOrCreateForReader(reader);
    expect(again).to.equal(ctx);
    expect(again.tabID).to.equal("tab-keep");
    expect(again.lastSelectionText).to.equal("保留划选");
    expect(store.getOrCreateByTabID("tab-keep")).to.equal(ctx);
    expect(store.list()).to.have.length(1);
  });
});
