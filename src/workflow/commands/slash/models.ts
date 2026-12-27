/**
 * `/workflows-models` 命令处理器。
 *
 * 整个交互只调一次 `ctx.ui.custom()`：命令菜单、模型选择、思考级别、确认框都由
 * 常驻组件 `ModelsScreen` 内部切视图。overlay 只装一次，所以既不闪，指针也不会
 * 跳回列表顶部。
 *
 * 模型列表与内建 `/model` 一致：进档位后有搜索框并始终聚焦，边打边 fuzzy 过滤，
 * `↑↓` 移动，`enter` 确认。菜单视图不带搜索框——那层只有固定几项，过滤没意义，
 * 腾出的宽度用来把三个档位圈进一个圆角边框，与「切换/重置/退出」区分开。
 *
 * 不先 `waitForIdle`：模型正在输出时也能打开并刷新。
 *
 * 列表取自宿主会话的共享注册表，Pi 当前能用的提供方都会出现，包括扩展注册的
 * （如 `ollama-cloud`）。每个档位存一个模型规格串，可带 Pi CLI 风格的思考后缀，
 * 如 `openai-codex/gpt-5.5:xhigh`：编辑时先选模型，再选思考级别。
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  type Focusable,
  fuzzyFilter,
  Input,
  Key,
  matchesKey,
  type SelectItem,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { listAvailableModelSpecs, listAvailableModels } from "../../infra/models/registry.js";
import {
  formatModelSpecWithThinking,
  type ModelThinkingLevel,
  splitModelSpecThinking,
  THINKING_LEVELS,
} from "../../infra/models/spec.js";
import {
  buildDefaultTierConfig,
  getModelTierConfigPath,
  getProjectModelTierConfigPath,
  loadModelTierConfig,
  type ModelTierConfig,
  saveModelTierConfig,
  sortedTierNames,
} from "../../infra/models/tier.js";

type UiPick = Pick<ExtensionCommandContext, "ui" | "modelRegistry">;

type Scope = "global" | "project";

const DEFAULT_THINKING_CHOICE = "默认思考级别（跟随会话设置）";
const THINKING_CHOICES: readonly string[] = [DEFAULT_THINKING_CHOICE, ...THINKING_LEVELS];

const MENU_MAX_VISIBLE = 12;
const MODEL_MAX_VISIBLE = 14;

function fromThinkingChoice(choice: string | undefined): ModelThinkingLevel | undefined {
  return THINKING_LEVELS.find((level) => level === choice);
}

/** 当前展示的视图。全部在同一个常驻组件里切换，不拆 overlay。 */
export type ScreenView = "menu" | "model" | "thinking" | "confirm";

/** 一个内联确认，代替 `ctx.ui.confirm()`——后者会再开一个 overlay，又是一闪。 */
interface PendingConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
}

/**
 * 给一组行套圆角边框。
 *
 * pi-tui 的 `Box` 只有 padding 和背景色，不会画边框，所以这里自己按可见宽度
 * 画（`visibleWidth` / `truncateToWidth` 量宽，带 ANSI 的行也能对齐）。
 * 用来把三个档位圈成一块，与下面的操作项区分开。
 */
class BorderBox implements Component {
  private title = "";
  private lines: string[] = [];

  constructor(private readonly theme: Theme) {}

  setContent(title: string, lines: string[]): void {
    this.title = title;
    this.lines = lines;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const total = Math.max(10, width);
    const frame = (text: string) => this.theme.fg("borderMuted", text);
    const inner = Math.max(1, total - 4);

    const label = this.title ? ` ${this.title} ` : "";
    const fill = Math.max(0, total - 3 - visibleWidth(label));
    const head = `${frame("╭─")}${this.theme.fg("accent", label)}${frame("─".repeat(fill))}${frame("╮")}`;

    const body = this.lines.map((line) => {
      const fitted = visibleWidth(line) > inner ? truncateToWidth(line, inner, "…") : line;
      const pad = " ".repeat(Math.max(0, inner - visibleWidth(fitted)));
      return `${frame("│")} ${fitted}${pad} ${frame("│")}`;
    });

    return [head, ...body, frame(`╰${"─".repeat(Math.max(0, total - 2))}╯`)];
  }
}

