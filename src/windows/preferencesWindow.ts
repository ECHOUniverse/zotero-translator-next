/**
 * 偏好页面外置启动脚本（独立 bundle，由 addon/content/preferences.xhtml 加载）。
 *
 * Zotero 的 PreferencePanes 先把 pane 脚本加载到 Cu.Sandbox，再把 XHTML
 * 片段插入 DOM 并绑定 preference，最后向片段顶层元素派发同步 `load` 事件
 * （即原内联 onload 的触发时机）。因此这里必须在 document 捕获阶段监听
 * `load`，按真实事件目标确认是 `#ztr-prefs-root` 后才初始化；不能按
 * document/window 的 readyState 提前初始化（彼时片段尚不存在）。
 */

import { config } from "../../package.json";

/** installPreferencesLoader 只依赖以下最小结构，便于单元测试模拟 DOM。 */
export interface PrefsElementLike {
  id?: string;
  contains?: (node: unknown) => boolean;
  querySelector?: (selector: string) => unknown;
}

export interface PrefsDocumentLike {
  readyState?: string;
  getElementById: (id: string) => PrefsElementLike | null;
  querySelector?: (selector: string) => unknown;
  addEventListener: (
    type: string,
    handler: (event: any) => void,
    capture?: boolean,
  ) => void;
  removeEventListener?: (
    type: string,
    handler: (event: any) => void,
    capture?: boolean,
  ) => void;
}

export interface PrefsWindowLike {
  __ztrPrefsLoadFired?: boolean;
  [key: string]: unknown;
}

export type PrefsInstanceResolver = () => {
  hooks?: { onPrefsEvent?: (type: string, data: any) => unknown };
} | null;

const ROOT_ID = "ztr-prefs-root";
const KEY_CONTAINER_ID = "ztr-channel-order";

function targetMatchesRoot(target: unknown, root: PrefsElementLike): boolean {
  if (!target) return false;
  if (target === root) return true;
  const node = target as PrefsElementLike;
  if (node.id === ROOT_ID) return true;
  if (typeof root.contains === "function" && root.contains(target)) {
    return true;
  }
  if (typeof node.contains === "function" && node.contains(root)) {
    return true;
  }
  return false;
}

/**
 * 安装偏好页面加载监听。
 *
 * - 在 document 捕获阶段监听 `load`，仅当目标确为 `#ztr-prefs-root`
 *   （或与该根互为包含关系）且关键容器可用时才初始化；顶层 linkset
 *   等片段外元素的 load 不会误触发。
 * - 不做 setTimeout 提前兜底：官方顺序保证先加载脚本、再插片段并
 *   派发同步 load，故只依赖目标匹配的 load 事件。
 * - 取不到插件实例时不设置幂等标记、不移除监听，允许后续事件重试。
 * - 初始化抛错（或 onPrefsEvent 返回的 Promise 被拒绝）时回滚幂等标记、
 *   保留监听，允许后续 load 重试；成功后才移除监听（含幂等标记防重入）。
 *
 * @returns 卸载函数（移除监听）
 */
export function installPreferencesLoader(
  doc: PrefsDocumentLike,
  win: PrefsWindowLike,
  resolveInstance: PrefsInstanceResolver,
): () => void {
  const uninstall = (): void => {
    try {
      doc.removeEventListener?.("load", onLoad, true);
    } catch {
      // 忽略卸载失败
    }
  };

  const tryInit = (target: unknown, checkTarget: boolean): boolean => {
    if (win.__ztrPrefsLoadFired) return true;
    const root = doc.getElementById(ROOT_ID);
    if (!root) return false;
    if (checkTarget && !targetMatchesRoot(target, root)) return false;
    const container =
      doc.getElementById(KEY_CONTAINER_ID) ??
      root.querySelector?.(`#${KEY_CONTAINER_ID}`) ??
      doc.querySelector?.(`#${KEY_CONTAINER_ID}`) ??
      null;
    if (!container) return false;
    const instance = resolveInstance();
    const onPrefsEvent = instance?.hooks?.onPrefsEvent;
    if (typeof onPrefsEvent !== "function") return false;
    win.__ztrPrefsLoadFired = true;
    let result: unknown;
    try {
      result = onPrefsEvent.call(instance, "load", { window: win });
    } catch {
      // 同步抛错：回滚标记并保留监听，允许后续 load 重试
      win.__ztrPrefsLoadFired = false;
      return false;
    }
    const thenable =
      result != null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function";
    if (thenable) {
      // hooks 若仍返回 Promise：成功才卸载，拒绝则回滚并保留监听重试，
      // 且拒绝被当场处理，不让未处理拒绝逃逸
      (result as Promise<unknown>).then(
        () => {
          uninstall();
        },
        () => {
          win.__ztrPrefsLoadFired = false;
        },
      );
      return true;
    }
    uninstall();
    return true;
  };

  function onLoad(event: any): void {
    if (!event || event.type !== "load") return;
    tryInit(event.target, true);
  }

  doc.addEventListener("load", onLoad, true);

  return uninstall;
}

declare const document: PrefsDocumentLike;
declare const window: PrefsWindowLike & { Zotero?: any };

if (typeof document !== "undefined" && typeof window !== "undefined") {
  try {
    installPreferencesLoader(document, window, () => {
      const zotero: any = (window as any).Zotero;
      return (
        zotero?.[config.addonInstance] ?? zotero?.__addonInstance__ ?? null
      );
    });
  } catch {
    // 无 DOM 的加载环境（单元测试）直接跳过
  }
}
