import { assert } from "chai";
import { config } from "../../package.json";
import {
  closeReaderTab,
  createOrFindLibraryTab,
  dismissTabByID,
  isSectionVisible,
  openTestReader,
  pickMainWindow,
  sectionForReader,
  skipWithReason,
  waitForTabLoad,
} from "./helpers/open-reader";

describe("startup", function () {
  this.timeout(30000);

  it("插件实例已定义", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
  });

  it("插件已初始化完成", function () {
    assert.equal((Zotero as any)[config.addonInstance].data.initialized, true);
  });

  it("翻译历史表已创建", async function () {
    const exists = await Zotero.DB.tableExists("translation_history");
    assert.equal(exists, true);
  });

  it("历史索引已创建", async function () {
    const cacheIdx = await Zotero.DB.indexExists("idx_history_cache");
    const createdIdx = await Zotero.DB.indexExists("idx_history_created");
    assert.equal(cacheIdx, true);
    assert.equal(createdIdx, true);
  });

  it("偏好面板已注册", function () {
    const panes = Zotero.PreferencePanes.pluginPanes;
    assert.ok(
      panes.some((p: any) => p.pluginID === config.addonID),
      `pluginID ${config.addonID} 应在 pluginPanes 中`,
    );
  });

  it("区块已注册（registerSection 返回 paneID）", function () {
    const instance: any = Zotero[config.addonInstance];
    assert.ok(
      instance.data.sectionKeys,
      "sectionKeys 应存在（registerSections 返回值）",
    );
    assert.equal(instance.data.sectionKeys.readerPaneID, "translator-reader");
    assert.isUndefined(
      instance.data.sectionKeys.itemPaneID,
      "文献库条目窗格不应再注册 translator-item",
    );
  });

  it("区块注册生效（公开 DOM：阅读器区块渲染且 library tab 隐藏）", async function () {
    this.timeout(60000);
    const win = pickMainWindow() as any;
    if (!win?.ZoteroPane) {
      skipWithReason(this, "主窗口无 ZoteroPane，无法用公开 DOM 验证区块注册");
    }
    let reader: any = null;
    let openedWin: any = win;
    let createdLibTabID: string | null = null;
    try {
      const opened = await openTestReader(
        win,
        `ZTR StartupSection ${Date.now()}`,
        { window: win, timeoutMs: 30000 },
      );
      reader = opened.reader;
      openedWin = opened.window ?? win;
      assert.ok(
        opened.section?.querySelector(".ztr-toolbar"),
        "阅读器应渲染出插件区块工具栏（公开 DOM 注册生效证据）",
      );
      // 优先用公开 addLibraryTab 新建真实 library 标签（返回值即 id）；
      // 无该能力时回退到按公开 API/DOM 定位的现有 library 标签；
      // 两者都不可靠定位时带明确原因 skip，不算覆盖。
      // 注意：getState() 返回项没有 id，不能据此定位标签。
      const libTab = createOrFindLibraryTab(openedWin);
      if (!libTab) {
        skipWithReason(
          this,
          "无公开 addLibraryTab 且无法按 selectedID/isLibraryTab/getTabInfo(DOM 枚举 id)/selectedType 可靠定位现有 library tab",
        );
      }
      if (libTab.created) createdLibTabID = libTab.id;
      openedWin.Zotero_Tabs.select(libTab.id);
      await waitForTabLoad(openedWin, libTab.id);
      // 公开 DOM 轮询等待：切到 library 后该阅读器区块应隐藏（不回退旧映射）
      const deadline = Date.now() + 10000;
      let hidden = false;
      while (Date.now() < deadline) {
        if (!isSectionVisible(sectionForReader(openedWin, reader))) {
          hidden = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.ok(hidden, "切到 library tab 后阅读器区块应隐藏");
    } finally {
      // 只关闭本用例新建的 library 标签，不关现有的主 library 标签
      if (createdLibTabID) dismissTabByID(openedWin, createdLibTabID);
      closeReaderTab(openedWin, reader);
    }
  });

  it("文献库条目窗格不显示插件区块或侧栏图标", async function () {
    const win = pickMainWindow() as any;
    if (!win || !win.ZoteroPane) {
      skipWithReason(this, "主窗口无 ZoteroPane，无法验证文献库窗格");
    }
    // 先前阅读器用例可能留下 reader tab；断言必须只看文献库窗格
    // 优先公开 addLibraryTab 新建，回退公开 API/DOM 定位现有标签；
    // 都不可靠时带明确原因 skip，不算覆盖。绝不硬编码 library tab id。
    const libTab = createOrFindLibraryTab(win);
    if (!libTab) {
      skipWithReason(
        this,
        "无公开 addLibraryTab 且无法按 selectedID/isLibraryTab/getTabInfo(DOM 枚举 id)/selectedType 可靠定位现有 library tab",
      );
    }
    const libTabID = libTab.id;
    try {
      // 选择 library 标签（失败时由外层 finally 清理新建标签后上抛）
      win.Zotero_Tabs?.select?.(libTabID);
      await waitForTabLoad(win, libTabID);
      const rootDeadline = Date.now() + 15000;
      let libraryRoot: Element | null = null;
      while (Date.now() < rootDeadline) {
        // 只认当前 library 标签自己的详情：标签内容容器（id 即 tabID）内的
        // item-details，或 tabID 属性匹配的 item-details。绝不先回退
        // #zotero-item-pane——它可能属于另一 library 标签，里面还是旧条目。
        const inTabContainer = win.document
          .getElementById(libTabID)
          ?.querySelector("item-details");
        const byTabID = Array.from(
          win.document.querySelectorAll("item-details"),
        ).find((el: any) => el.tabID === libTabID);
        libraryRoot = inTabContainer ?? byTabID ?? null;
        if (libraryRoot) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!libraryRoot) {
        libraryRoot =
          win.document.querySelector(
            `item-details[data-tab-id="${libTabID}"]`,
          ) ??
          win.document.querySelector("#zotero-item-pane") ??
          Array.from(win.document.querySelectorAll("item-details")).find(
            (el: any) =>
              el.tabType === "library" ||
              el.getAttribute("tabType") === "library",
          ) ??
          null;
      }
      if (!libraryRoot) {
        skipWithReason(
          this,
          "按 library tab id 未在公开 DOM 中找到对应 item-details",
        );
      }
      const itemTitle = `ZTR Test ${Date.now()}`;
      let createdItemID: number | null = null;
      try {
        const item = new Zotero.Item("journalArticle");
        item.setField("title", itemTitle);
        await item.saveTx();
        createdItemID = item.id;
        win.ZoteroPane.selectItem(item.id);
      } catch {
        skipWithReason(
          this,
          "公开 selectItem 失败，无法选中测试条目渲染文献库窗格",
        );
      }

      const details =
        (libraryRoot.matches?.("item-details")
          ? libraryRoot
          : libraryRoot.querySelector("item-details")) ?? libraryRoot;
      // 公开 DOM 轮询等待渲染就绪：详情当前条目为所选条目（或标题字段值出现）
      // 即视为 item-pane 已重渲染。标题是表单字段值，不在 textContent 里，
      // 不能只查 textContent；也不读取任何私有 render Promise 字段。
      const deadline = Date.now() + 10000;
      let rendered = false;
      while (Date.now() < deadline) {
        const currentDetails: any =
          win.document
            .getElementById(libTabID)
            ?.querySelector("item-details") ??
          Array.from(win.document.querySelectorAll("item-details")).find(
            (el: any) => el.tabID === libTabID,
          ) ??
          details;
        const titleInField = Array.from(
          currentDetails.querySelectorAll?.("input, textarea") ?? [],
        ).some((el: any) => String(el.value ?? "").includes(itemTitle));
        if (
          currentDetails?.item?.id === createdItemID ||
          titleInField ||
          (currentDetails?.textContent ?? "").includes(itemTitle)
        ) {
          rendered = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.ok(
        rendered,
        `selectItem 后文献库窗格应渲染出所选条目标题 (title=${itemTitle} itemID=${createdItemID})`,
      );

      const itemSection = libraryRoot.querySelector(
        'item-pane-custom-section[data-pane$="-translator-item"]',
      );
      assert.isNull(itemSection, "文献库不应再挂载 translator-item 区块");

      const readerSections = Array.from(
        libraryRoot.querySelectorAll(
          'item-pane-custom-section[data-pane$="-translator-reader"]',
        ),
      ) as HTMLElement[];
      for (const section of readerSections) {
        assert.equal(
          section.hidden,
          true,
          "reader 区块在主窗口 library tab 应隐藏",
        );
      }

      const visiblePluginChrome = Array.from(
        libraryRoot.querySelectorAll("[data-pane*='translator']"),
      ).filter((el) => {
        const node = el as HTMLElement;
        if (node.tagName.toLowerCase() === "item-pane-custom-section") {
          return false;
        }
        // setEnabled 藏的是 custom-section / sidenav .pin-wrapper，
        // 内部 collapsible-section 和 .btn 自身 hidden 仍为 false
        if (node.closest("[hidden]")) return false;
        if (typeof node.checkVisibility === "function") {
          return node.checkVisibility();
        }
        return !node.hidden;
      });
      assert.equal(
        visiblePluginChrome.length,
        0,
        `文献库侧栏不得显示插件图标; ${visiblePluginChrome
          .map((el) => {
            const node = el as HTMLElement;
            return `${node.tagName.toLowerCase()} pane=${node.getAttribute("data-pane")} hidden=${node.hidden}`;
          })
          .join("; ")}`,
      );
    } finally {
      // 只关闭本用例新建的 library 标签，不关现有的主 library 标签
      if (libTab.created) dismissTabByID(win, libTab.id);
    }
  });

  it("Fluent 本地化可用（getString 返回文案而非裸 key）", function () {
    const instance: any = Zotero[config.addonInstance];
    assert.ok(instance.data.locale?.current, "locale 应已初始化");
    const l10n = instance.data.locale.current;
    const messages = l10n.formatMessagesSync([
      { id: `${config.addonRef}-ztr-status-success` },
      { id: `${config.addonRef}-pref-title` },
      { id: `${config.addonRef}-ztr-clear-history-confirm` },
    ]);
    assert.ok(messages[0]?.value, "ztr-status-success 应有译文");
    assert.equal(
      messages[1]?.value,
      "ZoteroTranslatorNext",
      "偏好面板标题应为插件名，而非裸 key",
    );
    assert.ok(
      messages[2]?.value &&
        !messages[2].value.includes("ztr-clear-history-confirm"),
      "清空历史确认文案应已定义",
    );
  });

  it("MyMemory 渠道真实翻译（网络）", async function () {
    // 测试运行在 Zotero（Firefox）进程内，无 Node 的 process 全局，
    // 需通过 Services.env 读取环境变量；CI 网络不稳定，真实 HTTP 调用会偶发失败
    const isCI =
      typeof Services !== "undefined" &&
      Services.env.exists("CI") &&
      Services.env.get("CI") === "true";
    if (isCI) {
      skipWithReason(this, "CI 环境跳过真实网络翻译用例（网络不稳定）");
    }
    this.timeout(60000);
    const instance: any = Zotero[config.addonInstance];
    // 关联当前选中条目（新语义：历史按条目隔离，翻译需带 itemID 才会出现在该条目历史区）
    const win = pickMainWindow();
    const selected =
      (win?.ZoteroPane?.getSelectedItems?.()?.[0] as any) ?? null;
    const task = await instance.data.translate.translate({
      // 随机文本避免跨运行缓存命中（缓存命中不落库，历史断言会失败）
      sourceText: `Hello world, this is a translation pipeline test. ${Date.now()}`,
      channelId: "mymemory",
      itemID: selected?.id ?? null,
    });
    // 等待队列完成（最长 30s）
    const deadline = Date.now() + 30000;
    while (
      ["waiting", "processing"].includes(task.status) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.equal(
      task.status,
      "success",
      `翻译应成功; status=${task.status} error=${task.error ?? ""}`,
    );
    assert.ok(task.translatedText.length > 0, "译文不应为空");
    assert.ok(task.engine, "应记录实际渠道");

    // 历史落库验证：全局历史应包含此记录；按 itemID 查询应命中
    const { getHistoryByItem } = await import("../../src/modules/history");
    const globalHistory = await getHistoryByItem(null, 10);
    assert.ok(
      globalHistory.some((h) => h.sourceText === task.sourceText),
      "翻译记录应写入历史（全局查询命中）",
    );
    if (task.itemID != null) {
      const itemHistory = await getHistoryByItem(task.itemID, 10);
      assert.ok(
        itemHistory.some((h) => h.sourceText === task.sourceText),
        "按 itemID 查询应命中",
      );
    }

    // 翻译 UI 只在阅读器内容窗格：文献库不再挂载条目区块，历史刷新由阅读器用例覆盖
  });
});
