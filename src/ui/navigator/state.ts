/** `/workflows` 导航器状态机。 */

import type { SavedWorkflow } from "../../infra/persistence/saved.js";
import { savedIdentity, sameIdentity } from "./identity.js";
import { graphemes, safeInputText } from "./input.js";
import type { NavigatorModel } from "./model.js";
import type {
  ItemIdentity,
  ItemKind,
  NavigatorInputMode,
  NavigatorSnapshot,
  ViewKind,
  VisibleNavigatorItem,
} from "./types.js";
import type { WorktreeCleanupRow } from "../../manager/worktree-cleanup.js";

/** 导航状态机。runs 面板的选择是条目身份；cursor 只是该身份的渲染位置。 */
type StackFrame = {
  kind: ViewKind;
  cursor: number;
  runId?: string;
  phase?: string;
  agentId?: number;
  savedName?: string;
  savedIdentity?: Extract<ItemIdentity, { kind: "saved" }>;
  selected?: ItemIdentity;
};

export type ConfirmKind = "pause" | "stop" | "deleteSaved" | "deleteRun";
type ConfirmationContext = {
  kind: ViewKind;
  runId?: string;
  phase?: string;
  agentId?: number;
  savedIdentity?: Extract<ItemIdentity, { kind: "saved" }>;
};
type PendingConfirmation = {
  action: ConfirmKind;
  target: ItemIdentity;
  cursor: number;
  filter: string;
  context: ConfirmationContext;
};

export class NavigatorState {
  private stack: StackFrame[] = [{ kind: "runs", cursor: 0 }];
  private pending?: PendingConfirmation;
  private renameTarget?: Extract<ItemIdentity, { kind: "saved" }>;
  private filterSelection?: ItemIdentity;
  mode: NavigatorInputMode = "browse";
  filter = "";
  draft = "";
  scroll = 0;
  tailing = false;
  pagerOpen = false;
  /** worktree 清理面板行（mode === worktreeCleanup） */
  worktreeRows: WorktreeCleanupRow[] = [];
  worktreeRunId?: string;
  worktreeSealHint = "";
  worktreeMessage = "";
  /** 只读 sidecar pager（mode === filePager） */
  filePager?: {
    runId: string;
    kind: "log" | "policy" | "sealedPolicy";
    title: string;
    lines: string[];
    scroll: number;
  };
  private pageSize = 1;
  private top(): StackFrame {
    return this.stack[this.stack.length - 1];
  }
  get kind(): ViewKind {
    return this.top().kind;
  }
  get cursor(): number {
    return this.top().cursor;
  }
  set cursor(val: number) {
    this.cancelConfirmation();
    this.top().cursor = val;
  }
  get runId(): string | undefined {
    return this.top().runId;
  }
  get phase(): string | undefined {
    return this.top().phase;
  }
  get agentId(): number | undefined {
    return this.top().agentId;
  }
  get savedName(): string | undefined {
    return this.top().savedName;
  }
  get depth(): number {
    return this.stack.length;
  }
  get confirmationAction(): ConfirmKind | undefined {
    return this.pending?.action;
  }

