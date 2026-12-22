import { expect } from "chai";
import {
  notifyChannelPrefsChanged,
  resetExplicitChannelForTests,
  resolveActiveChannelId,
  setExplicitChannelId,
  subscribeChannelPrefsChanged,
} from "../../src/modules/active-channel";
import { channelRegistry } from "../../src/services";
import { configureExplicitChannelStore } from "../../src/modules/active-channel";
import { ReaderContextStore } from "../../src/modules/reader-context";

const PREFIX = "extensions.zotero.zotero-translator-next.";

describe("active-channel", function () {
  let store: Record<string, string | number | boolean>;

  beforeEach(function () {
    resetExplicitChannelForTests();
    channelRegistry.invalidate();
    store = {
      [`${PREFIX}channelsOrder`]: '["bing","mymemory","deepseek","tencent"]',
      [`${PREFIX}mymemory.enabled`]: true,
      [`${PREFIX}bing.enabled`]: true,
      [`${PREFIX}bing.mode`]: "edge",
      [`${PREFIX}bing.azureKey`]: "",
      [`${PREFIX}deepseek.enabled`]: true,
      [`${PREFIX}deepseek.apiKey`]: "",
      [`${PREFIX}deepseek.baseURL`]: "https://api.deepseek.com",
      [`${PREFIX}tencent.enabled`]: true,
      [`${PREFIX}tencent.secretId`]: "",
      [`${PREFIX}tencent.secretKey`]: "",
    };
    (globalThis as unknown as { Zotero: unknown }).Zotero = {
      Prefs: {
        get: (key: string) => store[key],
        set: (key: string, value: string | number | boolean) => {
          store[key] = value;
        },
      },
    };
  });

  afterEach(function () {
    configureExplicitChannelStore(null);
    resetExplicitChannelForTests();
    channelRegistry.invalidate();
    delete (globalThis as unknown as { Zotero?: unknown }).Zotero;
  });

  it("未点选时返回顺序中第一个已启用且已配置的渠道", function () {
    expect(resolveActiveChannelId()).to.equal("bing");
  });

  it("用户点选后粘住该渠道", function () {
    setExplicitChannelId("mymemory");
    expect(resolveActiveChannelId()).to.equal("mymemory");
  });

  it("点选渠道被禁用或未配置时回落到第一个可用渠道", function () {
    setExplicitChannelId("deepseek");
    store[`${PREFIX}deepseek.enabled`] = false;
    channelRegistry.invalidate();
    expect(resolveActiveChannelId()).to.equal("bing");
  });

  it("notifyChannelPrefsChanged 触发订阅回调", function () {
    let called = 0;
    const unsub = subscribeChannelPrefsChanged(() => {
      called++;
    });
    notifyChannelPrefsChanged();
    unsub();
    expect(called).to.equal(1);
  });

  it("按上下文显式选择互不干扰，不带上下文仍走默认层（旧接口兼容）", function () {
    setExplicitChannelId("mymemory", "tab:a");
    setExplicitChannelId("bing", "tab:b");
    expect(resolveActiveChannelId("tab:a")).to.equal("mymemory");
    expect(resolveActiveChannelId("tab:b")).to.equal("bing");
    // 未点选的上下文回退默认层/第一个可用渠道（bing 排第一），不借用 a/b 的选择
    expect(resolveActiveChannelId("tab:c")).to.equal("bing");
    expect(resolveActiveChannelId()).to.equal("bing");
    // 旧接口写入默认层不影响已点选的上下文
    setExplicitChannelId("mymemory");
    expect(resolveActiveChannelId()).to.equal("mymemory");
    expect(resolveActiveChannelId("tab:b")).to.equal("bing");
  });

  it("某上下文的显式渠道失效时仅该上下文回落，其余上下文不受影响", function () {
    setExplicitChannelId("deepseek", "tab:a");
    setExplicitChannelId("mymemory", "tab:b");
    // deepseek 被禁用后不可用（与既有回落用例同一失效方式）
    store[`${PREFIX}deepseek.enabled`] = false;
    channelRegistry.invalidate();
    expect(resolveActiveChannelId("tab:a")).to.equal("bing");
    expect(resolveActiveChannelId("tab:b")).to.equal("mymemory");
  });

  it("装配 ReaderContextStore 后按上下文选择落入该存储", function () {
    const contexts = new ReaderContextStore();
    configureExplicitChannelStore(contexts);
    setExplicitChannelId("mymemory", "tab:store");
    expect(contexts.getExplicitChannelId("tab:store")).to.equal("mymemory");
    expect(resolveActiveChannelId("tab:store")).to.equal("mymemory");
    expect(resolveActiveChannelId("tab:other")).to.equal("bing");
  });

  it("装配前按上下文写入：configure 时合并进注入 store 并清空 pending", function () {
    // beforeEach 已重置且未装配 store：写入先进入 pending 暂存
    setExplicitChannelId("mymemory", "ctx:pending-1");
    setExplicitChannelId("bing", "ctx:pending-2");
    expect(resolveActiveChannelId("ctx:pending-1")).to.equal("mymemory");

    const contexts = new ReaderContextStore();
    configureExplicitChannelStore(contexts);
    expect(contexts.getExplicitChannelId("ctx:pending-1")).to.equal("mymemory");
    expect(contexts.getExplicitChannelId("ctx:pending-2")).to.equal("bing");
    expect(resolveActiveChannelId("ctx:pending-1")).to.equal("mymemory");

    // pending 已清空：换一个全新 store 装配不会重复合并旧写入
    const fresh = new ReaderContextStore();
    configureExplicitChannelStore(fresh);
    expect(fresh.getExplicitChannelId("ctx:pending-1")).to.equal(null);
    expect(resolveActiveChannelId("ctx:pending-1")).to.equal("bing");
    // 装配后新写入直接进当前 store
    setExplicitChannelId("mymemory", "ctx:pending-1");
    expect(fresh.getExplicitChannelId("ctx:pending-1")).to.equal("mymemory");
  });
});
