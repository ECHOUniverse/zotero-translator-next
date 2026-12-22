import { assert } from "chai";
import { config } from "../../package.json";
import {
  TEST_PDF_BASE64 as PDF_BASE64,
  closeReaderTab,
  expandReaderUI,
  openReaderForAttachment,
  pickMainWindow,
  sectionForReader,
  skipWithReason,
} from "./helpers/open-reader";

/**
 * 阅读器翻译链路回归测试：
 * 阅读器打开 → 侧栏区块渲染 → 翻译入口（快捷键/弹层按钮共用 translateSelection）
 * → 任务成功 → 侧栏卡片显示译文 → 历史按父条目落库。
 *
 * 回归根因（v0.4.0）：ReaderModule 直接用 reader.itemID（附件 id）作为任务
 * itemID，而阅读器 tab 中区块 ctx.itemID 为父条目 id（Zotero contextPane
 * 会把附件提升为 parentItem），条目隔离逻辑（D10）将结果卡片替换为空态，
 * 表现为"点击翻译无动作"。修复：logicalItemID 归一化为父条目 id。
 *
 * 注意：任务 itemID 与区块 ctx.itemID 必须一致（父条目），否则隔离逻辑
 * 会显示空态；翻译落库的 itemID 也必须是父条目，历史按文章隔离才能命中。
 */
