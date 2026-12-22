/**
 * 翻译调度：队列 + 取消 + 状态机 + 历史落库。
 * @see PLAN.md §8 队列
 *
 * - 单消费者 FIFO 队列；pump 异常在 finally 释放锁（防死锁，v0.1.4 教训）
 * - 状态机：waiting → processing → success | fail | cancelled
 * - 缓存命中在入队前检查（不占队列）
 * - 流式 onChunk 累积到 task.translatedText，UI 订阅更新
 */

import { prefs } from "../prefs";
import { formatText } from "./formatter";
import { chunkText, chunkTextByTokens } from "./chunker";
import { detectLang, resolveSourceLang } from "../utils/lang";
import { resolveActiveChannelId } from "./active-channel";
import {
  createCancelToken,
  CancelError,
  type CancelToken,
} from "../utils/cancel";
import { channelRegistry } from "../services";
import { channelMaxChars } from "../utils/channel-limits";
import { hashSource, addHistory, queryCache } from "./history";
import type { TranslateChannelId } from "../services/base";

export type TaskStatus =
  | "waiting"
  | "processing"
  | "success"
  | "fail"
  | "cancelled";

export interface TranslateTaskInfo {
  id: string;
  status: TaskStatus;
  /** 原文（未格式化） */
  sourceText: string;
  /** 格式化后文本 */
  formattedText: string;
  /** 译文（流式累积） */
  translatedText: string;
  /** 实际使用的渠道 */
  engine?: TranslateChannelId;
  /** 检测到的源语言 */
  detectedLang?: string;
  error?: string;
  itemID?: number | null;
  /**
   * 发起该任务的阅读器上下文标识（见 reader-context.ts）。
   * 任务进度只定向给该标签的侧栏；同一文献双标签打开时互不覆盖。
   * 历史落库不使用此字段（历史仍按 itemID 共享）。
   */
  readerContextId?: string;
  fromCache?: boolean;
  channelId: TranslateChannelId;
  createdAt: number;
  summary?: string | null;
  token: CancelToken;
}

export interface TranslateRequest {
  sourceText: string;
  context?: string;
  itemID?: number | null;
  /** 发起任务的阅读器上下文标识；侧栏/弹层/快捷键入口应传入 */
  readerContextId?: string;
  /** 目标渠道；为空则从回退链第一个开始 */
  channelId?: TranslateChannelId;
}

type TaskListener = (task: TranslateTaskInfo) => void;

export class TranslateManager {
  private queue: TranslateTaskInfo[] = [];
  private current: TranslateTaskInfo | null = null;
  private pumping = false;
  private listeners = new Set<TaskListener>();
  private seq = 0;
  /** 按阅读器上下文保留的最近任务（有界环形，最新的在末尾） */
  private tasksByContext = new Map<string, TranslateTaskInfo[]>();
  /** 全部最近任务（供无上下文的旧接口定向查询） */
  private recentTasks: TranslateTaskInfo[] = [];
  /**
   * 已释放上下文的在途任务 tombstone：contextId -> 释放时仍在途的 task id。
   * 这些任务后续 emit 只进 recentTasks，不再写回 tasksByContext；
   * 任务进入终态后从集合删除，集合清空即移除 tombstone，不会无限增长。
   */
  private releasedContexts = new Map<string, Set<string>>();

  /**
   * 尚在缓存查询阶段（任务对象尚未创建）的在途请求：
   * contextId -> pending 请求 id（即后续任务 id）。
   * 缓存查询 await 期间任务还不在 tasksByContext/queue/current 里，
   * releaseContext 必须能看到 pending id 并登记 tombstone，
   * 否则查询返回后的缓存命中 emit 会复活已释放上下文的索引。
   * 任务创建并 emit 后即移出本表（任务对象接管追踪），不会无限增长。
   */
  private pendingByContext = new Map<string, Set<string>>();

  private static readonly MAX_TASKS_PER_CONTEXT = 20;
  private static readonly MAX_RECENT_TASKS = 100;

  private static isTerminalStatus(status: TaskStatus): boolean {
    return status === "success" || status === "fail" || status === "cancelled";
  }

