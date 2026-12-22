import { expect } from "chai";
import { installPreferencesLoader } from "../../src/windows/preferencesWindow";

type PrefsHooksInstance = {
  hooks: { onPrefsEvent: (type: string, data: any) => void };
};

class FakeElement {
  readonly descendants = new Set<unknown>();

  constructor(public id: string) {}

  contains(node: unknown): boolean {
    return node === this || this.descendants.has(node);
  }
}

class FakeDocument {
  readyState = "complete";
  private elements = new Map<string, FakeElement>();
  private listeners: Array<{
    type: string;
    handler: (event: any) => void;
    capture: boolean;
  }> = [];

  addEventListener(
    type: string,
    handler: (event: any) => void,
    capture?: boolean,
  ): void {
    this.listeners.push({ type, handler, capture: Boolean(capture) });
  }

  removeEventListener(
    type: string,
    handler: (event: any) => void,
    capture?: boolean,
  ): void {
    this.listeners = this.listeners.filter(
      (l) =>
        !(
          l.type === type &&
          l.handler === handler &&
          l.capture === Boolean(capture)
        ),
    );
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  addElement(element: FakeElement): FakeElement {
    this.elements.set(element.id, element);
    return element;
  }

  dispatchLoad(target: unknown): void {
    for (const listener of [...this.listeners]) {
      if (listener.type === "load" && listener.capture) {
        listener.handler({ type: "load", target });
      }
    }
  }

  loadListenerCount(): number {
    return this.listeners.filter((l) => l.type === "load").length;
  }
}

class FakeWindow {
  __ztrPrefsLoadFired?: boolean;
  timerCalls = 0;

  setTimeout(): void {
    // 记录调用以证明实现不再调度任何定时器兜底（不执行回调）
    this.timerCalls++;
  }
}

function makeInstance(
  calls: Array<{ type: string; data: any }>,
): PrefsHooksInstance {
  return {
    hooks: {
      onPrefsEvent: (type: string, data: any) => {
        calls.push({ type, data });
      },
    },
  };
}

describe("preferencesWindow installPreferencesLoader", function () {
  it("无定时器兜底：root 已存在但无匹配 load 事件时不初始化，也不调度定时器", function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    doc.addElement(new FakeElement("ztr-channel-order"));
    installPreferencesLoader(doc, win, () => makeInstance(calls));

    expect(calls).to.have.lengthOf(0);
    expect(win.timerCalls).to.equal(0);
    expect(win.__ztrPrefsLoadFired).to.equal(undefined);

    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(1);
    expect(calls[0].type).to.equal("load");
    expect(calls[0].data.window).to.equal(win);
    expect(win.timerCalls).to.equal(0);
  });

  it("片段外 linkset 的 load 不初始化；向 #ztr-prefs-root 派发的 load 只初始化一次并移除监听", function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    doc.addElement(new FakeElement("ztr-channel-order"));
    const linkset = new FakeElement("linkset");
    installPreferencesLoader(doc, win, () => makeInstance(calls));

    doc.dispatchLoad(linkset);
    expect(calls).to.have.lengthOf(0);
    expect(win.__ztrPrefsLoadFired).to.equal(undefined);

    doc.dispatchLoad(root);
    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(1);
    expect(win.__ztrPrefsLoadFired).to.equal(true);
    expect(doc.loadListenerCount()).to.equal(0);
  });

  it("关键容器不可用时不初始化，容器就绪后可经后续事件初始化", function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    installPreferencesLoader(doc, win, () => makeInstance(calls));

    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(0);
    expect(win.__ztrPrefsLoadFired).to.equal(undefined);

    doc.addElement(new FakeElement("ztr-channel-order"));
    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(1);
  });

  it("取不到插件实例时不标记已初始化，后续事件可重试成功", function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    let instance: PrefsHooksInstance | null = null;
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    doc.addElement(new FakeElement("ztr-channel-order"));
    installPreferencesLoader(doc, win, () => instance);

    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(0);
    expect(win.__ztrPrefsLoadFired).to.equal(undefined);
    expect(doc.loadListenerCount()).to.equal(1);

    instance = makeInstance(calls);
    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(1);
    expect(win.__ztrPrefsLoadFired).to.equal(true);
  });

  it("初始化同步抛错时回滚标记并保留监听，后续 load 可重试成功且只初始化一次", function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    let shouldThrow = true;
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    doc.addElement(new FakeElement("ztr-channel-order"));
    installPreferencesLoader(doc, win, () => ({
      hooks: {
        onPrefsEvent: (type: string, data: any) => {
          calls.push({ type, data });
          if (shouldThrow) throw new Error("init failed");
        },
      },
    }));

    doc.dispatchLoad(root);
    expect(win.__ztrPrefsLoadFired).to.not.equal(true);
    expect(doc.loadListenerCount()).to.equal(1);

    shouldThrow = false;
    doc.dispatchLoad(root);
    expect(win.__ztrPrefsLoadFired).to.equal(true);
    expect(doc.loadListenerCount()).to.equal(0);
    expect(calls).to.have.lengthOf(2);

    doc.dispatchLoad(root);
    expect(calls).to.have.lengthOf(2);
  });

  it("onPrefsEvent 返回被拒绝的 Promise 时回滚标记、保留监听且不让拒绝逃逸，后续可重试", async function () {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const calls: Array<{ type: string; data: any }> = [];
    let shouldReject = true;
    const root = doc.addElement(new FakeElement("ztr-prefs-root"));
    doc.addElement(new FakeElement("ztr-channel-order"));
    installPreferencesLoader(doc, win, () => ({
      hooks: {
        onPrefsEvent: (type: string, data: any) => {
          calls.push({ type, data });
          return shouldReject
            ? Promise.reject(new Error("async init failed"))
            : Promise.resolve();
        },
      } as unknown as PrefsHooksInstance["hooks"],
    }));

    doc.dispatchLoad(root);
    await Promise.resolve();
    await Promise.resolve();
    expect(win.__ztrPrefsLoadFired).to.equal(false);
    expect(doc.loadListenerCount()).to.equal(1);

    shouldReject = false;
    doc.dispatchLoad(root);
    await Promise.resolve();
    await Promise.resolve();
    expect(win.__ztrPrefsLoadFired).to.equal(true);
    expect(doc.loadListenerCount()).to.equal(0);
    expect(calls).to.have.lengthOf(2);
  });
});