  /** 任何列表/过滤/管理器变更后协调选择，不漂移。 */
  reconcile(snapshot: NavigatorSnapshot): void {
    if (this.kind !== "runs") return;
    // 注意：挂起的确认**刻意不**被管理器事件取消——
    // 仅 tokenUsage 就会按每个流式 agent ~4 次/秒触发，双击确认窗口
    // 根本活不下来。confirm() 会针对当前项重新校验光标/过滤/上下文
    // 与**目标身份**，因此过期的确认无法作用于错误的行。
    const top = this.top();
    const index = snapshot.items.findIndex((item) => sameIdentity(top.selected, item.identity));
    if (index >= 0) {
      top.cursor = index;
      return;
    }
    // 过滤、删除、重命名或管理器刷新移除上一身份时，保留最近的一行。
    // 非空列表始终有一行可选。
    top.selected = undefined;
    top.cursor = snapshot.items.length ? Math.max(0, Math.min(top.cursor, snapshot.items.length - 1)) : 0;
    if (snapshot.items.length) top.selected = snapshot.items[top.cursor]?.identity;
  }
  /**
   * @deprecated 为源码兼容保留的 no-op：管理器事件不再取消确认，
   * 渲染帧自己会 reconcile。
   */
  noteManagerEvent(_snapshot: NavigatorSnapshot): void {}
  currentItem(snapshot: NavigatorSnapshot): VisibleNavigatorItem | undefined {
    this.reconcile(snapshot);
    return snapshot.items.find((item) => sameIdentity(this.top().selected, item.identity));
  }
  itemKindAt(model: NavigatorModel, cursor: number): ItemKind {
    const snapshot = model.visible(this.filter);
    this.reconcile(snapshot);
    return snapshot.items[cursor]?.kind ?? "run";
  }
  clamp(count: number) {
    const top = this.top();
    top.cursor = count <= 0 ? 0 : Math.max(0, Math.min(top.cursor, count - 1));
  }
  moveRuns(delta: number, snapshot: NavigatorSnapshot): void {
    this.cancelConfirmation();
    this.reconcile(snapshot);
    if (!snapshot.items.length) return;
    const current = snapshot.items.findIndex((item) => sameIdentity(this.top().selected, item.identity));
    const base = current >= 0 ? current : this.cursor;
    const next = (base + delta + snapshot.items.length) % snapshot.items.length;
    this.top().cursor = next;
    this.top().selected = snapshot.items[next]?.identity;
  }
  move(delta: number, count: number, snapshot?: NavigatorSnapshot) {
    if (this.kind === "detail" || this.kind === "savedDetail") {
      if (this.kind === "detail") this.pagerOpen = true;
      if (delta < 0) this.tailing = false;
      this.scroll = Math.max(0, this.scroll + delta);
      return;
    }
    if (count <= 0) return;
    this.cancelConfirmation();
    const top = this.top();
    top.cursor = (top.cursor + delta + count) % count;
    if (this.kind === "runs" && snapshot) top.selected = snapshot.items[top.cursor]?.identity;
  }
  setPageSize(rows: number) {
    this.pageSize = Math.max(1, rows);
  }
  movePage(direction: -1 | 1, count: number, snapshot?: NavigatorSnapshot) {
    const delta = direction * Math.max(1, this.pageSize - 1);
    if (this.kind === "detail" || this.kind === "savedDetail") {
      if (this.kind === "detail") this.pagerOpen = true;
      if (direction < 0) this.tailing = false;
      this.scroll = Math.max(0, this.scroll + delta);
      return;
    }
    if (count <= 0) return;
    this.cancelConfirmation();
    this.top().cursor = Math.max(0, Math.min(count - 1, this.cursor + delta));
    if (this.kind === "runs" && snapshot) this.top().selected = snapshot.items[this.cursor]?.identity;
  }
  jump(edge: "start" | "end", count: number, snapshot?: NavigatorSnapshot) {
    if (this.kind === "detail" || this.kind === "savedDetail") {
      if (this.kind === "detail") this.pagerOpen = true;
      this.tailing = this.kind === "detail" && edge === "end";
      this.scroll = edge === "start" ? 0 : Number.MAX_SAFE_INTEGER;
      return;
    }
    this.cancelConfirmation();
    this.cursor = edge === "start" || count <= 0 ? 0 : count - 1;
    if (this.kind === "runs" && snapshot) this.top().selected = snapshot.items[this.cursor]?.identity;
  }
  openPager(): boolean {
    if (this.kind !== "detail") return false;
    if (!this.pagerOpen) {
      this.pagerOpen = true;
      this.scroll = 0;
    }
    return true;
  }
  togglePager(): boolean {
    if (this.kind !== "detail") return false;
    if (!this.pagerOpen) return this.openPager();
    this.pagerOpen = false;
    this.scroll = 0;
    this.tailing = false;
    return false;
  }
  toggleTail(): boolean {
    if (this.kind !== "detail") return false;
    this.pagerOpen = true;
    this.tailing = !this.tailing;
    if (this.tailing) this.scroll = Number.MAX_SAFE_INTEGER;
    return this.tailing;
  }
  drill(model: NavigatorModel, provided?: NavigatorSnapshot): boolean {
    const top = this.top();
    if (top.kind === "runs") {
      const snapshot = provided ?? model.visible(this.filter);
      const item = this.currentItem(snapshot);
      if (!item) return false;
      this.cancelConfirmation();
      if (item.kind === "run") {
        this.filter = "";
        this.mode = "browse";
        this.stack.push({ kind: "phases", cursor: 0, runId: item.row.runId });
      } else {
        this.scroll = 0;
        this.tailing = false;
        this.pagerOpen = false;
        this.stack.push({
          kind: "savedDetail",
          cursor: 0,
          savedName: item.workflow.name,
          savedIdentity: item.identity,
        });
      }
      return true;
    }
    if (top.kind === "phases" && top.runId) {
      const phase = model.phases(top.runId)[top.cursor];
      if (!phase) return false;
      this.stack.push({ kind: "agents", cursor: 0, runId: top.runId, phase: phase.title });
      return true;
    }
    if (top.kind === "agents" && top.runId && top.phase) {
      const agent = model.agents(top.runId, top.phase)[top.cursor];
      if (!agent) return false;
      this.scroll = 0;
      this.tailing = false;
      this.pagerOpen = false;
      this.stack.push({ kind: "detail", cursor: 0, runId: top.runId, phase: top.phase, agentId: agent.id });
      return true;
    }
    return false;
  }
  /** P1 Studio：进入该 run 的时间轴视图；可把光标/滚动落到失败行。 */
  enterTimeline(runId: string, opts?: { cursor?: number; scroll?: number }): void {
    this.cancelConfirmation();
    this.tailing = false;
    this.pagerOpen = false;
    const cursor = Math.max(0, opts?.cursor ?? 0);
    this.scroll = Math.max(0, opts?.scroll ?? 0);
    this.stack.push({ kind: "timeline", cursor, runId });
  }