  /**
   * 按上下文释放任务索引：删除 tasksByContext 项，并登记在途任务 tombstone，
   * 防止在途任务后续 emit 重新写回。不动 recentTasks（getTaskById 等旧查询兼容）。
   */
  releaseContext(readerContextId: string | null | undefined): void {
    if (!readerContextId) return;
    const inflight = new Set<string>();
    for (const task of this.tasksByContext.get(readerContextId) ?? []) {
      if (!TranslateManager.isTerminalStatus(task.status)) {
        inflight.add(task.id);
      }
    }
    for (const task of this.queue) {
      if (task.readerContextId === readerContextId) inflight.add(task.id);
    }
    if (this.current && this.current.readerContextId === readerContextId) {
      inflight.add(this.current.id);
    }
    // 缓存查询中的 pending 请求也算在途：防止查询返回后复活索引
    for (const pendingId of this.pendingByContext.get(readerContextId) ?? []) {
      inflight.add(pendingId);
    }
    // 与此前已登记的 tombstone 取并集：本次未发现新在途任务（如 pending
    // 已被任务对象接管、任务暂不在队列/当前任务中）时，本次空释放不得
    // 把先前在途任务的 tombstone 一并抹掉，否则其后续 emit 会复活索引。
    for (const releasedId of this.releasedContexts.get(readerContextId) ?? []) {
      inflight.add(releasedId);
    }
    this.tasksByContext.delete(readerContextId);
    if (inflight.size > 0) {
      this.releasedContexts.set(readerContextId, inflight);
    } else {
      this.releasedContexts.delete(readerContextId);
    }
  }

  /** 登记一个缓存查询阶段的 pending 请求（返回其 id，即后续任务 id） */
  private trackPendingRequest(
    readerContextId: string | undefined,
  ): string | null {
    if (!readerContextId) return null;
    const pendingId = this.nextId();
    let set = this.pendingByContext.get(readerContextId);
    if (!set) {
      set = new Set<string>();
      this.pendingByContext.set(readerContextId, set);
    }
    set.add(pendingId);
    return pendingId;
  }

  /**
   * 注销 pending 请求：
   * - taskCreated=true：任务已创建并 emit，后续由 tasksByContext/queue 与
   *   tombstone（终态清理）接管追踪，这里只移出 pending 表；
   * - taskCreated=false（查询抛错、无任务产生）：该 id 永不会有终态 emit，
   *   必须同步把可能已登记的 tombstone 一并清掉，避免永久残留。
   */
  private untrackPendingRequest(
    readerContextId: string | undefined,
    pendingId: string | null,
    taskCreated: boolean,
  ): void {
    if (!readerContextId || !pendingId) return;
    const pending = this.pendingByContext.get(readerContextId);
    if (pending) {
      pending.delete(pendingId);
      if (pending.size === 0) this.pendingByContext.delete(readerContextId);
    }
    if (!taskCreated) {
      const released = this.releasedContexts.get(readerContextId);
      if (released) {
        released.delete(pendingId);
        if (released.size === 0) this.releasedContexts.delete(readerContextId);
      }
    }
  }

  /** releaseContext 的别名（遗忘某上下文的任务索引） */
  forgetContext(readerContextId: string | null | undefined): void {
    this.releaseContext(readerContextId);
  }

  /** releaseContext 的别名 */
  releaseReaderContext(readerContextId: string | null | undefined): void {
    this.releaseContext(readerContextId);
  }

