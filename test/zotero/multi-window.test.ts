import { assert } from "chai";
import { config } from "../../package.json";
import {
  allBrowserWindows,
  createOrFindLibraryTab,
  dismissTabByID,
  closeReaderTab,
  countHistoryWindows,
  createTestAttachment,
  expandReaderUI,
  openReaderForAttachment,
  pickMainWindow,
  sectionForReader,
  selectedIsLibrary,
  skipWithReason,
  waitForTabLoad,
} from "./helpers/open-reader";
import { getReaderForWindow } from "../../src/modules/window-context";

/**
 * Zotero 10/11 多窗口适配集成测试（真实 Zotero 进程内运行，只用公开 API）。
 *
 * 覆盖：同文献双标签隔离与共享、多主窗口、无库视图 reader-only 主窗口、
 * 多库标签、独立阅读器窗口（Zotero 10 面板 / Zotero 11 主窗口形态）、
 * 标签跨窗口移动（moveToWindow）、后台卸载重建（unload）、历史单例（含竞态）。
 * Zotero 11 专属能力一律先能力检测：API 不存在时明确 skip 并写明原因；
 * API 存在时必须走真实断言，不允许无断言跳过。
 * 阅读器上下文 id 按不透明标识使用（稳定跟随同一 reader 实例），不断言其字符串格式。
 */

function pluginInstance(): any {
  return (Zotero as any)[config.addonInstance];
}

/** 在插件实例的同一份 registry 上注册本地桩渠道（不打网络；测试 bundle 与插件 bundle 不是同一单例） */
function registerStubChannel(instance: any): any {
  const registry = instance.data.channelRegistry;
  registry.register({
    id: "mymemory",
    name: "Stub",
    kind: "rule",
    supportsStreaming: false,
    isConfigured: () => true,
    async translate(task: { sourceText: string }) {
      return { text: `[stub] ${task.sourceText}` };
    },
  });
  return registry;
}

async function waitFor(
  probe: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string | (() => string),
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      if (await probe()) return;
    } catch (e) {
      lastError = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const labelText = typeof label === "function" ? label() : label;
  throw new Error(
    `等待超时: ${labelText}${lastError ? ` (last probe error: ${lastError})` : ""}`,
  );
}

async function waitTaskSettled(task: any): Promise<any> {
  await waitFor(
    () => !["waiting", "processing"].includes(task.status),
    45000,
    `任务结束 (当前 status=${task.status})`,
  );
  return task;
}

function cardText(section: HTMLElement | null): string {
  return (
    section
      ?.querySelector(".ztr-result .ztr-result-text")
      ?.textContent?.trim() ?? ""
  );
}

function cardTextOf(win: any, reader: any): string {
  return cardText(sectionForReader(win, reader));
}

/** 共享的清理：失效桩渠道、清选区、删条目历史与条目本身 */
async function cleanupItem(
  instance: any,
  registry: any,
  parent: any,
): Promise<void> {
  try {
    registry?.invalidate?.("mymemory");
  } catch {
    // 忽略（清理）
  }
  try {
    instance?.data?.selection?.clear?.(parent.id);
  } catch {
    // 忽略（清理）
  }
  try {
    const { deleteHistoryByItem } = await import("../../src/modules/history");
    await deleteHistoryByItem(parent.id);
  } catch {
    // 忽略（清理）
  }
  try {
    if (typeof parent.deleteTx === "function") await parent.deleteTx();
    else if (typeof parent.delete === "function") await parent.delete();
  } catch {
    // 忽略（清理）
  }
}

async function closeWindow(win: any): Promise<void> {
  if (!win) return;
  try {
    if (!win.closed) win.close?.();
  } catch {
    // 忽略（清理）
  }
  await waitFor(
    () => {
      try {
        if (win.closed) return true;
        const wins = ((Zotero as any).getMainWindows?.() ?? []) as any[];
        return !wins.includes(win);
      } catch {
        return true;
      }
    },
    10000,
    "窗口关闭后应脱离主窗口列表",
  ).catch(() => undefined);
}

/** 打开第二主窗口（能力检测由调用方负责）；优先用返回值，否则轮询主窗口列表差集 */
async function openSecondMainWindow(firstWin: any): Promise<any> {
  const before = new Set<any>(
    (((Zotero as any).getMainWindows?.() ?? []) as any[]).filter(
      (w: any) => w && !w.closed,
    ),
  );
  try {
    const returned = (Zotero as any).openMainWindow?.();
    if (returned && typeof returned.then === "function") await returned;
  } catch {
    // 返回值不可用时改走主窗口列表发现
  }
  let win2: any = null;
  await waitFor(
    () => {
      const fresh = (
        ((Zotero as any).getMainWindows?.() ?? []) as any[]
      ).filter((w: any) => w && !w.closed && !before.has(w) && w !== firstWin);
      win2 =
        fresh.find((w: any) => w.Zotero_Tabs && w.ZoteroPane) ??
        fresh[0] ??
        null;
      return Boolean(win2);
    },
    15000,
    "openMainWindow 后主窗口列表应出现新窗口",
  );
  return win2;
}

function clickHistoryButton(win: any, reader: any): void {
  const section = sectionForReader(win, reader);
  const btn = Array.from(
    section?.querySelectorAll(".ztr-history-tools .ztr-icon-btn") ?? [],
  ).find((b: any) => String(b.textContent).includes("📚"));
  assert.ok(btn, "应能找到历史窗口按钮");
  (btn as HTMLElement).click();
}

/** 历史窗口当前激活分组的条目 id（公开 DOM：.ztr-window-tab.active 的 data-item-id） */
function historyActiveItemID(historyWin: any): string | null {
  const el = historyWin?.document?.querySelector(".ztr-window-tab.active");
  return el?.getAttribute?.("data-item-id") ?? el?.dataset?.itemID ?? null;
}

/** 历史窗口内容区标题（公开 DOM：.ztr-window-item-title） */
function historyItemTitle(historyWin: any): string {
  return (
    historyWin?.document
      ?.querySelector(".ztr-window-item-title")
      ?.textContent?.trim() ?? ""
  );
}