/** ModelsScreen 需要的全部外部依赖，便于测试注入。 */
export interface ModelsScreenOptions {
  theme: Theme;
  tui: Pick<TUI, "requestRender">;
  modelRegistry: UiPick["modelRegistry"];
  /** 会话当前模型规格，用于生成默认档位。 */
  currentModelSpec?: string | undefined;
  /** 初始范围；主命令按项目配置是否存在决定。 */
  initialScope: Scope;
  /** 读取某范围的档位配置。 */
  loadForScope: (scope: Scope) => ModelTierConfig;
  /** 写回某范围的档位配置。 */
  saveForScope: (scope: Scope, config: ModelTierConfig) => void;
  notify: (message: string, level: "info") => void;
  /**
   * 单档位编辑模式：跳过菜单，直接从「选模型」开始，
   * 选定模型与思考级别后通过 `onResult` 归还新的档位映射。
   */
  editTier?: { tierName: string; tiers: Record<string, string>; onResult: (tiers: Record<string, string>) => void };
}

/**
 * 常驻的模型档位配置界面。
 *
 * 组件本身从不被卸载：所有视图切换都只是改自己的状态并重画子节点，
 * 因此不会有 overlay 拆除/重装造成的闪烁；选中位置由 `selectedIndex`
 * 持有，重画列表时按 value 复原，因此也不会跳回顶部。
 */
export class ModelsScreen extends Container implements Component, Focusable {
  private readonly theme: Theme;
  private readonly tui: Pick<TUI, "requestRender">;
  private readonly modelRegistry: UiPick["modelRegistry"];
  private readonly opts: ModelsScreenOptions;

  private readonly searchInput = new Input({ placeholder: "输入以搜索…" });
  private readonly headerText = new Text("", 1, 0);
  private readonly listContainer = new Container();
  private readonly borderBox: BorderBox;
  private readonly footerText = new Text("", 1, 0);

  private view: ScreenView;
  private scope: Scope;
  private config: ModelTierConfig;
  private dirty = false;
  private selectedIndex = 0;
  private pendingTierName: string | undefined;
  private pendingModelSpec: string | undefined;
  private confirm: PendingConfirm | undefined;
  private finished = false;
  private _focused = false;

  /** 结束时调用；由 `ctx.ui.custom()` 的 `done()` 注入。 */
  onFinish: () => void = () => {};

  constructor(opts: ModelsScreenOptions) {
    super();
    this.opts = opts;
    this.theme = opts.theme;
    this.borderBox = new BorderBox(opts.theme);
    this.tui = opts.tui;
    this.modelRegistry = opts.modelRegistry;
    this.scope = opts.initialScope;
    this.config = opts.editTier ? { tiers: { ...opts.editTier.tiers } } : opts.loadForScope(opts.initialScope);
    this.view = opts.editTier ? "model" : "menu";
    if (opts.editTier) {
      this.pendingTierName = opts.editTier.tierName;
      this.pendingModelSpec = this.tierModelSpec(opts.editTier.tierName);
    }

    // 子节点由 rebuildChildren() 按视图建（搜索框/边框并非始终存在）。

    // 单档位模式直接从模型列表开始，指针预落在已存模型上（没有则第一项）。
    if (opts.editTier) {
      this.selectByValue(this.pendingModelSpec ? `model:${this.pendingModelSpec}` : undefined);
    }

    this.searchInput.onSubmit = () => this.activateCurrent();
    this.searchInput.onEscape = () => {
      if (this.searchInput.getValue()) {
        this.searchInput.setValue("");
        this.selectedIndex = 0;
        this.refresh();
        return;
      }
      this.handleCancel();
    };

    this.refresh();
  }