describe("reader selection translate", function () {
  this.timeout(180000);

  it("阅读器翻译：任务关联父条目，侧栏卡片显示译文，历史按文章落库", async function () {
    const win = pickMainWindow() as any;
    if (!win) {
      skipWithReason(this, "无可用主窗口，无法验证阅读器划选翻译链路");
    }

    // 1. 创建 PDF 附件（真实 PDF，可被 pdf.js 渲染出文本层）
    const pdfBytes = Uint8Array.from(atob(PDF_BASE64), (c) => c.charCodeAt(0));
    const pdfPath = PathUtils.join(
      PathUtils.tempDir,
      `ztr-selection-${Date.now()}.pdf`,
    );
    await IOUtils.write(pdfPath, pdfBytes);

    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", `Selection Test ${Date.now()}`);
    await parent.saveTx();
    const attachment = await Zotero.Attachments.importFromFile({
      file: pdfPath,
      parentItemID: parent.id,
    });
    assert.ok(attachment?.id, "附件创建成功");

    // 2. 打开阅读器（公开 API；renderToolbar 事件的 doc 用于定位 PDF 文本层）
    const toolbarDocs: Document[] = [];
    const onToolbar = (event: any) => {
      if (event?.doc) toolbarDocs.push(event.doc as Document);
    };
    try {
      (Zotero.Reader as any).registerEventListener?.(
        "renderToolbar",
        onToolbar,
      );
    } catch {
      // 注册失败时仍可由 open() 返回值解析实例（能力检测兜底）
    }
    let reader: any = null;
    try {
      const opened = await openReaderForAttachment(win, attachment, {
        window: win,
        timeoutMs: 60000,
      });
      reader = opened.reader;

      // 3. 等待 PDF 文本层渲染完成（文本层在阅读器文档的嵌套 iframe 中，
      //    文档来自 renderToolbar 公开事件，不取阅读器内部窗口字段）
      let pdfDoc: Document | null = null;
      let lastDiag = "";
      const deadline = Date.now() + 60000;
      const collectDocs = (root: Document, depth = 0): Document[] => {
        if (depth > 3) return [];
        const out = [root];
        for (const f of Array.from(root.querySelectorAll("iframe"))) {
          const fd = (f as HTMLIFrameElement).contentDocument;
          if (fd) out.push(...collectDocs(fd, depth + 1));
        }
        return out;
      };
      while (Date.now() < deadline) {
        const docs = toolbarDocs.flatMap((d) => collectDocs(d));
        pdfDoc =
          docs.find((d) =>
            d.querySelector(
              ".textLayer span, .text-layer span, [data-section-index] span",
            ),
          ) ?? null;
        if (pdfDoc) break;
        lastDiag = `toolbarDocs=${toolbarDocs.length} docs=${docs.length}`;
        // 诊断 + 推动文本层渲染（测试环境 pdf.js 文本层偶发不自动挂载）
        try {
          const viewerFrame = docs
            .flatMap((d) => Array.from(d.querySelectorAll("iframe")))
            .find(
              (f) =>
                (f as HTMLIFrameElement).contentWindow &&
                ((f as HTMLIFrameElement).contentDocument?.querySelector(
                  "[data-section-index], .textLayer",
                ) ??
                  (f as HTMLIFrameElement).contentDocument),
            ) as HTMLIFrameElement | undefined;
          const w = viewerFrame
            ? (Components as any).utils.waiveXrays(viewerFrame.contentWindow)
            : null;
          if (w) {
            const state = w.eval(`JSON.stringify((() => {
              const app = PDFViewerApplication;
              const pv = app?.pdfViewer?.getPageView?.(0);
              const tl = pv?.textLayer;
              if (pv && tl && !tl.div.isConnected) {
                try { pv.render({ viewport: pv.viewport }); } catch { /* 忽略 */ }
              }
              return {
                hasApp: !!app,
                hasPv: !!pv,
                hasTl: !!tl,
                tlConnected: tl ? tl.div.isConnected : null,
              };
            })())`);
            lastDiag = `viewer=${state}`;
          }
        } catch {
          // 忽略（诊断推送失败不阻断等待）
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      assert.ok(
        reader && pdfDoc,
        `阅读器与文本层应在超时内就绪; reader=${!!reader} doc=${!!pdfDoc}; ${lastDiag}`,
      );

      // 4. 用公开方法展开阅读器上下文窗格（不点击内部控件、不碰内部折叠字段）
      await expandReaderUI(win, reader);
    } finally {
      try {
        (Zotero.Reader as any).unregisterEventListener?.(
          "renderToolbar",
          onToolbar,
        );
      } catch {
        // 忽略（清理）
      }
    }

    // 5. 等待区块渲染完成（onRender → 工具栏出现；打开阶段已等待渲染，
    //    这里复核选中标签区块的工具栏下拉存在）
    const deadlineSidebar = Date.now() + 15000;
    let sectionRendered = false;
    while (Date.now() < deadlineSidebar) {
      const sec = sectionForReader(win, reader);
      if (sec?.querySelector(".ztr-toolbar select")) {
        sectionRendered = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(sectionRendered, "阅读器侧栏区块应渲染（工具栏出现）");

    // 6. 模拟弹层按钮/快捷键入口：设置最近划选文本，调用 translateSelection()。
    //    该入口内部会把附件 itemID 归一化为父条目 id（logicalItemID）。
    const instance: any = (Zotero as any)[config.addonInstance];
    // stub 渠道：覆盖默认 mymemory，避免 CI/本地打真网络（429 误报）。
    // 必须走插件实例上的同一份 registry（esbuild 打包后与 test import 不是同一单例）。
    const registry = instance.data.channelRegistry;
    registry.register({
      id: "mymemory",
      name: "Stub",
      kind: "rule",
      supportsStreaming: false,
      isConfigured: () => true,
      async translate(
        task: { sourceText: string },
        onChunk?: (chunk: {
          index: number;
          total: number;
          text: string;
        }) => void,
      ) {
        const text = `[stub] ${task.sourceText}`;
        onChunk?.({ index: 0, total: 1, text });
        return { text };
      },
    });

    try {
      // 随机文本避免跨运行缓存命中（缓存命中不落库，且任务瞬态结束）
      const sourceText =
        "Hello world, this is a translation pipeline test. " + Date.now();
      const rm: any = instance.data.reader;
      rm.lastSelectionText = sourceText;
      const seenTasks: any[] = [];
      const unsub = instance.data.translate.subscribe((t: any) =>
        seenTasks.push(t),
      );
      await rm.translateSelection();
      unsub();

      // 7. 等待任务成功，侧栏结果卡片出现译文
      const deadline3 = Date.now() + 45000;
      let task: any = null;
      let cardText = "";
      while (Date.now() < deadline3) {
        task = seenTasks.find((t) => t.status !== "cancelled") ?? null;
        const textEl = sectionForReader(win, reader)?.querySelector(
          ".ztr-result .ztr-result-text",
        );
        if (textEl) cardText = (textEl as HTMLElement).textContent ?? "";
        if (task && ["success", "fail"].includes(task.status)) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      assert.ok(task, "应创建翻译任务");
      assert.equal(
        task.status,
        "success",
        `任务应成功; error=${task.error ?? ""} source="${task.sourceText}"`,
      );
      assert.ok(task.translatedText.trim().length > 0, "译文不应为空");
      assert.ok(
        cardText.length > 0 && !cardText.includes("在 PDF 中划选"),
        `侧栏结果卡片应显示译文而非空态; cardText=${JSON.stringify(
          cardText.slice(0, 60),
        )}`,
      );

      // 8. 回归断言：任务 itemID 必须是父条目（与区块 ctx.itemID 一致）
      const parentID = (Zotero.Items.get(attachment.id) as any)?.parentID;
      assert.ok(
        parentID != null,
        "附件应有父条目（测试 PDF 挂载于 parent 下）",
      );
      assert.equal(
        task.itemID,
        parentID,
        `任务应关联父条目而非附件; task.itemID=${task.itemID} parentID=${parentID}`,
      );

      // 9. 历史落库验证：按父条目查询应命中（阅读器翻译关联文章）
      const { getHistoryByItem } = await import("../../src/modules/history");
      const parentHistory = await getHistoryByItem(parentID, 10);
      assert.ok(
        parentHistory.some((h) => h.sourceText === sourceText),
        "按父条目查询历史应命中",
      );
    } finally {
      registry.invalidate("mymemory");
      try {
        closeReaderTab(win, reader);
      } catch {
        // 忽略（测试环境不稳定的 UI 辅助操作）
      }
    }
  });
});
