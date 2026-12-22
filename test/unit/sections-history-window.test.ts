import { expect } from "chai";
import { pickHistoryMainWindow } from "../../src/ui/sections";

function fakeMainWindow(
  name: string,
  opts: { closed?: boolean; focused?: boolean; noOpenDialog?: boolean } = {},
): any {
  const win: any = {
    name,
    closed: opts.closed ?? false,
    document: { hasFocus: () => opts.focused ?? false },
  };
  if (!opts.noOpenDialog) {
    win.openDialog = () => win;
  }
  return win;
}

function fakeMediator(
  opts: {
    recent?: any;
    enumerated?: any[];
  } = {},
): any {
  return {
    getMostRecentWindow: (type: string | null) =>
      type === "navigator:browser" ? (opts.recent ?? null) : null,
    getEnumerator: (type: string | null) => {
      const items = type === "navigator:browser" ? (opts.enumerated ?? []) : [];
      let i = 0;
      return {
        hasMoreElements: () => i < items.length,
        getNext: () => items[i++],
      };
    },
  };
}

describe("pickHistoryMainWindow", function () {
  it("发起窗口可用时保持原行为，用发起窗口", function () {
    const from = fakeMainWindow("from");
    const recent = fakeMainWindow("recent");
    const picked = pickHistoryMainWindow(from, fakeMediator({ recent }), [
      fakeMainWindow("first"),
    ]);
    expect(picked).to.equal(from);
  });

  it("发起窗口不可用时优先 mediator 最近浏览器窗口（优先于首个/焦点窗口）", function () {
    const recent = fakeMainWindow("recent");
    const focused = fakeMainWindow("focused", { focused: true });
    const first = fakeMainWindow("first");
    const picked = pickHistoryMainWindow(
      fakeMainWindow("closed-from", { closed: true }),
      fakeMediator({ recent, enumerated: [focused, first] }),
      [first, focused],
    );
    expect(picked).to.equal(recent);
  });

  it("最近窗口不可用时选焦点窗口（先 mediator 枚举，再主窗口列表）", function () {
    const focusedInList = fakeMainWindow("focused-list", { focused: true });
    const first = fakeMainWindow("first");
    const mediator = fakeMediator({
      recent: fakeMainWindow("closed-recent", { closed: true }),
      enumerated: [first],
    });
    expect(
      pickHistoryMainWindow(null, mediator, [first, focusedInList]),
    ).to.equal(focusedInList);

    const focusedInMediator = fakeMainWindow("focused-med", {
      focused: true,
    });
    const mediator2 = fakeMediator({ enumerated: [first, focusedInMediator] });
    expect(
      pickHistoryMainWindow(undefined, mediator2, [first, focusedInList]),
    ).to.equal(focusedInMediator);
  });

  it("无最近/焦点窗口时回落到第一个可用主窗口；全部不可用返回 null", function () {
    const closed = fakeMainWindow("closed", { closed: true });
    const noDialog = fakeMainWindow("no-dialog", { noOpenDialog: true });
    const usable = fakeMainWindow("usable");
    expect(
      pickHistoryMainWindow(null, fakeMediator(), [closed, noDialog, usable]),
    ).to.equal(usable);
    expect(
      pickHistoryMainWindow(null, fakeMediator(), [closed, noDialog]),
    ).to.equal(null);
    expect(pickHistoryMainWindow(null, null, [])).to.equal(null);
  });
});
