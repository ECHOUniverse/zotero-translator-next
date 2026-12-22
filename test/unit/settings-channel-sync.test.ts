import { expect } from "chai";
import {
  CHANNEL_CONFIG_PREF_KEYS,
  attachChannelConfigSync,
  isChannelConfigPrefKey,
  notifyChannelConfigChanged,
} from "../../src/modules/settings";
import { subscribeChannelPrefsChanged } from "../../src/modules/active-channel";
import { channelRegistry } from "../../src/services";

class FakePrefsDoc {
  __ztrChannelConfigSyncAttached?: boolean;
  private handlers = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, handler: (event: any) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }

  dispatch(type: string, target: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) {
      handler({ type, target });
    }
  }

  listenerCount(): number {
    let n = 0;
    for (const list of this.handlers.values()) n += list.length;
    return n;
  }
}

function fakeInput(preference: string | null): any {
  return {
    value: "x",
    getAttribute: (name: string) => (name === "preference" ? preference : null),
  };
}

describe("settings channel-config sync", function () {
  afterEach(function () {
    channelRegistry.invalidate();
  });

  it("渠道配置偏好键被识别，非渠道配置不被识别", function () {
    for (const key of CHANNEL_CONFIG_PREF_KEYS) {
      expect(isChannelConfigPrefKey(key), key).to.equal(true);
    }
    expect(isChannelConfigPrefKey("bing.azureKey")).to.equal(true);
    expect(isChannelConfigPrefKey("deepseek.model")).to.equal(true);
    expect(isChannelConfigPrefKey("qwenmt.domains")).to.equal(true);
    expect(isChannelConfigPrefKey("targetLang")).to.equal(false);
    expect(isChannelConfigPrefKey("sourceLang")).to.equal(false);
    expect(isChannelConfigPrefKey("summary.model")).to.equal(false);
    expect(isChannelConfigPrefKey("translate.timeout")).to.equal(false);
    expect(isChannelConfigPrefKey(null)).to.equal(false);
  });

  it("渠道配置输入的 input/change/command 触发回调并挂监听，重复挂接幂等", function () {
    const doc = new FakePrefsDoc();
    let calls = 0;
    attachChannelConfigSync(doc, () => {
      calls++;
    });
    attachChannelConfigSync(doc, () => {
      calls++;
    });
    expect(doc.listenerCount()).to.equal(3);

    doc.dispatch("input", fakeInput("bing.azureKey"));
    doc.dispatch("change", fakeInput("deepseek.apiKey"));
    doc.dispatch("command", fakeInput("tencent.secretKey"));
    expect(calls).to.equal(3);
  });

  it("非渠道配置输入（如目标语言）不触发回调", function () {
    const doc = new FakePrefsDoc();
    let calls = 0;
    attachChannelConfigSync(doc, () => {
      calls++;
    });

    doc.dispatch("input", fakeInput("targetLang"));
    doc.dispatch("change", fakeInput("translate.timeout"));
    doc.dispatch("command", fakeInput(null));
    expect(calls).to.equal(0);
  });

  it("默认通知路径同时失效缓存渠道服务并广播给已打开侧栏", function () {
    const stub: any = { id: "stub-channel-sync-test" };
    channelRegistry.register(stub);
    expect(channelRegistry.get(stub.id)).to.equal(stub);

    let broadcasts = 0;
    const unsubscribe = subscribeChannelPrefsChanged(() => {
      broadcasts++;
    });
    try {
      const doc = new FakePrefsDoc();
      attachChannelConfigSync(doc);
      doc.dispatch("change", fakeInput("bing.azureRegion"));
    } finally {
      unsubscribe();
    }
    expect(broadcasts).to.equal(1);
    expect(channelRegistry.get(stub.id)).to.equal(null);
  });

  it("notifyChannelConfigChanged 直接调用也失效缓存并广播", function () {
    const stub: any = { id: "stub-channel-sync-direct" };
    channelRegistry.register(stub);
    let broadcasts = 0;
    const unsubscribe = subscribeChannelPrefsChanged(() => {
      broadcasts++;
    });
    try {
      notifyChannelConfigChanged();
    } finally {
      unsubscribe();
    }
    expect(broadcasts).to.equal(1);
    expect(channelRegistry.get(stub.id)).to.equal(null);
  });
});