/** 为指定条目预置一条历史，使其在历史窗口分组中真实存在（否则无法验证切条目） */
async function seedHistoryForItem(
  itemID: number,
  sourceText: string,
): Promise<void> {
  const { addHistory, hashSource } = await import("../../src/modules/history");
  await addHistory({
    itemID,
    sourceHash: hashSource(sourceText),
    sourceText,
    formattedText: null,
    translatedText: `[stub] ${sourceText}`,
    summary: null,
    sourceLang: "auto",
    targetLang: "zh-CN",
    engine: "mymemory" as any,
  });
}

describe("multi-window adaptation", function () {
  this.timeout(600000);

  describe("同文献双标签", function () {
    it("任务/渠道/卡片隔离，历史与选区按条目共享，后台标签绑定自身 tabID", async function () {
      const win = pickMainWindow() as any;
      if (!win?.ZoteroPane) {
        skipWithReason(this, "无可用主窗口/ZoteroPane，无法验证同文献双标签");
      }
      const instance = pluginInstance();
      assert.ok(instance?.data?.readerContexts, "插件应装配 readerContexts");
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const selection = instance.data.selection;
      const registry = registerStubChannel(instance);
      const { parent, attachment } = await createTestAttachment(
        `ZTR Dual ${Date.now()}`,
      );
      let readerA: any = null;
      let readerB: any = null;
      let createdLibTabID: string | null = null;
      try {
        const openedA = await openReaderForAttachment(win, attachment, {
          window: win,
        });
        readerA = openedA.reader;
        // 同文献双开只用 allowDuplicate + window（Reader.open 的 tabID 选项
        // 仅用于加载已存在的未加载 tab，禁止传自造 tabID）
        const openedB = await openReaderForAttachment(win, attachment, {
          allowDuplicate: true,
          window: win,
        });
        readerB = openedB.reader;
        // 拿不到第二个不同实例/标签必须失败，不允许静默 skip
        assert.ok(
          readerA?.tabID && readerB?.tabID,
          `双开应得到两个带 tabID 的 reader 实例 (A=${String(readerA?.tabID)} B=${String(readerB?.tabID)})`,
        );
        assert.notEqual(readerB, readerA, "双开应得到两个不同 reader 实例");
        assert.notEqual(
          readerB.tabID,
          readerA.tabID,
          "双开应得到两个不同 tabID",
        );
        const ctxA = contexts.getOrCreateForReader(readerA);
        const ctxB = contexts.getOrCreateForReader(readerB);
        assert.notEqual(ctxA.id, ctxB.id, "双标签应是两份阅读器上下文");

        // 后台/非选中标签区块仍绑定自身 tabID（切换之外也能按 tabID 定位）
        const sectionA = sectionForReader(win, readerA);
        const sectionB = sectionForReader(win, readerB);
        assert.ok(sectionA && sectionB, "双标签区块都应能按 tabID 定位");
        assert.notEqual(sectionA, sectionB, "双标签区块应是两个不同元素");
        assert.equal(
          sectionA?.closest("[data-tab-id]")?.getAttribute("data-tab-id"),
          readerA.tabID,
        );
        assert.equal(
          sectionB?.closest("[data-tab-id]")?.getAttribute("data-tab-id"),
          readerB.tabID,
        );

        selection.add(parent.id, {
          pageIndex: 0,
          pageLabel: "p. 1",
          text: "shared region",
        });

        // 后台标签 A 任务（B 当前选中）与前台 B 任务都应成功且定向各自上下文
        const sourceA = `DualA source ${Date.now()}`;
        const taskA = await translate.translate({
          sourceText: sourceA,
          itemID: parent.id,
          readerContextId: ctxA.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(taskA);
        assert.equal(
          taskA.status,
          "success",
          `A 任务应成功: ${taskA.error ?? ""}`,
        );

        const sourceB = `DualB source ${Date.now()}`;
        const taskB = await translate.translate({
          sourceText: sourceB,
          itemID: parent.id,
          readerContextId: ctxB.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(taskB);
        assert.equal(
          taskB.status,
          "success",
          `B 任务应成功: ${taskB.error ?? ""}`,
        );

        assert.equal(translate.getLatestTaskByContext(ctxA.id)?.id, taskA.id);
        assert.equal(translate.getLatestTaskByContext(ctxB.id)?.id, taskB.id);
        assert.equal(
          translate.getLastSuccessTaskByContext(ctxA.id)?.id,
          taskA.id,
        );
        assert.equal(
          translate.getLastSuccessTaskByContext(ctxB.id)?.id,
          taskB.id,
        );
        await waitFor(
          () =>
            contexts.getById(ctxA.id)?.lastSuccessTask?.id === taskA.id &&
            contexts.getById(ctxB.id)?.lastSuccessTask?.id === taskB.id,
          10000,
          "双标签上下文镜像各自的最近成功任务",
        );

        contexts.setExplicitChannelId(ctxA.id, "mymemory");
        assert.equal(contexts.getExplicitChannelId(ctxA.id), "mymemory");
        assert.equal(contexts.getExplicitChannelId(ctxB.id), null);

        const { getHistoryByItem } = await import("../../src/modules/history");
        const history = await getHistoryByItem(parent.id, 10);
        assert.ok(
          history.some((h: any) => h.sourceText === sourceA),
          "A 任务应入该条目历史",
        );
        assert.ok(
          history.some((h: any) => h.sourceText === sourceB),
          "B 任务应入同一条目历史（共享）",
        );

        // 卡片按标签定向：B 只看到 B，A 只看到 A（切换验证）
        win.Zotero_Tabs.select(readerB.tabID);
        await expandReaderUI(win, readerB);
        await waitFor(
          () => cardTextOf(win, readerB).includes(`[stub] ${sourceB}`),
          20000,
          `B 标签卡片应显示 B 译文 (当前: ${cardTextOf(win, readerB)})`,
        );
        assert.notInclude(cardTextOf(win, readerB), `[stub] ${sourceA}`);

        win.Zotero_Tabs.select(readerA.tabID);
        await expandReaderUI(win, readerA);
        await waitFor(
          () => cardTextOf(win, readerA).includes(`[stub] ${sourceA}`),
          20000,
          `A 标签卡片应显示 A 译文 (当前: ${cardTextOf(win, readerA)})`,
        );
        assert.notInclude(cardTextOf(win, readerA), `[stub] ${sourceB}`);

        // 真实入口路由：经 ReaderModule.translateSelection({ reader: readerB })
        // 发起（等价快捷键/划选弹层入口的公开调用面），只应更新 B 标签卡片。
        // 入口语义见 src/modules/reader.ts translateSelection：按显式 reader
        // 解析上下文并取其 lastSelection + 显式渠道，故先给 B 设置这两者。
        const sourceReal = `DualReal source ${Date.now()}`;
        contexts.setExplicitChannelId(ctxB.id, "mymemory");
        contexts.setLastSelection(ctxB.id, sourceReal);
        await instance.data.reader.translateSelection({ reader: readerB });
        await waitFor(
          () =>
            translate.getLastSuccessTaskByContext(ctxB.id)?.sourceText ===
            sourceReal,
          45000,
          "真实入口任务应在 B 上下文成功完成",
        );
        const realTask = translate.getLastSuccessTaskByContext(ctxB.id);
        assert.ok(
          realTask &&
            realTask.readerContextId === ctxB.id &&
            realTask.sourceText === sourceReal,
          `真实入口任务应定向到 B 上下文 (实际: ${String(realTask?.sourceText ?? "")})`,
        );
        assert.equal(
          translate.getLastSuccessTaskByContext(ctxA.id)?.id,
          taskA.id,
          "真实入口任务不应覆盖 A 上下文的最近成功任务",
        );
        win.Zotero_Tabs.select(readerB.tabID);
        await expandReaderUI(win, readerB);
        await waitFor(
          () => cardTextOf(win, readerB).includes(`[stub] ${sourceReal}`),
          20000,
          `真实入口后 B 标签卡片应显示新译文 (当前: ${cardTextOf(win, readerB)})`,
        );
        win.Zotero_Tabs.select(readerA.tabID);
        await expandReaderUI(win, readerA);
        await waitFor(
          () => cardTextOf(win, readerA).includes(`[stub] ${sourceA}`),
          20000,
          `真实入口后 A 标签卡片应仍显示 A 译文 (当前: ${cardTextOf(win, readerA)})`,
        );
        assert.notInclude(
          cardTextOf(win, readerA),
          `[stub] ${sourceReal}`,
          "真实入口结果不应串到 A 标签卡片",
        );

        // 切到文献库标签不得回退到旧阅读器映射
        // 优先公开 addLibraryTab 新建，回退公开 API/DOM 定位现有标签；
        // 都不可靠时 skip 并写明原因。getState() 返回项没有 id，不能据此定位。
        const libTab = createOrFindLibraryTab(win);
        if (!libTab) {
          skipWithReason(
            this,
            "无公开 addLibraryTab 且无法按 selectedID/isLibraryTab/getTabInfo(DOM 枚举 id)/selectedType 可靠定位现有 library tab",
          );
        }
        if (libTab.created) createdLibTabID = libTab.id;
        win.Zotero_Tabs.select(libTab.id);
        assert.isUndefined(
          getReaderForWindow(win),
          "主窗口选中文献库标签时不应解析到阅读器",
        );
        win.Zotero_Tabs.select(readerA.tabID);

        contexts.deleteContext(ctxA.id);
        assert.equal(
          selection.get(parent.id).length,
          1,
          "删单个上下文不清除按条目共享选区",
        );
      } finally {
        // 只关闭本用例新建的 library 标签，不关现有的主 library 标签
        if (createdLibTabID) dismissTabByID(win, createdLibTabID);
        closeReaderTab(win, readerB);
        closeReaderTab(win, readerA);
        await cleanupItem(instance, registry, parent);
      }
    });
  });

  describe("多主窗口与无库视图窗口", function () {
    it("Zotero 11 多主窗口：各自打开阅读器，任务只定向各自窗口/标签", async function () {
      if (typeof (Zotero as any).openMainWindow !== "function") {
        skipWithReason(
          this,
          "当前 Zotero 无公开 openMainWindow，无法开第二主窗口",
        );
      }
      // Zotero 10 也有 openMainWindow，但其 Reader.open 不支持公开的
      // `window` 选项；该选项无法从函数签名可靠反射检测，因此此定向用例
      // 仅在 Zotero 11+ 运行。Zotero 10 的独立阅读器窗口由下方专门用例覆盖。
      const zoteroMajor = Number.parseInt(
        String((Zotero as any).version ?? "").split(".")[0],
        10,
      );
      if (Number.isFinite(zoteroMajor) && zoteroMajor < 11) {
        skipWithReason(
          this,
          "Zotero 10 的 Reader.open 不支持 window 目标参数，多主窗口定向由 Zotero 11+ 用例覆盖",
        );
      }
      const win1 = pickMainWindow() as any;
      if (!win1?.ZoteroPane) {
        skipWithReason(this, "首主窗口无 ZoteroPane，无法验证多主窗口定向");
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const registry = registerStubChannel(instance);
      let win2: any = null;
      let first: any = null;
      let second: any = null;
      let reader1: any = null;
      let reader2: any = null;
      try {
        win2 = await openSecondMainWindow(win1);
        assert.notEqual(win2, win1, "第二主窗口应与首窗口不同");
        assert.equal(pickMainWindow(win2), win2, "显式目标窗口应原样返回");
        first = await createTestAttachment(`ZTR Win1 ${Date.now()}`);
        second = await createTestAttachment(`ZTR Win2 ${Date.now()}`);

        const opened1 = await openReaderForAttachment(win1, first.attachment, {
          window: win1,
        });
        reader1 = opened1.reader;
        assert.equal(opened1.window, win1, "首窗口阅读器应在首窗口打开");

        try {
          win2.focus?.();
        } catch {
          // 忽略（聚焦辅助操作）
        }
        const opened2 = await openReaderForAttachment(win2, second.attachment, {
          window: win2,
        });
        reader2 = opened2.reader;
        assert.equal(
          opened2.window,
          win2,
          `聚焦第二窗口后阅读器应在第二窗口打开 (实际: ${opened2.window === win1 ? "第一窗口" : "未知窗口"})`,
        );

        const ctx1 = contexts.getOrCreateForReader(reader1);
        const ctx2 = contexts.getOrCreateForReader(reader2);
        assert.notEqual(ctx1.id, ctx2.id);

        const task1 = await translate.translate({
          sourceText: `Win1 source ${Date.now()}`,
          itemID: first.parent.id,
          readerContextId: ctx1.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task1);
        const task2 = await translate.translate({
          sourceText: `Win2 source ${Date.now()}`,
          itemID: second.parent.id,
          readerContextId: ctx2.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task2);
        assert.equal(task1.status, "success");
        assert.equal(task2.status, "success");
        assert.equal(
          translate.getLastSuccessTaskByContext(ctx1.id)?.id,
          task1.id,
        );
        assert.equal(
          translate.getLastSuccessTaskByContext(ctx2.id)?.id,
          task2.id,
        );

        await waitFor(
          () => cardTextOf(win1, reader1).includes("[stub] Win1 source"),
          20000,
          "第一窗口卡片应显示其译文",
        );
        await waitFor(
          () => cardTextOf(win2, reader2).includes("[stub] Win2 source"),
          20000,
          "第二窗口卡片应显示其译文",
        );
        assert.notInclude(cardTextOf(win1, reader1), "Win2 source");
        assert.notInclude(cardTextOf(win2, reader2), "Win1 source");
      } finally {
        closeReaderTab(win1, reader1);
        closeReaderTab(win2, reader2);
        await closeWindow(win2);
        if (first) await cleanupItem(instance, registry, first.parent);
        if (second) await cleanupItem(instance, registry, second.parent);
      }
    });

    it("Zotero 11 无库视图窗口：openInWindow 打开 reader-only 主窗口且原窗口不受影响", async function () {
      const win1 = pickMainWindow() as any;
      if (!win1?.ZoteroPane) {
        skipWithReason(this, "原主窗口无 ZoteroPane，无法验证无库视图窗口");
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const registry = registerStubChannel(instance);
      const { parent, attachment } = await createTestAttachment(
        `ZTR NoLib ${Date.now()}`,
      );
      let opened: any = null;
      try {
        opened = await openReaderForAttachment(win1, attachment, {
          openInWindow: true,
          window: win1,
        });
        const targetWin = opened.window;
        if (!targetWin?.Zotero_Tabs) {
          // Zotero 10 形态是独立阅读器窗口，由独立窗口用例覆盖
          skipWithReason(
            this,
            "目标窗口无 Zotero_Tabs（Zotero 10 独立阅读器窗口形态），由独立窗口用例覆盖",
          );
        }
        assert.notEqual(
          targetWin,
          win1,
          "openInWindow 应打开不同于原主窗口的新窗口",
        );
        const pane = targetWin.ZoteroPane;
        const tabs = targetWin.Zotero_Tabs;
        // 逐项公开判据：字段存在才断言其值；至少须有一个公开判据可用，
        // 否则明确失败 —— 不能因 libraryView/selectedIsLibrary 两字段都缺失而恒真通过。
        const hasLibField = Boolean(pane && "libraryView" in pane);
        const hasSelField = Boolean(tabs && "selectedIsLibrary" in tabs);
        const selIsLib = selectedIsLibrary(targetWin);
        const hasPublicCriterion =
          hasLibField ||
          hasSelField ||
          selIsLib !== undefined ||
          typeof tabs.selectedType === "string";
        assert.ok(
          hasPublicCriterion,
          `应能按至少一个公开判据判断库视图 (libraryView/selectedIsLibrary/selectedType/getState选中项type；ZoteroPane keys: ${pane ? Object.keys(pane).slice(0, 20).join(",") : "无"}; Zotero_Tabs keys: ${Object.keys(tabs).slice(0, 20).join(",")})`,
        );
        if (hasLibField) {
          assert.ok(
            !pane.libraryView,
            "reader-only 主窗口的 libraryView 应为空/false",
          );
        }
        if (hasSelField) {
          assert.equal(
            tabs.selectedIsLibrary,
            false,
            "reader-only 主窗口当前选中标签不应是 library",
          );
        }
        if (selIsLib !== undefined) {
          assert.equal(selIsLib, false, "按公开判据当前选中标签不应是 library");
        }

        const ctx = contexts.getOrCreateForReader(opened.reader);
        const source = `NoLib source ${Date.now()}`;
        const task = await translate.translate({
          sourceText: source,
          itemID: parent.id,
          readerContextId: ctx.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task);
        assert.equal(task.status, "success");
        await waitFor(
          () =>
            cardTextOf(targetWin, opened.reader).includes(
              "[stub] NoLib source",
            ),
          20000,
          "任务卡片应只出现在 reader-only 窗口",
        );
        assert.equal(
          sectionForReader(win1, opened.reader),
          null,
          "原主窗口不应有该阅读器的区块",
        );
      } finally {
        if (opened) {
          closeReaderTab(opened.window, opened.reader);
          if (opened.window && opened.window !== win1)
            await closeWindow(opened.window);
        }
        await cleanupItem(instance, registry, parent);
      }
      assert.equal(pickMainWindow(win1), win1, "清理后原主窗口应仍可用");
      assert.ok(win1.Zotero_Tabs, "原主窗口标签栏应仍在");
    });

    it("Zotero 11 多库标签：切换不丢阅读器上下文，library 标签解析不到 reader", async function () {
      const win = pickMainWindow() as any;
      if (
        !win?.ZoteroPane ||
        typeof win.Zotero_Tabs?.addLibraryTab !== "function"
      ) {
        skipWithReason(
          this,
          "当前窗口无 ZoteroPane 或无公开 addLibraryTab，无法验证多库标签",
        );
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const registry = registerStubChannel(instance);
      const { parent, attachment } = await createTestAttachment(
        `ZTR LibTabs ${Date.now()}`,
      );
      let reader: any = null;
      const libraryTabIDs: string[] = [];
      try {
        const opened = await openReaderForAttachment(win, attachment, {
          window: win,
        });
        reader = opened.reader;
        const ctx = contexts.getOrCreateForReader(reader);
        const task = await translate.translate({
          sourceText: `LibTabs source ${Date.now()}`,
          itemID: parent.id,
          readerContextId: ctx.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task);
        assert.equal(task.status, "success");
        await waitFor(
          () => cardTextOf(win, reader).includes("[stub] LibTabs source"),
          20000,
          "阅读器卡片应出现",
        );

        for (let i = 0; i < 2; i++) {
          const returned = win.Zotero_Tabs.addLibraryTab();
          const libTabID =
            typeof returned === "string" && returned
              ? returned
              : win.Zotero_Tabs.selectedID;
          assert.ok(
            libTabID && libTabID !== reader.tabID,
            "应切到新的 library 标签",
          );
          libraryTabIDs.push(libTabID);
          // 新标签应能被公开判据认作 library（selectedIsLibrary/isLibraryTab(selectedID)/selectedType/getState选中项type 任一可用时）
          const selIsLib = selectedIsLibrary(win);
          if (selIsLib !== undefined) {
            assert.equal(
              selIsLib,
              true,
              "addLibraryTab 后当前选中标签应是 library",
            );
          }
          assert.isUndefined(
            getReaderForWindow(win),
            "选中 library 标签时不应解析到阅读器",
          );
        }

        win.Zotero_Tabs.select(reader.tabID);
        await expandReaderUI(win, reader);
        await waitFor(
          () => cardTextOf(win, reader).includes("[stub] LibTabs source"),
          20000,
          "切回 reader 标签后卡片应恢复",
        );
        const ctxAfter = contexts.getOrCreateForReader(reader);
        assert.equal(ctxAfter.id, ctx.id, "切标签后阅读器上下文不变");
        assert.equal(ctxAfter.lastSuccessTask?.id, task.id, "最近成功任务不丢");
      } finally {
        for (const libTabID of libraryTabIDs) {
          try {
            dismissTabByID(win, libTabID);
          } catch {
            // 忽略（清理）
          }
        }
        closeReaderTab(win, reader);
        await cleanupItem(instance, registry, parent);
      }
    });
  });

  describe("独立阅读器窗口", function () {
    it("openInWindow 按实际形态验证：Zotero 11 主窗口区块或 Zotero 10 独立面板与任务定向", async function () {
      const win1 = pickMainWindow() as any;
      if (!win1?.ZoteroPane) {
        skipWithReason(this, "主窗口无 ZoteroPane，无法验证独立阅读器窗口");
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const registry = registerStubChannel(instance);
      const { parent, attachment } = await createTestAttachment(
        `ZTR Standalone ${Date.now()}`,
      );
      let opened: any = null;
      try {
        opened = await openReaderForAttachment(win1, attachment, {
          openInWindow: true,
          window: win1,
        });
        const targetWin = opened.window;
        const reader = opened.reader;
        const hasTabs = Boolean(targetWin?.Zotero_Tabs);
        const panel = targetWin?.document?.querySelector(
          "#ztr-standalone-reader-panel",
        ) as HTMLElement | null;
        if (!hasTabs) {
          assert.ok(
            panel,
            "无 Zotero_Tabs 的独立阅读器窗口应注入 #ztr-standalone-reader-panel",
          );
        }

        // 通过 ReaderModule 公开入口用该阅读器上下文的划选发起翻译（不必模拟真实按键）
        const ctx = contexts.getOrCreateForReader(reader);
        const source = `Standalone source ${Date.now()}`;
        contexts.setLastSelection(ctx.id, source);
        await instance.data.reader.translateSelection({ reader });
        const translate = instance.data.translate;
        await waitFor(
          () =>
            translate.getLastSuccessTaskByContext(ctx.id)?.status === "success",
          45000,
          "独立窗口上下文应有成功任务",
        );
        const task = translate.getLastSuccessTaskByContext(ctx.id);
        assert.ok(
          task && task.readerContextId === ctx.id,
          "任务应定向到独立窗口上下文",
        );

        const section = sectionForReader(targetWin, reader);
        assert.ok(
          section?.querySelector(".ztr-toolbar"),
          "目标窗口应有插件工具栏",
        );
        await waitFor(
          () =>
            cardText(sectionForReader(targetWin, reader)).includes("[stub]"),
          20000,
          `目标窗口卡片应显示译文 (当前: ${cardText(sectionForReader(targetWin, reader))})`,
        );
        if (!hasTabs && panel) {
          assert.ok(
            panel.querySelector("select"),
            "独立面板应包含渠道/语言下拉（select）",
          );
          assert.ok(
            panel.querySelector("#ztr-reader-history, .ztr-history"),
            "独立面板应包含历史区域",
          );
          const { getHistoryByItem } =
            await import("../../src/modules/history");
          const history = await getHistoryByItem(parent.id, 10);
          assert.ok(
            history.some((h: any) => h.sourceText === source),
            "独立窗口任务应按条目落入共享历史",
          );
        }
      } finally {
        if (opened) {
          closeReaderTab(opened.window, opened.reader);
          if (opened.window && opened.window !== win1) {
            await waitFor(
              () =>
                Boolean((opened.window as any).closed) ||
                !allBrowserWindows().includes(opened.window),
              10000,
              "独立/新窗口关闭后应脱离窗口列表",
            ).catch(() => undefined);
            await closeWindow(opened.window);
          }
        }
        await cleanupItem(instance, registry, parent);
      }
      assert.equal(pickMainWindow(win1), win1, "关闭独立窗口后主窗口应仍可用");
    });
  });

  describe("标签跨窗口移动与后台卸载重建", function () {
    it("Zotero 11 moveToWindow：同一 reader 实例换新 tabID，上下文与卡片跟随", async function () {
      const win1 = pickMainWindow() as any;
      if (
        !win1?.ZoteroPane ||
        typeof win1.Zotero_Tabs?.moveToWindow !== "function"
      ) {
        skipWithReason(
          this,
          "当前窗口无 ZoteroPane 或无公开 moveToWindow，无法验证跨窗移动",
        );
      }
      if (typeof (Zotero as any).openMainWindow !== "function") {
        skipWithReason(
          this,
          "当前 Zotero 无公开 openMainWindow，无法开目标主窗口",
        );
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const selection = instance.data.selection;
      const registry = registerStubChannel(instance);
      let win2: any = null;
      let parent: any = null;
      let reader: any = null;
      try {
        win2 = await openSecondMainWindow(win1);
        const created = await createTestAttachment(`ZTR Move ${Date.now()}`);
        parent = created.parent;
        const attachment = created.attachment;
        const opened = await openReaderForAttachment(win1, attachment, {
          window: win1,
        });
        reader = opened.reader;
        const oldTabID = reader.tabID as string;
        assert.ok(oldTabID, "移动前阅读器应有 tabID");
        const ctxBefore = contexts.getOrCreateForReader(reader);
        contexts.setExplicitChannelId(ctxBefore.id, "mymemory");
        selection.add(parent.id, {
          pageIndex: 0,
          pageLabel: "p. 1",
          text: "move shared region",
        });
        const source = `Move source ${Date.now()}`;
        const task = await translate.translate({
          sourceText: source,
          itemID: parent.id,
          readerContextId: ctxBefore.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task);
        assert.equal(task.status, "success");

        if (typeof reader.canMoveToWindow === "function") {
          await waitFor(
            () => reader.canMoveToWindow(),
            45000,
            "reader 应先达到可跨窗移动状态",
          );
        }
        const newTabID = await win1.Zotero_Tabs.moveToWindow(oldTabID, win2);
        assert.ok(
          typeof newTabID === "string" && newTabID,
          `moveToWindow 应返回新 tabID (实际: ${String(newTabID)})`,
        );
        assert.notEqual(newTabID, oldTabID, "移动后应是新 tabID");
        const byNewTab = (Zotero.Reader as any).getByTabID?.(newTabID);
        assert.equal(byNewTab, reader, "getByTabID(新ID) 应是同一 reader 实例");
        assert.equal(reader.tabID, newTabID, "同一实例的 tabID 应已更新");

        const ctxAfter = contexts.getOrCreateForReader(reader);
        assert.equal(
          ctxAfter.id,
          ctxBefore.id,
          "移动后上下文 id 应跟随同一实例不变",
        );
        assert.equal(
          contexts.getExplicitChannelId(ctxAfter.id),
          "mymemory",
          "显式渠道应跟随",
        );
        assert.equal(
          ctxAfter.lastSuccessTask?.id,
          task.id,
          "最近成功任务应跟随",
        );

        assert.notEqual(
          win1.Zotero_Tabs.selectedID,
          oldTabID,
          "源窗口不应再选中旧标签",
        );
        // moveToWindow 后旧 DOM 移除是异步的：等待旧 item-details 消失，不立即断言
        await waitFor(
          () =>
            !win1.document.querySelector(
              `item-details[data-tab-id="${oldTabID}"]`,
            ),
          15000,
          "源窗口旧标签 item-details 应已移除",
        );
        assert.isNull(
          win1.document.querySelector(
            `item-details[data-tab-id="${oldTabID}"]`,
          ),
          "源窗口不应再有旧标签的 item-details",
        );

        await expandReaderUI(win2, reader);
        await waitFor(
          () => cardTextOf(win2, reader).includes("[stub] Move source"),
          20000,
          "新窗口侧栏应显示原任务卡片",
        );
        await waitFor(
          () => sectionForReader(win1, reader) === null,
          15000,
          "源窗口不应再有该阅读器区块（不串台）",
        );

        const { getHistoryByItem } = await import("../../src/modules/history");
        const history = await getHistoryByItem(parent.id, 10);
        assert.ok(
          history.some((h: any) => h.sourceText === source),
          "历史仍按条目共享",
        );
        assert.equal(selection.get(parent.id).length, 1, "选区仍按条目共享");

        closeReaderTab(win2, reader);
        reader = null;
        assert.equal(selection.get(parent.id).length, 1, "关闭后选区保留");
      } finally {
        closeReaderTab(win2, reader);
        await closeWindow(win2);
        if (parent) await cleanupItem(instance, registry, parent);
      }
    });

    it("Zotero 11 unload 后台卸载再 select 重建：新实例恢复上下文与卡片", async function () {
      const win = pickMainWindow() as any;
      if (!win?.ZoteroPane || typeof win.Zotero_Tabs?.unload !== "function") {
        skipWithReason(
          this,
          "当前窗口无 ZoteroPane 或无公开 unload，无法验证后台卸载重建",
        );
      }
      const instance = pluginInstance();
      const contexts = instance.data.readerContexts;
      const translate = instance.data.translate;
      const selection = instance.data.selection;
      const registry = registerStubChannel(instance);
      const { parent, attachment } = await createTestAttachment(
        `ZTR Unload ${Date.now()}`,
      );
      let reader: any = null;
      let createdLibTabID: string | null = null;
      try {
        const opened = await openReaderForAttachment(win, attachment, {
          window: win,
        });
        reader = opened.reader;
        const tabID = reader.tabID as string;
        assert.ok(tabID, "卸载前阅读器应有 tabID");
        const ctxBefore = contexts.getOrCreateForReader(reader);
        contexts.setExplicitChannelId(ctxBefore.id, "mymemory");
        selection.add(parent.id, {
          pageIndex: 0,
          pageLabel: "p. 1",
          text: "unload shared region",
        });
        const source = `Unload source ${Date.now()}`;
        const task = await translate.translate({
          sourceText: source,
          itemID: parent.id,
          readerContextId: ctxBefore.id,
          channelId: "mymemory",
        });
        await waitTaskSettled(task);
        assert.equal(task.status, "success");

        // 切到其他标签后在后台卸载 reader 标签，再重新选中重建
        // 优先公开 addLibraryTab 新建，回退公开 API/DOM 定位现有标签；
        // 都不可靠时 skip 并写明原因。getState() 返回项没有 id，不能据此定位。
        const libTab = createOrFindLibraryTab(win);
        if (!libTab) {
          skipWithReason(
            this,
            "无公开 addLibraryTab 且无法按 selectedID/isLibraryTab/getTabInfo(DOM 枚举 id)/selectedType 可靠定位现有 library tab，无法切到后台卸载 reader 标签",
          );
        }
        if (libTab.created) createdLibTabID = libTab.id;
        win.Zotero_Tabs.select(libTab.id);
        await win.Zotero_Tabs.unload(tabID);
        await waitFor(
          () => !(Zotero.Reader as any).getByTabID?.(tabID),
          15000,
          "unload 后 getByTabID 应无实例",
        );
        // unload 的 close() 延迟一拍移除旧标签容器，add() 已用同 id 新建容器；
        // 必须等旧容器移除（同 id 只剩一个）后再 select，否则新阅读器的
        // browser 会挂到旧容器并随移除而丢失，标签永远停在 reader-loading。
        await waitFor(
          () => win.document.querySelectorAll(`[id="${tabID}"]`).length === 1,
          15000,
          "unload 旧标签容器应被移除（同 id 只剩新容器）",
        );

        win.Zotero_Tabs.select(tabID);
        await waitForTabLoad(win, tabID);
        await waitFor(
          () => Boolean((Zotero.Reader as any).getByTabID?.(tabID)),
          30000,
          "重新 select 后应重建 reader 实例",
        );
        const rebuilt = (Zotero.Reader as any).getByTabID(tabID);
        assert.notEqual(rebuilt, reader, "重建后应是新 reader 实例");
        reader = rebuilt;
        await expandReaderUI(win, reader);

        const ctxAfter = contexts.getOrCreateForReader(reader);
        assert.equal(
          ctxAfter.id,
          ctxBefore.id,
          "重建后上下文 id 应恢复为同一份",
        );
        assert.equal(
          contexts.getExplicitChannelId(ctxAfter.id),
          "mymemory",
          "显式渠道应恢复",
        );
        assert.equal(
          ctxAfter.lastSuccessTask?.id,
          task.id,
          "最近成功任务应恢复",
        );
        await waitFor(
          () => cardTextOf(win, reader).includes("[stub] Unload source"),
          30000,
          () => {
            const section = sectionForReader(win, reader);
            const latest = translate.getLatestTaskByContext(ctxBefore.id);
            return `重建后卡片应恢复显示 (section=${Boolean(
              section,
            )} card=${JSON.stringify(
              cardTextOf(win, reader),
            )} latestTask=${String(latest?.id ?? "")})`;
          },
        );
        assert.equal(selection.get(parent.id).length, 1, "选区仍按条目共享");
      } finally {
        // 只关闭本用例新建的 library 标签，不关现有的主 library 标签
        if (createdLibTabID) dismissTabByID(win, createdLibTabID);
        closeReaderTab(win, reader);
        await cleanupItem(instance, registry, parent);
      }
    });
  });

  describe("全局历史窗口单例", function () {
    it("任一窗口打开复用同一窗口，双击竞态只有一个历史窗口，发起窗口关闭后仍可复用", async function () {
      const win1 = pickMainWindow() as any;
      if (!win1?.ZoteroPane) {
        skipWithReason(this, "主窗口无 ZoteroPane，无法验证历史窗口单例");
      }
      const instance = pluginInstance();
      const registry = registerStubChannel(instance);
      const histTitle1 = `ZTR Hist ${Date.now()}`;
      const { parent, attachment } = await createTestAttachment(histTitle1);
      // 预置该条目历史：历史窗口按分组建 tab，无历史的条目无法被切到
      await seedHistoryForItem(parent.id, `Hist seed one ${Date.now()}`);
      let reader1: any = null;
      let reader2: any = null;
      let win2: any = null;
      let historyWin: any = null;
      let originatorWindowClosed = false;
      try {
        const opened1 = await openReaderForAttachment(win1, attachment, {
          window: win1,
        });
        reader1 = opened1.reader;

        // 快速双击两次：同一时刻点两次不应开出两个历史窗口
        const section = sectionForReader(win1, reader1);
        const btn = Array.from(
          section?.querySelectorAll(".ztr-history-tools .ztr-icon-btn") ?? [],
        ).find((b: any) => String(b.textContent).includes("📚"));
        assert.ok(btn, "应能找到历史按钮");
        (btn as HTMLElement).click();
        (btn as HTMLElement).click();
        await waitFor(
          () =>
            Boolean(instance.data.historyWindowController?.win) &&
            !instance.data.historyWindowController.win.closed,
          20000,
          "历史窗口控制器应登记存活窗口",
        );
        historyWin = instance.data.historyWindowController.win;
        await new Promise((r) => setTimeout(r, 1500));
        assert.equal(
          countHistoryWindows(),
          1,
          `双击竞态下只应有 1 个历史窗口 (实际 ${countHistoryWindows()})`,
        );
        // 真正验证切条目：激活 tab 与标题 DOM 都应落在请求条目上
        await waitFor(
          () =>
            historyActiveItemID(historyWin) === String(parent.id) &&
            historyItemTitle(historyWin).includes(histTitle1),
          20000,
          `历史窗口应显示首条目 (active=${historyActiveItemID(historyWin)} title=${historyItemTitle(historyWin)})`,
        );

        // 再次从另一窗口（能力可用时）打开：仍是同一窗口并切到请求条目
        if (typeof (Zotero as any).openMainWindow === "function") {
          let second: any = null;
          try {
            win2 = await openSecondMainWindow(win1);
            const histTitle2 = `ZTR Hist2 ${Date.now()}`;
            second = await createTestAttachment(histTitle2);
            await seedHistoryForItem(
              second.parent.id,
              `Hist seed two ${Date.now()}`,
            );
            try {
              win2.focus?.();
            } catch {
              // 忽略（聚焦辅助操作）
            }
            const opened2 = await openReaderForAttachment(
              win2,
              second.attachment,
              {
                window: win2,
              },
            );
            reader2 = opened2.reader;
            clickHistoryButton(win2, reader2);
            await waitFor(
              () =>
                historyActiveItemID(historyWin) === String(second.parent.id) &&
                historyItemTitle(historyWin).includes(histTitle2),
              20000,
              `第二窗口打开历史后应切到第二条目 (active=${historyActiveItemID(historyWin)} title=${historyItemTitle(historyWin)})`,
            );
            assert.equal(
              instance.data.historyWindowController.win,
              historyWin,
              "第二窗口打开应复用同一历史窗口",
            );
            assert.equal(countHistoryWindows(), 1, "仍只应有 1 个历史窗口");

            // 先把历史窗口切回首条目：win1 关闭后从 win2 再打开必须重新切到
            // 第二条目，这样断言能证明“重新打开”真实发生了路由切换，
            // 而不是恰好停留在关闭前已显示的条目上。
            await instance.data.historyWindowController.showItem(parent.id);
            await waitFor(
              () =>
                historyActiveItemID(historyWin) === String(parent.id) &&
                historyItemTitle(historyWin).includes(histTitle1),
              20000,
              `关闭发起窗口前先切回首条目 (active=${historyActiveItemID(historyWin)} title=${historyItemTitle(historyWin)})`,
            );

            // 关闭最初发起窗口 win1：先只关其 reader 标签（closeReaderTab
            // 按 reader.tabID 关闭单个标签 / reader.close()，不在此关闭
            // 也未新建任何 library 标签，主 library 标签不受本用例清理影响），
            // 再关闭 win1 窗口本身；关闭必须真实生效后才继续断言。
            closeReaderTab(win1, reader1);
            reader1 = null;
            await closeWindow(win1);
            await waitFor(
              () => {
                try {
                  if (win1.closed) return true;
                  const wins = ((Zotero as any).getMainWindows?.() ??
                    []) as any[];
                  return !wins.includes(win1);
                } catch {
                  return true;
                }
              },
              15000,
              "最初发起窗口 win1 应已真实关闭并脱离主窗口列表",
            );
            originatorWindowClosed = true;

            // 发起窗口已关闭：从 win2 再打开历史，应复用同一窗口、
            // 仍只有 1 个历史窗口，并切回第二条目（win2 的请求条目）。
            clickHistoryButton(win2, reader2);
            await waitFor(
              () =>
                historyActiveItemID(historyWin) === String(second.parent.id) &&
                historyItemTitle(historyWin).includes(histTitle2),
              20000,
              `发起窗口关闭后从 win2 再打开应切回第二条目 (active=${historyActiveItemID(historyWin)} title=${historyItemTitle(historyWin)})`,
            );
            assert.equal(
              instance.data.historyWindowController.win,
              historyWin,
              "发起窗口关闭后从 win2 打开仍应复用同一历史窗口",
            );
            assert.equal(
              countHistoryWindows(),
              1,
              "发起窗口关闭后仍只应有 1 个历史窗口",
            );

            // 为后续用例补开一个替代主窗口并保留打开（不关），
            // 避免 win1 关闭后套件失去可用主窗口；补开失败不改变本用例结论。
            try {
              await openSecondMainWindow(win2);
            } catch {
              // 忽略（仅套件卫生，不属于本用例断言范围）
            }
          } finally {
            closeReaderTab(win2, reader2);
            reader2 = null;
            if (win2) await closeWindow(win2);
            win2 = null;
            if (second) await cleanupItem(instance, registry, second.parent);
          }
        }

        if (!originatorWindowClosed) {
          // 无 openMainWindow 能力时无法关闭发起窗口做上方验证：
          // 退回从 win1 再次打开，断言复用同一窗口并切回首条目。
          clickHistoryButton(win1, reader1);
          await waitFor(
            () =>
              historyActiveItemID(historyWin) === String(parent.id) &&
              historyItemTitle(historyWin).includes(histTitle1),
            20000,
            `再次打开应切回首条目 (active=${historyActiveItemID(historyWin)} title=${historyItemTitle(historyWin)})`,
          );
          assert.equal(
            instance.data.historyWindowController.win,
            historyWin,
            "再次点击后仍应复用同一历史窗口",
          );
          assert.equal(countHistoryWindows(), 1, "全程只应有 1 个历史窗口");
        } else {
          // 发起窗口关闭后的复用已在上方 win2 分支真实验证并断言；
          // 此处只复核最终状态未被后续清理改变。
          assert.equal(
            instance.data.historyWindowController.win,
            historyWin,
            "发起窗口关闭后仍应复用同一历史窗口",
          );
          assert.equal(countHistoryWindows(), 1, "全程只应有 1 个历史窗口");
        }

        // showItem 切到请求条目：先切到另一条目（若有）再切回，断言 DOM 真切换且不换窗口
        await instance.data.historyWindowController.showItem(parent.id);
        await waitFor(
          () =>
            historyActiveItemID(historyWin) === String(parent.id) &&
            historyItemTitle(historyWin).includes(histTitle1),
          20000,
          "showItem(parent) 后历史窗口应显示该条目",
        );
        assert.equal(
          instance.data.historyWindowController.win,
          historyWin,
          "showItem 不应更换历史窗口",
        );
      } finally {
        try {
          historyWin?.close?.();
        } catch {
          // 忽略（清理）
        }
        if (historyWin) {
          await waitFor(
            () => countHistoryWindows() === 0,
            10000,
            "清理后不应残留历史窗口",
          ).catch(() => undefined);
        }
        closeReaderTab(win2, reader2);
        if (win2) await closeWindow(win2);
        closeReaderTab(win1, reader1);
        await cleanupItem(instance, registry, parent);
      }
    });
  });
});
