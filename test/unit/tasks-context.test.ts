import { expect } from "chai";
import {
  TranslateManager,
  type TranslateTaskInfo,
} from "../../src/modules/tasks";
import {
  resetExplicitChannelForTests,
  setExplicitChannelId,
} from "../../src/modules/active-channel";
import { channelRegistry } from "../../src/services";

const PREFIX = "extensions.zotero.zotero-translator-next.";

/** 本地桩渠道：含 FAILME 标记的文本抛错，其余原样加前缀返回；不打网络 */
function stubChannel() {
  return {
    id: "mymemory" as const,
    name: "Stub",
    kind: "rule" as const,
    supportsStreaming: false,
    isConfigured: () => true,
    async translate(task: { sourceText: string }) {
      if (task.sourceText.includes("FAILME")) {
        throw new Error("stub fail");
      }
      return { text: `[stub] ${task.sourceText}` };
    },
  };
}

async function waitSettled(task: TranslateTaskInfo): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (!["waiting", "processing"].includes(task.status)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`任务未在超时内结束 status=${task.status}`);
}

describe("TranslateManager 按 readerContextId 定向", function () {
  let store: Record<string, string | number | boolean>;
  let cacheRow: Record<string, unknown> | null;
  let manager: TranslateManager;

  beforeEach(function () {
    resetExplicitChannelForTests();
    store = {
      [`${PREFIX}cacheEnabled`]: false,
      [`${PREFIX}targetLang`]: "zh-CN",
      [`${PREFIX}sourceLang`]: "auto",
      [`${PREFIX}channelsOrder`]: '["mymemory"]',
      [`${PREFIX}mymemory.enabled`]: true,
      [`${PREFIX}historyCapacity`]: 0,
    };
    cacheRow = null;
    (globalThis as unknown as { Zotero: unknown }).Zotero = {
      Prefs: {
        get: (key: string) => store[key],
        set: (key: string, value: string | number | boolean) => {
          store[key] = value;
        },
      },
      DB: {
        executeTransaction: async (cb: () => Promise<void>) => cb(),
        queryAsync: async () => [],
        rowQueryAsync: async () => cacheRow,
      },
    };
    (globalThis as unknown as { ztoolkit: unknown }).ztoolkit = {
      log: () => undefined,
    };
    channelRegistry.register(stubChannel() as never);
    manager = new TranslateManager();
  });

  afterEach(function () {
    resetExplicitChannelForTests();
    channelRegistry.invalidate("mymemory");
    delete (globalThis as unknown as { Zotero?: unknown }).Zotero;
    delete (globalThis as unknown as { ztoolkit?: unknown }).ztoolkit;
  });

  it("readerContextId 进入任务，最新/最近成功按上下文不跨标签", async function () {
    const taskA = await manager.translate({
      sourceText: "Alpha text",
      itemID: 42,
      readerContextId: "tab:a",
      channelId: "mymemory",
    });
    const taskB = await manager.translate({
      sourceText: "Beta text",
      itemID: 42,
      readerContextId: "tab:b",
      channelId: "mymemory",
    });
    await waitSettled(taskA);
    await waitSettled(taskB);

    expect(taskA.readerContextId).to.equal("tab:a");
    expect(taskA.status).to.equal("success");
    expect(taskB.status).to.equal("success");
    expect(manager.getLatestTaskByContext("tab:a")?.id).to.equal(taskA.id);
    expect(manager.getLatestTaskByContext("tab:b")?.id).to.equal(taskB.id);
    expect(manager.getLastSuccessTaskByContext("tab:a")?.id).to.equal(taskA.id);
    expect(manager.getLastSuccessTaskByContext("tab:b")?.id).to.equal(taskB.id);
    expect(manager.getTaskById(taskA.id)?.readerContextId).to.equal("tab:a");
  });

  it("某上下文只有失败任务时，最近成功任务不借用另一上下文", async function () {
    const ok = await manager.translate({
      sourceText: "Good text",
      readerContextId: "tab:ok",
      channelId: "mymemory",
    });
    await waitSettled(ok);
    const bad = await manager.translate({
      sourceText: "FAILME text",
      readerContextId: "tab:bad",
      channelId: "mymemory",
    });
    await waitSettled(bad);

    expect(bad.status).to.equal("fail");
    expect(manager.getLatestTaskByContext("tab:bad")?.id).to.equal(bad.id);
    expect(manager.getLastSuccessTaskByContext("tab:bad")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:ok")?.id).to.equal(ok.id);
    // 未知上下文返回 null，不回退到全局最新
    expect(manager.getLatestTaskByContext("tab:unknown")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:unknown")).to.equal(null);
  });

  it("不给 channelId 时按上下文的显式渠道解析", async function () {
    setExplicitChannelId("mymemory", "tab:chan");
    const task = await manager.translate({
      sourceText: "Channel routed text",
      readerContextId: "tab:chan",
    });
    await waitSettled(task);
    expect(task.channelId).to.equal("mymemory");
    expect(task.status).to.equal("success");
  });

  it("缓存命中任务同样携带 readerContextId", async function () {
    store[`${PREFIX}cacheEnabled`] = true;
    cacheRow = {
      translatedText: "[cache] cached text",
      engine: "mymemory",
      summary: null,
      itemID: 42,
    };
    const task = await manager.translate({
      sourceText: "Cache hit text",
      itemID: 42,
      readerContextId: "tab:cache",
      channelId: "mymemory",
    });
    expect(task.fromCache).to.equal(true);
    expect(task.translatedText).to.equal("[cache] cached text");
    expect(task.readerContextId).to.equal("tab:cache");
    expect(manager.getLastSuccessTaskByContext("tab:cache")?.id).to.equal(
      task.id,
    );
    expect(manager.getLastSuccessTaskByContext("tab:other")).to.equal(null);
  });

  it("订阅者能收到带上下文的任务更新，退订后不再收到", async function () {
    const seen: string[] = [];
    const unsub = manager.subscribe((t) => {
      if (t.readerContextId) seen.push(t.readerContextId);
    });
    const task = await manager.translate({
      sourceText: "Subscribed text",
      readerContextId: "tab:sub",
      channelId: "mymemory",
    });
    await waitSettled(task);
    expect(seen.length).to.be.greaterThan(0);
    expect(new Set(seen)).to.deep.equal(new Set(["tab:sub"]));
    unsub();
    const countAfterUnsub = seen.length;
    const task2 = await manager.translate({
      sourceText: "After unsub text",
      readerContextId: "tab:sub",
      channelId: "mymemory",
    });
    await waitSettled(task2);
    expect(seen.length).to.equal(countAfterUnsub);
  });

  it("releaseContext 后在途任务完成不写回 tasksByContext，recentTasks 仍可查", async function () {
    const pending = manager.translate({
      sourceText: "Inflight text",
      readerContextId: "tab:release",
      channelId: "mymemory",
    });
    // translate 已同步登记 waiting/processing，立即释放
    manager.releaseContext("tab:release");
    expect(manager.getLatestTaskByContext("tab:release")).to.equal(null);
    const task = await pending;
    await waitSettled(task);
    expect(task.status).to.equal("success");
    // 在途 emit 不复活索引
    expect(manager.getLatestTaskByContext("tab:release")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:release")).to.equal(null);
    // recentTasks 历史/查询兼容
    expect(manager.getTaskById(task.id)?.id).to.equal(task.id);
    expect(manager.getLatestTaskByContext()?.id).to.equal(task.id);
  });

  it("releaseContext tombstone 在终态后清理：同 ctx 新任务可重新登记", async function () {
    const pending = manager.translate({
      sourceText: "First text",
      readerContextId: "tab:reuse",
      channelId: "mymemory",
    });
    manager.releaseContext("tab:reuse");
    const first = await pending;
    await waitSettled(first);
    // tombstone 已随终态清除，后续同 id 新任务正常登记（不无限增长、不永久屏蔽）
    const second = await manager.translate({
      sourceText: "Second text",
      readerContextId: "tab:reuse",
      channelId: "mymemory",
    });
    await waitSettled(second);
    expect(manager.getLatestTaskByContext("tab:reuse")?.id).to.equal(second.id);
  });

  it("releaseContext 对未知/空上下文安全无副作用", async function () {
    manager.releaseContext("tab:never");
    manager.releaseContext(null);
    manager.releaseContext(undefined);
    const task = await manager.translate({
      sourceText: "After release noop",
      readerContextId: "tab:alive-after-release",
      channelId: "mymemory",
    });
    await waitSettled(task);
    expect(
      manager.getLatestTaskByContext("tab:alive-after-release")?.id,
    ).to.equal(task.id);
  });

  it("缓存查询期间 releaseContext：缓存命中返回后不复活索引，终态后同 ctx 新任务可登记", async function () {
    store[`${PREFIX}cacheEnabled`] = true;
    cacheRow = {
      translatedText: "[cache] delayed text",
      engine: "mymemory",
      summary: null,
      itemID: 42,
    };
    // 延迟 queryCache 返回：用可控 promise 卡住 rowQueryAsync（queryCache 的底层）
    let resolveCache!: (row: unknown) => void;
    const cachePromise = new Promise<unknown>((resolve) => {
      resolveCache = resolve;
    });
    const zotero = (globalThis as unknown as { Zotero: any }).Zotero;
    zotero.DB.rowQueryAsync = () => cachePromise;

    const pending = manager.translate({
      sourceText: "Delayed cache text",
      itemID: 42,
      readerContextId: "tab:delayed-release",
      channelId: "mymemory",
    });
    // 让 translate 跑到 await queryCache 后再释放（pending 已登记）
    await new Promise((r) => setTimeout(r, 0));
    manager.releaseContext("tab:delayed-release");

    resolveCache(cacheRow);
    const task = await pending;

    expect(task.fromCache).to.equal(true);
    expect(task.status).to.equal("success");
    // 已释放上下文不得被这次缓存命中复活
    expect(manager.getLatestTaskByContext("tab:delayed-release")).to.equal(
      null,
    );
    expect(manager.getLastSuccessTaskByContext("tab:delayed-release")).to.equal(
      null,
    );
    // recent 查询的兼容行为按设计保留
    expect(manager.getTaskById(task.id)?.id).to.equal(task.id);
    expect(manager.getLatestTaskByContext()?.id).to.equal(task.id);
    expect(manager.getLastSuccessTaskByContext()?.id).to.equal(task.id);

    // 终态后 tombstone 已清理：同 ctx 的新缓存命中任务可正常登记（不永久屏蔽）
    zotero.DB.rowQueryAsync = async () => cacheRow;
    const second = await manager.translate({
      sourceText: "Delayed cache text 2",
      itemID: 42,
      readerContextId: "tab:delayed-release",
      channelId: "mymemory",
    });
    expect(second.fromCache).to.equal(true);
    expect(manager.getLatestTaskByContext("tab:delayed-release")?.id).to.equal(
      second.id,
    );
    expect(
      manager.getLastSuccessTaskByContext("tab:delayed-release")?.id,
    ).to.equal(second.id);
  });

  it("连续 releaseContext：第二次空释放不抹掉已登记 tombstone（队列+当前在途合并）", async function () {
    // 用可控渠道卡住首个任务，让同 ctx 第二个任务留在队列中，
    // 使释放时同时存在 current 与 queue 两类在途任务。
    let releaseChannel!: () => void;
    const gate = new Promise<void>((r) => {
      releaseChannel = r;
    });
    const blocking = {
      id: "mymemory" as const,
      name: "Blocking",
      kind: "rule" as const,
      supportsStreaming: false,
      isConfigured: () => true,
      async translate(task: { sourceText: string }) {
        await gate;
        return { text: `[blocked] ${task.sourceText}` };
      },
    };
    channelRegistry.register(blocking as never);

    const first = manager.translate({
      sourceText: "Queued first",
      readerContextId: "tab:double-release",
      channelId: "mymemory",
    });
    const second = manager.translate({
      sourceText: "Queued second",
      readerContextId: "tab:double-release",
      channelId: "mymemory",
    });
    // 首个已进入执行（current），第二个在队列；两次释放应把两者都并入 tombstone
    manager.releaseContext("tab:double-release");
    manager.releaseContext("tab:double-release");
    expect(manager.getLatestTaskByContext("tab:double-release")).to.equal(null);

    releaseChannel();
    const [task1, task2] = await Promise.all([first, second]);
    await waitSettled(task1);
    await waitSettled(task2);
    expect(task1.status).to.equal("success");
    expect(task2.status).to.equal("success");
    // 两次在途任务的终态 emit 都不得复活已释放上下文的索引
    expect(manager.getLatestTaskByContext("tab:double-release")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:double-release")).to.equal(
      null,
    );
    expect(manager.getTaskById(task1.id)?.id).to.equal(task1.id);
    expect(manager.getTaskById(task2.id)?.id).to.equal(task2.id);

    // 终态后 tombstone 清空：同 ctx 新任务可重新登记
    const third = await manager.translate({
      sourceText: "After tombstone cleared",
      readerContextId: "tab:double-release",
      channelId: "mymemory",
    });
    await waitSettled(third);
    expect(manager.getLatestTaskByContext("tab:double-release")?.id).to.equal(
      third.id,
    );
  });

  it("空释放合并：pending 已被任务接管（不在队列/当前/pending 表）时，再次释放不抹掉旧 tombstone", async function () {
    // 白盒构造「第二次释放时无新可发现的在途任务」的时序：
    // 缓存查询 pending 已登记并释放登记 tombstone 后，pending 表中该 id
    // 被移除（模拟任务对象已接管但尚未进入 queue/current 的间隙）。
    // 此时 releaseContext 计算出的 inflight 为空，但必须保留旧 tombstone，
    // 否则缓存命中任务 emit 时会把已释放上下文重新写回索引。
    store[`${PREFIX}cacheEnabled`] = true;
    cacheRow = {
      translatedText: "[cache] merged tombstone",
      engine: "mymemory",
      summary: null,
      itemID: 42,
    };
    let resolveCache!: (row: unknown) => void;
    const cachePromise = new Promise<unknown>((r) => {
      resolveCache = r;
    });
    const zotero = (globalThis as unknown as { Zotero: any }).Zotero;
    zotero.DB.rowQueryAsync = () => cachePromise;

    const pending = manager.translate({
      sourceText: "Merged tombstone text",
      itemID: 42,
      readerContextId: "tab:merge-empty",
      channelId: "mymemory",
    });
    await new Promise((r) => setTimeout(r, 0));
    manager.releaseContext("tab:merge-empty");
    // pending 被「接管」：从 pending 表移除，此后释放再也发现不了该在途 id
    (manager as any).pendingByContext.delete("tab:merge-empty");
    // 第二次释放：本次 inflight 为空，只能靠与旧 tombstone 合并才不丢
    manager.releaseContext("tab:merge-empty");

    resolveCache(cacheRow);
    const task = await pending;
    expect(task.fromCache).to.equal(true);
    expect(task.status).to.equal("success");
    expect(manager.getLatestTaskByContext("tab:merge-empty")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:merge-empty")).to.equal(
      null,
    );
    expect(manager.getTaskById(task.id)?.id).to.equal(task.id);
  });

  it("pending 场景连续释放：缓存查询期间两次释放仍不复活索引，终态后可重新登记", async function () {
    store[`${PREFIX}cacheEnabled`] = true;
    cacheRow = {
      translatedText: "[cache] pending double release",
      engine: "mymemory",
      summary: null,
      itemID: 42,
    };
    let resolveCache!: (row: unknown) => void;
    const cachePromise = new Promise<unknown>((r) => {
      resolveCache = r;
    });
    const zotero = (globalThis as unknown as { Zotero: any }).Zotero;
    zotero.DB.rowQueryAsync = () => cachePromise;

    const pending = manager.translate({
      sourceText: "Pending double release text",
      itemID: 42,
      readerContextId: "tab:pending-double",
      channelId: "mymemory",
    });
    await new Promise((r) => setTimeout(r, 0));
    // 缓存仍在查询中（pending 在途）：连续释放两次都应保留 pending tombstone
    manager.releaseContext("tab:pending-double");
    manager.releaseContext("tab:pending-double");

    resolveCache(cacheRow);
    const task = await pending;
    expect(task.fromCache).to.equal(true);
    expect(manager.getLatestTaskByContext("tab:pending-double")).to.equal(null);
    expect(manager.getLastSuccessTaskByContext("tab:pending-double")).to.equal(
      null,
    );

    zotero.DB.rowQueryAsync = async () => cacheRow;
    const second = await manager.translate({
      sourceText: "Pending double release text 2",
      itemID: 42,
      readerContextId: "tab:pending-double",
      channelId: "mymemory",
    });
    expect(manager.getLatestTaskByContext("tab:pending-double")?.id).to.equal(
      second.id,
    );
  });
});
