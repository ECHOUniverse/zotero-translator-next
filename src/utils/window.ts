import { config } from "../../package.json";
import { getGlobalWindow, listMainWindows } from "../modules/window-context";

export { getCurrentWindow, getCurrentPane };

/**
 * 获取当前 Zotero 主窗口。
 * 多窗口下无法全局唯一确定"当前"：优先与全局窗口对象一致的那个主窗口；
 * 找不到时回退全局窗口本身（调用方代码就在该窗口执行时即为它）。
 * 需要确定窗口的代码应从 Document/Node 动态解析，不要用本函数猜。
 */
function getCurrentWindow(): _ZoteroTypes.MainWindow {
  const globalWin = getGlobalWindow();
  const matched = globalWin
    ? listMainWindows().find((win) => win === globalWin)
    : undefined;
  return (matched ?? globalWin) as _ZoteroTypes.MainWindow;
}

/**
 * 获取当前活跃的 ZoteroPane（条目面板/阅读器共用同一 pane 对象）
 */
function getCurrentPane(): _ZoteroTypes.ZoteroPane {
  return (getCurrentWindow() as any)?.ZoteroPane ?? null;
}

export { config };