  /** 订阅任务状态变化（新增/更新/结束） */
  subscribe(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(task: TranslateTaskInfo): void {
    this.recordTask(task);
    for (const l of this.listeners) {
      try {
        l(task);
      } catch (e) {
        ztoolkit.log(`task listener error: ${(e as Error).message}`);
      }
    }
  }

  /** 把任务登记进按上下文索引（emit 时调用，保证状态变化后查询最新） */
  private recordTask(task: TranslateTaskInfo): void {
    const upsert = (list: TranslateTaskInfo[]): TranslateTaskInfo[] => {
      const index = list.indexOf(task);
      if (index >= 0) list.splice(index, 1);
      list.push(task);
      return list;
    };
    upsert(this.recentTasks);
    if (this.recentTasks.length > TranslateManager.MAX_RECENT_TASKS) {
      this.recentTasks.splice(
        0,
        this.recentTasks.length - TranslateManager.MAX_RECENT_TASKS,
      );
    }
    const contextId = task.readerContextId;
    if (!contextId) return;
    const released = this.releasedContexts.get(contextId);
    if (released) {
      // 已释放上下文：不写回 tasksByContext；在途任务到终态后清理 tombstone
      if (
        released.has(task.id) &&
        TranslateManager.isTerminalStatus(task.status)
      ) {
        released.delete(task.id);
        if (released.size === 0) this.releasedContexts.delete(contextId);
      }
      return;
    }
    const list = upsert(this.tasksByContext.get(contextId) ?? []);
    if (list.length > TranslateManager.MAX_TASKS_PER_CONTEXT) {
      list.splice(0, list.length - TranslateManager.MAX_TASKS_PER_CONTEXT);
    }
    this.tasksByContext.set(contextId, list);
  }

  /** 按上下文取最近任务（最新登记在末尾）；无上下文返回全部最近任务的最新一个 */
  getLatestTaskByContext(readerContextId?: string): TranslateTaskInfo | null {
    if (readerContextId) {
      const list = this.tasksByContext.get(readerContextId) ?? [];
      return list[list.length - 1] ?? null;
    }
    return this.recentTasks[this.recentTasks.length - 1] ?? null;
  }

  /**
   * 按上下文取最近一次成功任务（不越标签取数）。
   * 无上下文参数时回退到全部任务中的最近成功任务（单窗口旧接口兼容）。
   */
  getLastSuccessTaskByContext(
    readerContextId?: string,
  ): TranslateTaskInfo | null {
    const list = readerContextId
      ? (this.tasksByContext.get(readerContextId) ?? [])
      : this.recentTasks;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].status === "success") return list[i];
    }
    return null;
  }

  /** 按任务 id 取任务（仍在最近任务缓存内时） */
  getTaskById(taskId: string): TranslateTaskInfo | null {
    return this.recentTasks.find((t) => t.id === taskId) ?? null;
  }

  private nextId(): string {
    this.seq++;
    return `t${Date.now().toString(36)}-${this.seq}`;
  }

  /**
   * 翻译入口：格式化 → 缓存检查 → 分块 → 入队。
   * 返回任务信息（status 随进度更新；可 await 结束）。
   */
  async translate(request: TranslateRequest): Promise<TranslateTaskInfo> {
    const sourceText = request.sourceText?.trim() ?? "";
    if (!sourceText) {
      throw new Error("Empty source text");
    }
    const formattedText = formatText(sourceText, {
      mergeLineBreaks: prefs.formatterMergeLineBreaks,
      fixHyphenation: prefs.formatterFixHyphenation,
      normalizeQuotes: prefs.formatterNormalizeQuotes,
      normalizeDashes: prefs.formatterNormalizeDashes,
      normalizeWidth: prefs.formatterNormalizeWidth,
      collapseWhitespace: prefs.formatterCollapseWhitespace,
      normalizeSymbols: prefs.formatterNormalizeSymbols,
    });
    const channelId =
      request.channelId ?? resolveActiveChannelId(request.readerContextId);
    const targetLang = prefs.targetLang;
    const sourceHash = hashSource(formattedText);

    // 入口先登记 pending 请求：缓存查询 await 期间若上下文被释放，
    // releaseContext 能把该请求并入 tombstone，查询返回后不会复活索引。
    const pendingId = this.trackPendingRequest(request.readerContextId);
    try {
      // 缓存命中
      if (prefs.cacheEnabled) {
        const cached = await queryCache(sourceHash, targetLang, channelId);
        if (cached) {
          const task: TranslateTaskInfo = {
            id: pendingId ?? this.nextId(),
            status: "success",
            sourceText,
            formattedText,
            translatedText: cached.translatedText,
            engine: cached.engine,
            fromCache: true,
            itemID: request.itemID ?? cached.itemID,
            readerContextId: request.readerContextId,
            channelId,
            createdAt: Date.now(),
            token: createCancelToken(),
            summary: cached.summary,
          };
          this.emit(task);
          // 缓存命中任务已在终态 emit（tombstone 已在 recordTask 清理），注销 pending
          this.untrackPendingRequest(request.readerContextId, pendingId, true);
          return task;
        }
      }
    } catch (e) {
      // 查询失败且无任务产生：清理 pending 与对应 tombstone 后照常抛出
      this.untrackPendingRequest(request.readerContextId, pendingId, false);
      throw e;
    }

    const token = createCancelToken();
    const task: TranslateTaskInfo = {
      id: pendingId ?? this.nextId(),
      status: "waiting",
      sourceText,
      formattedText,
      translatedText: "",
      itemID: request.itemID ?? null,
      readerContextId: request.readerContextId,
      channelId,
      createdAt: Date.now(),
      token,
    };
    // 附带上下文/分块信息给执行阶段
    (task as any)._context = request.context;
    this.queue.push(task);
    this.emit(task);
    // 任务对象已接管追踪（queue/tombstone），pending 表不再需要该 id。
    // 至此与 emit 之间无 await，释放不会插入二者之间。
    this.untrackPendingRequest(request.readerContextId, pendingId, true);
    void this.pump();
    return task;
  }

  /** 队列泵：单消费者 */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        if (!this.queue.length) break;
        const task = this.queue.shift()!;
        this.current = task;
        try {
          await this.execute(task);
        } catch (e) {
          if (e instanceof CancelError) {
            task.status = "cancelled";
          } else {
            task.status = "fail";
            task.error = (e as Error).message;
          }
          this.emit(task);
        } finally {
          this.current = null;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** 执行单个任务 */
  private async execute(task: TranslateTaskInfo): Promise<void> {
    task.status = "processing";
    this.emit(task);

    const detected = detectLang(task.formattedText);
    const sourceLang = resolveSourceLang(detected, prefs.sourceLang);
    const targetLang = prefs.targetLang;

    const channelId =
      task.channelId || resolveActiveChannelId(task.readerContextId);
    const svc = channelRegistry.get(channelId);
    const isLLM = svc?.kind === "llm";

    // 分块（渠道感知：MyMemory 匿名层单请求 ≤ 500 字符）
    const chunks = isLLM
      ? chunkTextByTokens(task.formattedText, 8000)
      : chunkText(task.formattedText, {
          maxChars: channelMaxChars(channelId),
        });

    const fullChunks: string[] = [];
    // 回退链起点：首个块用目标渠道，后续块沿用上一块生效渠道
    let fallbackStartId: TranslateChannelId = channelId;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const { result, channelId: usedId } =
        await channelRegistry.translateWithFallback(
          {
            id: task.id,
            sourceText: chunk,
            context: (task as any)._context,
            sourceLang,
            targetLang,
            channelId: fallbackStartId,
            token: task.token,
          },
          (c) => {
            // 流式回调：只累积文本（engine 在 translateWithFallback 返回后设置）
            task.translatedText += c.text;
            this.emit(task);
          },
        );
      fallbackStartId = usedId;
      fullChunks.push(result.text);
      task.translatedText = fullChunks.join("\n\n");
      task.engine = usedId;
      if (result.detectedLang) task.detectedLang = result.detectedLang;
      this.emit(task);
    }

    // 历史落库
    await addHistory({
      itemID: task.itemID ?? null,
      sourceHash: hashSource(task.formattedText),
      sourceText: task.sourceText,
      formattedText: task.formattedText,
      translatedText: task.translatedText,
      summary: task.summary ?? null,
      sourceLang,
      targetLang,
      engine: task.engine ?? channelId,
    });

    task.status = "success";
    this.emit(task);
  }

  /** 取消当前或队列中任务 */
  cancel(taskId: string): void {
    for (const t of this.queue) {
      if (t.id === taskId) {
        t.token.cancel();
        t.status = "cancelled";
        this.emit(t);
        this.queue = this.queue.filter((x) => x.id !== taskId);
        return;
      }
    }
    if (this.current?.id === taskId) {
      this.current.token.cancel();
    }
  }

  /** 取消全部 */
  cancelAll(): void {
    for (const t of this.queue) t.token.cancel();
    this.queue = [];
    this.current?.token.cancel();
  }

  /** 当前任务 */
  getCurrent(): TranslateTaskInfo | null {
    return this.current;
  }

  /** 队列中的任务（不含当前） */
  getQueued(): TranslateTaskInfo[] {
    return this.queue.slice();
  }
}