  // --- 可聚焦组件 -----------------------------------------------------------

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    // 搜索框常驻却只在被聚焦时才画硬件光标（IME 候选窗定位依赖它）。
    this._focused = value;
    this.searchInput.focused = value;
  }

  // --- 输入 ---------------------------------------------------------------

  handleInput(data: string): void {
    if (this.finished) return;

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc) || matchesKey(data, Key.ctrl("c"))) {
      this.handleCancel();
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, Key.ctrl("p"))) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, Key.ctrl("n"))) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.moveSelection(-(this.maxVisible() - 1));
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.moveSelection(this.maxVisible() - 1);
      return;
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
      this.activateCurrent();
      return;
    }
    // 只有进入档位后的模型/思考列表才有搜索框；菜单不接受过滤。
    if (!this.searchVisible()) return;
    // `/` 唤起搜索的肌肉记忆：搜索框本就常驻，这里只是不让它变成过滤词。
    if (data === "/" && this.searchInput.getValue().length === 0) return;

    this.searchInput.handleInput(data);
    this.selectedIndex = 0;
    this.refresh();
  }

  // --- 断言/测试辅助 -------------------------------------------------------

  getView(): ScreenView {
    return this.view;
  }

  /** 当前可见（过滤后）的条目。 */
  getVisibleItems(): SelectItem[] {
    return this.filteredItems();
  }

  getSelectedValue(): string | undefined {
    return this.filteredItems()[this.selectedIndex]?.value;
  }

  getSearchQuery(): string {
    return this.searchInput.getValue();
  }

  /** 模拟键入一段文本（逐个字符走 handleInput，和真实输入一致）。 */
  typeQuery(text: string): void {
    for (const char of text) this.handleInput(char);
  }

  // --- 列表/选项 -----------------------------------------------------------

  private maxVisible(): number {
    if (this.view === "model") return MODEL_MAX_VISIBLE;
    if (this.view === "thinking") return THINKING_CHOICES.length + 1;
    if (this.view === "confirm") return 4;
    return MENU_MAX_VISIBLE;
  }

  private allItems(): SelectItem[] {
    if (this.view === "confirm") {
      return [
        { value: "confirm:yes", label: this.confirm?.confirmLabel ?? "继续" },
        { value: "confirm:no", label: "取消" },
      ];
    }
    if (this.view === "thinking") {
      const selectedModel = this.pendingModelSpec;
      const currentLevel = selectedModel ? this.storedThinkingFor(selectedModel) : undefined;
      return THINKING_CHOICES.map((choice) => ({
        value: `thinking:${choice}`,
        label: choice,
        ...(fromThinkingChoice(choice) === currentLevel && currentLevel ? { description: "当前" } : {}),
      }));
    }
    if (this.view === "model") {
      const currentModelSpec = this.currentTierModelSpec();
      return listAvailableModelSpecs(this.modelRegistry).map((spec) => ({
        value: `model:${spec}`,
        label: spec,
        ...(spec === currentModelSpec ? { description: "当前" } : {}),
      }));
    }

    const scopeLabel = this.scope === "project" ? "项目" : "全局";
    const tiers = sortedTierNames(this.config);
    // 档位进边框、操作项排在框下：两类条目的视觉分层由 renderList 完成。
    return [
      ...tiers.map((name) => ({
        value: `tier:${name}`,
        label: `${name} 档位`,
        description: this.config.tiers[name] || "（未设置）",
      })),
      {
        value: "switch-scope",
        label: this.scope === "project" ? "切换到全局" : "切换到项目",
        description: `当前：${scopeLabel}`,
      },
      { value: "reset", label: "重置为默认" },
      { value: this.dirty ? "save-exit" : "exit", label: this.dirty ? "保存并退出" : "退出" },
    ];
  }

  private filteredItems(): SelectItem[] {
    const items = this.allItems();
    const query = this.searchInput.getValue().trim();
    if (!query) return items;
    return fuzzyFilter(items, query, (item) => `${item.label} ${item.description ?? ""} ${item.value}`);
  }

  private selectByValue(value: string | undefined): void {
    if (!value) {
      this.selectedIndex = 0;
      return;
    }
    const index = this.filteredItems().findIndex((item) => item.value === value);
    this.selectedIndex = index >= 0 ? index : 0;
  }

  private moveSelection(delta: number): void {
    const items = this.filteredItems();
    if (items.length === 0) return;
    const next = (this.selectedIndex + delta + items.length) % items.length;
    this.selectedIndex = next;
    this.refresh();
  }

  private activateCurrent(): void {
    const item = this.filteredItems()[this.selectedIndex];
    if (!item) return;
    this.activate(item.value);
  }

  // --- 视图切换 ------------------------------------------------------------

  private activate(value: string): void {
    if (this.view === "confirm") {
      const state = this.confirm;
      this.confirm = undefined;
      this.view = "menu";
      this.searchInput.setValue("");
      if (value === "confirm:yes") {
        this.selectByValue(this.confirmReturnValue);
        state?.onConfirm();
        return;
      }
      this.selectByValue(this.confirmReturnValue);
      this.refresh();
      return;
    }

    if (this.view === "thinking") {
      this.applyThinking(value.slice("thinking:".length));
      return;
    }

    if (this.view === "model") {
      this.pendingModelSpec = value.slice("model:".length);
      this.view = "thinking";
      this.searchInput.setValue("");
      this.selectByValue(`thinking:${this.storedThinkingFor(this.pendingModelSpec) ?? DEFAULT_THINKING_CHOICE}`);
      this.refresh();
      return;
    }

    // view === "menu"
    if (value.startsWith("tier:")) {
      this.enterTier(value.slice("tier:".length));
      return;
    }
    if (value === "switch-scope") {
      this.requestScopeSwitch();
      return;
    }
    if (value === "reset") {
      this.requestReset();
      return;
    }
    if (value === "save-exit") {
      this.opts.saveForScope(this.scope, this.config);
      this.opts.notify(this.scope === "project" ? "项目模型档位已保存。" : "模型档位已保存。", "info");
      this.finish();
      return;
    }
    if (value === "exit") {
      this.finish();
    }
  }

  private enterTier(tierName: string): void {
    this.pendingTierName = tierName;
    this.pendingModelSpec = this.tierModelSpec(tierName);
    this.view = "model";
    this.searchInput.setValue("");
    this.selectByValue(this.pendingModelSpec ? `model:${this.pendingModelSpec}` : undefined);
    this.refresh();
  }

  private applyThinking(thinkingLabel: string): void {
    const modelSpec = this.pendingModelSpec;
    const tierName = this.pendingTierName ?? this.opts.editTier?.tierName;
    this.searchInput.setValue("");
    if (!modelSpec || !tierName) {
      this.view = "menu";
      this.refresh();
      return;
    }
    const result = formatModelSpecWithThinking(modelSpec, fromThinkingChoice(thinkingLabel));

    if (this.opts.editTier) {
      const tiers = this.opts.editTier.tiers;
      if (result !== tiers[tierName]) {
        this.opts.notify(`"${tierName}" 档位：${result}`, "info");
        this.opts.editTier.onResult({ ...tiers, [tierName]: result });
      }
      this.finish();
      return;
    }

    this.config = { ...this.config, tiers: { ...this.config.tiers, [tierName]: result } };
    this.dirty = true;
    this.opts.notify(`"${tierName}" 档位：${result}`, "info");
    this.view = "menu";
    this.pendingModelSpec = undefined;
    this.pendingTierName = undefined;
    // 回到菜单仍停在这一档上，指针不动。
    this.selectByValue(`tier:${tierName}`);
    this.refresh();
  }

  /** 确认框取消/确认后回到菜单时该停在哪一项。 */
  private confirmReturnValue: string | undefined;

  private requestScopeSwitch(): void {
    const next: Scope = this.scope === "project" ? "global" : "project";
    const apply = () => {
      this.scope = next;
      this.config = this.opts.loadForScope(next);
      this.dirty = false;
      // 就地刷新同一项，不重建界面也不移动指针。
      this.view = "menu";
      this.selectByValue("switch-scope");
      this.refresh();
    };
    if (!this.dirty) {
      apply();
      return;
    }
    this.openConfirm(
      {
        title: "切换范围",
        message: "未保存的修改将丢弃。继续？",
        confirmLabel: "继续切换",
        onConfirm: apply,
      },
      "switch-scope",
    );
  }

  private requestReset(): void {
    this.openConfirm(
      {
        title: "重置模型档位",
        message: "将按可用模型列表重置档位。是否继续？",
        confirmLabel: "重置",
        onConfirm: () => {
          this.config = this.buildDefaults();
          this.dirty = true;
          this.opts.notify("档位已重置为默认，保存并退出后生效。", "info");
          this.view = "menu";
          this.selectByValue("reset");
          this.refresh();
        },
      },
      "reset",
    );
  }

  private openConfirm(confirm: PendingConfirm, returnValue: string): void {
    this.confirm = confirm;
    this.confirmReturnValue = returnValue;
    this.view = "confirm";
    this.searchInput.setValue("");
    this.selectedIndex = 0;
    this.refresh();
  }

  private handleCancel(): void {
    if (this.searchInput.getValue()) {
      this.searchInput.setValue("");
      this.selectedIndex = 0;
      this.refresh();
      return;
    }
    if (this.view === "confirm") {
      this.confirm = undefined;
      this.view = "menu";
      this.selectByValue(this.confirmReturnValue);
      this.refresh();
      return;
    }
    if (this.view === "thinking") {
      // 退回模型选择，模型仍停在原处。
      this.view = "model";
      this.selectByValue(this.pendingModelSpec ? `model:${this.pendingModelSpec}` : undefined);
      this.refresh();
      return;
    }
    if (this.view === "model") {
      if (this.opts.editTier) {
        this.finish();
        return;
      }
      this.view = "menu";
      this.selectByValue(this.pendingTierName ? `tier:${this.pendingTierName}` : undefined);
      this.refresh();
      return;
    }
    this.finish();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.onFinish();
  }

  // --- 模型/档位查询 -------------------------------------------------------

  private buildDefaults(): ModelTierConfig {
    return buildDefaultTierConfig(this.opts.currentModelSpec, listAvailableModels(this.modelRegistry));
  }

  private knownModelSpecs(): string[] | undefined {
    const available = listAvailableModelSpecs(this.modelRegistry);
    return available.length > 0 ? available : undefined;
  }

  private tierModelSpec(tierName: string): string | undefined {
    return splitModelSpecThinking(this.config.tiers[tierName], this.knownModelSpecs()).modelSpec;
  }

  private currentTierModelSpec(): string | undefined {
    return this.pendingTierName ? this.tierModelSpec(this.pendingTierName) : undefined;
  }

  /** 某模型在目标档位里已存的思考级别（只在该模型就是档位模型时才有效）。 */
  private storedThinkingFor(modelSpec: string): ModelThinkingLevel | undefined {
    const tierName = this.pendingTierName ?? this.opts.editTier?.tierName;
    if (!tierName) return undefined;
    const parts = splitModelSpecThinking(this.config.tiers[tierName], this.knownModelSpecs());
    return parts.modelSpec === modelSpec ? parts.thinkingLevel : undefined;
  }

  // --- 渲染 ---------------------------------------------------------------

  private refresh(): void {
    this.renderHeader();
    this.renderList();
    this.footerText.setText(this.theme.fg("dim", this.footerTextValue()));
    this.tui.requestRender();
  }

  private renderHeader(): void {
    const lines = [this.theme.fg("accent", this.title())];
    if (this.view === "confirm" && this.confirm) {
      lines.push("", this.theme.fg("warning", `  ${this.confirm.message}`));
    }
    this.headerText.setText(lines.join("\n"));
  }

  private title(): string {
    if (this.opts.editTier) {
      const tierName = this.opts.editTier.tierName;
      return this.view === "thinking" ? `为 "${tierName}" 档位选择思考级别` : `为 "${tierName}" 选择模型`;
    }
    if (this.view === "confirm") return this.confirm?.title ?? "确认";
    if (this.view === "model" || this.view === "thinking") {
      const tierName = this.pendingTierName ?? "";
      return this.view === "model" ? `为 "${tierName}" 选择模型` : `为 "${tierName}" 档位选择思考级别`;
    }
    return `模型档位配置（${this.scope === "project" ? "项目" : "全局"}）`;
  }

  private footerTextValue(): string {
    if (this.view === "confirm") return "↑↓ 选择  enter 确认  esc 返回";
    const parts = ["↑↓ 选择", "enter 确认", "esc " + (this.view === "menu" && !this.opts.editTier ? "退出" : "返回")];
    // 只有进档位后才有搜索框，菜单层不提搜索。
    if (this.searchVisible()) parts.splice(3, 0, "/ 或直接打字搜索");
    if (this.dirty) parts.push("● 未保存修改");
    return parts.join("  ·  ");
  }

  private searchVisible(): boolean {
    // 搜索只对「进档位后的模型/思考列表」有意义：几十个模型条目才说得上难找。
    // 菜单那层只有固定几项，不显示搜索框，同时腾出高度给档位边框。
    return this.view === "model" || this.view === "thinking";
  }

  /** 单个列表项的渲染：光标 + 标签 + 灰色描述。 */
  private itemLine(item: SelectItem, isSelected: boolean): string {
    const cursor = isSelected ? this.theme.fg("accent", "→ ") : "  ";
    const label = isSelected ? this.theme.fg("accent", item.label) : item.label;
    const description = item.description ? this.theme.fg("muted", `  ${item.description}`) : "";
    return `${cursor}${label}${description}`;
  }

  private renderList(): void {
    this.listContainer.clear();
    this.rebuildChildren();

    const items = this.filteredItems();
    const maxVisible = this.maxVisible();

    if (items.length === 0) {
      this.listContainer.addChild(
        new Text(this.theme.fg("warning", this.searchInput.getValue() ? "  没有匹配项" : "  （空）"), 1, 0),
      );
      this.borderBox.setContent("", []);
      return;
    }

    // 菜单：三个档位圈在边框里，操作项另起一组，视觉上分层。
    if (this.view === "menu") {
      const { tierRows, actionRows } = this.splitMenuRows(items);
      this.borderBox.setContent("档 位", tierRows);
      this.listContainer.addChild(new Text("", 1, 0));
      for (const line of actionRows) this.listContainer.addChild(new Text(line, 1, 0));
      return;
    }

    // 模型/思考列表：选中行尽量居中，长列表也能看见上下文。
    const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), items.length - maxVisible));
    const end = Math.min(start + maxVisible, items.length);
    for (let index = start; index < end; index += 1) {
      const item = items[index];
      if (!item) continue;
      this.listContainer.addChild(new Text(this.itemLine(item, index === this.selectedIndex), 1, 0));
    }
    if (items.length > maxVisible) {
      this.listContainer.addChild(new Text(this.theme.fg("dim", `(${this.selectedIndex + 1}/${items.length})`), 1, 0));
    }
  }

  /**
   * 按当前视图重建子节点：搜索框只在进档位后的列表里存在，
   * 档位边框只在菜单里存在。不在树上就不占行、也不参与宽度计算。
   */
  private rebuildChildren(): void {
    this.clear();
    this.addChild(this.headerText);
    this.addChild(new Spacer(1));
    if (this.searchVisible()) this.addChild(this.searchInput);
    if (this.view === "menu") this.addChild(this.borderBox);
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));
    this.addChild(this.footerText);
  }

  private static readonly ACTION_VALUES = new Set(["switch-scope", "reset", "save-exit", "exit"]);

  private isActionItem(value: string): boolean {
    return ModelsScreen.ACTION_VALUES.has(value);
  }

  /** 把菜单分成「档位」与「操作」两组：档位进边框，操作项在下。 */
  private splitMenuRows(items: SelectItem[]): { tierRows: string[]; actionRows: string[] } {
    const selectedValue = items[this.selectedIndex]?.value;
    const tierRows: string[] = [];
    const actionRows: string[] = [];
    for (const item of items) {
      const line = this.itemLine(item, item.value === selectedValue);
      (this.isActionItem(item.value) ? actionRows : tierRows).push(line);
    }
    return { tierRows, actionRows };
  }
}

