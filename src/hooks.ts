import { config } from "../package.json";
import { getString, initLocale } from "./utils/locale";
import { ensureHistoryTable } from "./modules/history";
import { registerSections, unregisterSectionsRuntime } from "./ui/sections";
import { registerPreferencePane, initPrefsWindow } from "./modules/settings";
import type { TranslateManager } from "./modules/tasks";
import type { SummaryManager } from "./modules/summary";
import type { ReaderModule } from "./modules/reader";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  // 历史表（幂等）
  await ensureHistoryTable();

  // 偏好面板（官方 API；await 以捕获 paneID，供"打开设置"直达）
  await registerPreferencePane();

  // 区块（阅读器内容窗格 + 跨区域选区）
  const { translate, summary, reader, selection, readerContexts } = addon.data;
  const { readerPaneID } = registerSections(
    translate,
    summary,
    selection,
    readerContexts,
  );
  (addon.data as any).sectionKeys = { readerPaneID };

  // 阅读器划选弹层 + 快捷键
  reader.registerSelectionPopup();

  // 主窗口（可能已打开）
  for (const win of Zotero.getMainWindows()) {
    await onMainWindowLoad(win);
  }

  addon.data.initialized = true;
  ztoolkit.log(`${config.addonName} loaded`);
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  // 区块 header/sidenav 的 data-l10n-id 在主窗口 Fluent 中解析
  try {
    (win as any).MozXULElement?.insertFTLIfNeeded?.(
      `${config.addonRef}-mainWindow.ftl`,
    );
  } catch {
    // 某些窗口形态可能无 MozXULElement，不阻断后续快捷键注册
  }
  // 快捷键（捕获阶段，覆盖阅读器 iframe tab）
  addon.data.reader.registerShortcuts(win as unknown as Window);
}

async function onMainWindowUnload(win: Window): Promise<void> {
  // 只摘该窗口的快捷键/映射，不做插件级 destroy（其它窗口继续可用）
  try {
    addon.data.reader.unregisterShortcuts(win);
  } catch {
    // 窗口已销毁时忽略
  }
}

function onShutdown(): void {
  // 取消进行中任务
  addon.data.translate.cancelAll();
  // 区块运行时（订阅/偏好观察者）与阅读器模块（快捷键/定时器/上下文）全量清理
  try {
    unregisterSectionsRuntime();
  } catch {
    // 忽略
  }
  try {
    addon.data.reader.destroy();
  } catch {
    // 忽略
  }
  ztoolkit.unregisterAll();
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[config.addonInstance];
}

/**
 * Preference UI events（偏好窗口加载时初始化交互）
 * 必须同步调用 initPrefsWindow：同步抛错要能被外置启动脚本
 * （preferencesWindow.ts）当场捕获并回滚幂等标记、保留监听重试，
 * 不能用 async 包一层变成无人处理的 Promise 拒绝。
 */
function onPrefsEvent(type: string, data: { [key: string]: any }): void {
  switch (type) {
    case "load":
      initPrefsWindow(data.window as Window);
      break;
    default:
      return;
  }
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