  back(): boolean {
    this.cancelConfirmation();
    if (this.mode === "filter" || this.mode === "rename") {
      this.cancelInput();
      return true;
    }
    // Esc 首先清除已生效的过滤器，同时保持导航器打开；无过滤器时的
    // 第二次 Esc 才走常规的栈/返回行为。
    if (this.kind === "runs" && this.filter) {
      this.filter = "";
      this.draft = "";
      return true;
    }
    if (this.kind === "detail" && this.pagerOpen) {
      this.pagerOpen = false;
      this.scroll = 0;
      this.tailing = false;
      return true;
    }
    if (this.stack.length <= 1) return false;
    this.stack.pop();
    this.scroll = 0;
    this.tailing = false;
    this.pagerOpen = false;
    return true;
  }
  activeRunId(model: NavigatorModel, snapshot?: NavigatorSnapshot): string | undefined {
    if (this.runId) return this.runId;
    if (this.kind !== "runs") return undefined;
    const item = this.currentItem(snapshot ?? model.visible(this.filter));
    return item?.kind === "run" ? item.row.runId : undefined;
  }
  activeSaved(snapshot: NavigatorSnapshot, allSaved: SavedWorkflow[]): SavedWorkflow | undefined {
    if (this.kind === "runs") {
      const item = this.currentItem(snapshot);
      return item?.kind === "saved" ? item.workflow : undefined;
    }
    if (this.kind === "savedDetail") {
      const identity = this.top().savedIdentity;
      return allSaved.find((workflow) => sameIdentity(identity, savedIdentity(workflow)));
    }
    return undefined;
  }
  beginFilter(): void {
    if (this.kind !== "runs") return;
    this.cancelConfirmation();
    this.mode = "filter";
    this.draft = this.filter;
    this.filterSelection = this.top().selected;
  }
  /** 编辑过滤器文本时用于渲染实时草稿的查询。 */
  effectiveFilter(): string {
    return this.mode === "filter" ? this.draft : this.filter;
  }
  beginRename(workflow: SavedWorkflow): void {
    this.cancelConfirmation();
    this.mode = "rename";
    this.draft = workflow.name;
    this.renameTarget = savedIdentity(workflow);
  }
  appendInput(data: string): void {
    if (this.mode === "filter" || this.mode === "rename") this.draft += safeInputText(data);
  }
  backspaceInput(): void {
    if (this.mode === "filter" || this.mode === "rename") this.draft = graphemes(this.draft).slice(0, -1).join("");
  }
  applyFilter(model: NavigatorModel): NavigatorSnapshot {
    this.filter = this.draft;
    this.mode = "browse";
    this.draft = "";
    const snapshot = model.visible(this.filter);
    this.reconcile(snapshot);
    this.filterSelection = undefined;
    return snapshot;
  }
  takeRename(): { target: Extract<ItemIdentity, { kind: "saved" }>; name: string } | undefined {
    if (this.mode !== "rename" || !this.renameTarget) return undefined;
    const result = { target: this.renameTarget, name: this.draft };
    this.mode = "browse";
    this.draft = "";
    this.renameTarget = undefined;
    return result;
  }
  replaceSavedIdentity(previous: Extract<ItemIdentity, { kind: "saved" }>, workflow: SavedWorkflow): void {
    const next = savedIdentity(workflow);
    for (const frame of this.stack) {
      if (frame.selected && sameIdentity(frame.selected, previous)) frame.selected = next;
      if (frame.savedIdentity && sameIdentity(frame.savedIdentity, previous)) {
        frame.savedIdentity = next;
        frame.savedName = workflow.name;
      }
    }
  }