/** 模型档位界面：一次 `ctx.ui.custom()` 里跑完整个交互（入口是 `/workflows models`）。 */
export async function openWorkflowModels(ctx: Parameters<NonNullable<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>>[1]): Promise<void> {
      // 不 waitForIdle：与内建 /model 一样，流式输出中也可开 UI。
      const cwd = ctx.cwd || process.cwd();
      const globalPath = getModelTierConfigPath();
      const projectPath = getProjectModelTierConfigPath(cwd);
      const scope: Scope = existsSync(projectPath) ? "project" : "global";
      const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      // 须显式传入宿主会话注册表：自 pi 0.80.8 起，listAvailableModels()
      // 内部无注册表回退会异步初始化，首次调用常返回 []，默认档位会从空列表排出。
      const defaults = () => buildDefaultTierConfig(currentModel, listAvailableModels(ctx.modelRegistry));
      const loadForScope = (next: Scope): ModelTierConfig => {
        if (next === "project") return loadModelTierConfig({ cwd }) ?? defaults();
        return loadModelTierConfig(globalPath) ?? defaults();
      };

      await ctx.ui.custom<void>((tui: TUI, theme: Theme, _keybindings, done) => {
        const screen = new ModelsScreen({
          theme,
          tui,
          modelRegistry: ctx.modelRegistry,
          currentModelSpec: currentModel,
          initialScope: scope,
          loadForScope,
          saveForScope: (target, config) => {
            saveModelTierConfig(config, target === "project" ? projectPath : globalPath);
          },
          notify: (message, level) => ctx.ui.notify(message, level),
        });
        screen.onFinish = () => done(undefined);
        return screen;
      });
}
