import { config } from "../package.json";
import hooks from "./hooks";
import { createZToolkit } from "./utils/ztoolkit";
import { TranslateManager } from "./modules/tasks";
import { SummaryManager } from "./modules/summary";
import { ReaderModule } from "./modules/reader";
import { ReaderContextStore } from "./modules/reader-context";
import { configureExplicitChannelStore } from "./modules/active-channel";
import { SelectionManager } from "./modules/selection";
import { channelRegistry, type ChannelRegistry } from "./services";
import { mountStandaloneReaderSection, summarizeTaskIn } from "./ui/sections";

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    env: "development" | "production";
    initialized?: boolean;
    ztoolkit: ZToolkit;
    locale?: {
      current: any;
    };
    /** 翻译管线（队列 + 取消 + 状态机） */
    translate: TranslateManager;
    /** AI 总结 */
    summary: SummaryManager;
    /** 阅读器输入源 */
    reader: ReaderModule;
    /**
     * 按阅读器标签的上下文存储（与 reader.contexts 同一份）。
     * 区块接入时用它把 body 解析为上下文：上下文 id 即任务的
     * readerContextId、渠道的 readerContextId（见 reader-context.ts）。
     */
    readerContexts: ReaderContextStore;
    /** 跨区域选区（多选拼段翻译） */
    selection: SelectionManager;
    /** 渠道注册表（测试可 register stub，避免打真网络） */
    channelRegistry: ChannelRegistry;
  };
  public hooks: typeof hooks;
  public api: object;

  constructor() {
    const translate = new TranslateManager();
    const summary = new SummaryManager();
    const selection = new SelectionManager();
    const readerContexts = new ReaderContextStore();
    // 显式渠道按上下文存储接到上下文存储上（不同阅读器标签各用各的渠道）
    configureExplicitChannelStore(readerContexts);
    this.data = {
      alive: true,
      config,
      env: __env__,
      initialized: false,
      ztoolkit: createZToolkit(),
      translate,
      summary,
      reader: new ReaderModule(translate, summary, {
        // 总结快捷键桥（D6）：渲染到对应窗格。
        // 第三参 readerContextId 供区块定位发起标签的侧栏（区块接入后使用）。
        onSummarize: (task, kind, readerContextId) => {
          summarizeTaskIn(kind, task, readerContextId);
        },
        // Zotero 10 独立阅读器窗口：由区块层在 reader.xhtml 旁挂面板
        onStandaloneReaderWindow: (win, reader) =>
          mountStandaloneReaderSection(win, reader),
        selection,
        readerContexts,
      }),
      readerContexts,
      selection,
      channelRegistry,
    };
    this.hooks = hooks;
    this.api = {};
  }
}

export default Addon;