  cancelInput(): void {
    // 取消过滤器编辑绝不能丢弃最后一条已生效的查询。同时恢复编辑开始时
    // 选中的身份——输入过程中草稿可能短暂地把它过滤掉了。
    if (this.mode === "filter" && this.filterSelection) this.top().selected = this.filterSelection;
    this.mode = "browse";
    this.draft = "";
    this.filterSelection = undefined;
    this.renameTarget = undefined;
  }
  private confirmationContext(): ConfirmationContext {
    const frame = this.top();
    return {
      kind: frame.kind,
      runId: frame.runId,
      phase: frame.phase,
      agentId: frame.agentId,
      savedIdentity: frame.savedIdentity,
    };
  }
  private sameConfirmationContext(context: ConfirmationContext): boolean {
    const current = this.confirmationContext();
    return (
      current.kind === context.kind &&
      current.runId === context.runId &&
      current.phase === context.phase &&
      current.agentId === context.agentId &&
      ((!current.savedIdentity && !context.savedIdentity) || sameIdentity(current.savedIdentity, context.savedIdentity))
    );
  }
  beginConfirmation(action: ConfirmKind, target: ItemIdentity, snapshot: NavigatorSnapshot): boolean {
    if (this.mode !== "browse") return false;
    this.pending = {
      action,
      target,
      cursor: this.cursor,
      filter: snapshot.filter,
      context: this.confirmationContext(),
    };
    this.mode = "confirm";
    return true;
  }
  confirm(action: ConfirmKind, snapshot: NavigatorSnapshot): ItemIdentity | undefined {
    const pending = this.pending;
    this.pending = undefined;
    this.mode = "browse";
    if (
      !pending ||
      pending.action !== action ||
      pending.cursor !== this.cursor ||
      pending.filter !== snapshot.filter ||
      !this.sameConfirmationContext(pending.context)
    )
      return undefined;
    if (this.kind === "savedDetail") {
      return sameIdentity(this.top().savedIdentity, pending.target) ? pending.target : undefined;
    }
    if (this.kind === "runs") {
      const current = this.currentItem(snapshot);
      return sameIdentity(current?.identity, pending.target) ? pending.target : undefined;
    }
    // 下钻视图绑定的是不可变的帧 runId，而不是 runs 的选择。
    return pending.target.kind === "run" && pending.target.runId === this.runId ? pending.target : undefined;
  }

  beginWorktreeCleanup(runId: string, rows: WorktreeCleanupRow[], sealHint: string, message = ""): void {
    this.cancelConfirmation();
    this.worktreeRunId = runId;
    this.worktreeRows = rows.map((r) => ({ ...r, selected: false }));
    this.worktreeSealHint = sealHint;
    this.worktreeMessage = message;
    this.mode = "worktreeCleanup";
    this.cursor = 0;
  }

  exitWorktreeCleanup(): void {
    if (this.mode === "worktreeCleanup") this.mode = "browse";
    this.worktreeRows = [];
    this.worktreeRunId = undefined;
    this.worktreeSealHint = "";
    this.worktreeMessage = "";
  }

  toggleWorktreeSelection(): boolean {
    if (this.mode !== "worktreeCleanup") return false;
    const row = this.worktreeRows[this.cursor];
    if (!row || !row.deletable) return false;
    row.selected = !row.selected;
    return true;
  }

  selectedWorktreePaths(): string[] {
    return this.worktreeRows.filter((r) => r.selected && r.deletable).map((r) => r.path);
  }
  selectedMergeableWorktreePaths(): string[] {
    return this.worktreeRows.filter((r) => r.selected && r.mergeable).map((r) => r.path);
  }

  moveWorktree(delta: number): void {
    if (this.mode !== "worktreeCleanup") return;
    const n = this.worktreeRows.length;
    if (n <= 0) return;
    const top = this.top();
    top.cursor = (top.cursor + delta + n) % n;
  }
  beginFilePager(input: {
    runId: string;
    kind: "log" | "policy" | "sealedPolicy";
    title: string;
    lines: string[];
  }): void {
    this.cancelConfirmation();
    this.exitWorktreeCleanup();
    this.filePager = {
      runId: input.runId,
      kind: input.kind,
      title: input.title,
      lines: input.lines,
      scroll: 0,
    };
    this.mode = "filePager";
  }

  exitFilePager(): void {
    if (this.mode === "filePager") this.mode = "browse";
    this.filePager = undefined;
  }

  scrollFilePager(delta: number, pageSize: number): void {
    if (this.mode !== "filePager" || !this.filePager) return;
    const n = this.filePager.lines.length;
    const maxScroll = Math.max(0, n - Math.max(1, pageSize));
    this.filePager.scroll = Math.max(0, Math.min(maxScroll, this.filePager.scroll + delta));
  }

  jumpFilePager(edge: "start" | "end", pageSize: number): void {
    if (this.mode !== "filePager" || !this.filePager) return;
    const n = this.filePager.lines.length;
    const maxScroll = Math.max(0, n - Math.max(1, pageSize));
    this.filePager.scroll = edge === "start" ? 0 : maxScroll;
  }

  cancelConfirmation(): void {
    if (this.mode === "confirm") this.mode = "browse";
    this.pending = undefined;
  }
}

