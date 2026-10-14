/**
 * checkpoint() 的人类交互宿主适配：把 `CheckpointOptions.kind` 映射到 Pi 的对话框原语。
 *
 * 契约与哈希把 `kind: "confirm" | "input" | "select"`、`choices`、`timeoutMs`
 * 当作既成事实，本模块让宿主这一跳与之完整对齐，而非只发一个布尔 confirm。
 * 纯函数设计：一个假 ctx 即可覆盖四种 kind × 降级 × 超时的测试矩阵。
 */

import type { CheckpointOptions } from "../../workflow/types.js";

/** Pi 对话框三原语共用的可选参数（超时/中止）——不在此重抄一遍形状。 */
export type UiDialogOptions = { timeout?: number; signal?: AbortSignal };

/** 本适配需要的最小 UI 面：`hasUI` 为假即视为无头。 */
export interface CheckpointUiContext {
  hasUI?: boolean;
  ui?: {
    confirm?(title: string, message: string, options?: UiDialogOptions): Promise<boolean>;
    input?(title: string, placeholder?: string, options?: UiDialogOptions): Promise<string | undefined>;
    select?(title: string, options: string[], dialogOptions?: UiDialogOptions): Promise<string | undefined>;
  };
}

/** 对话框标题——三种 kind 共用，工作流脚本无法改写。 */
const DIALOG_TITLE = "Workflow checkpoint";

/**
 * 造 `WorkflowRunOptions.confirm`。
 *
 * 无 UI（后台/分离运行）时返回 `undefined`：`checkpoint()` 于是走它的无头路径
 * （`default` 或 `headless: "abort"`），与「不做交互」是同一件事，无需另设分支。
 *
 * 两种「没拿到人类值」的情形——对话框被取消、`timeoutMs` 到点自动关闭——都表现为
 * `undefined`/`false`，与无头同一条回退：取 `default`（缺省 true）。这是有意的：
 * 分开处理只会造出第三种语义，而没有人类在场时 `default` 本来就是既定的答案。
 */
export function createCheckpointConfirm(
  ctx: CheckpointUiContext | undefined,
): ((promptText: string, options: CheckpointOptions) => Promise<unknown>) | undefined {
  const ui = ctx?.hasUI ? ctx.ui : undefined;
  if (!ui) return undefined;
  return async (promptText: string, options: CheckpointOptions): Promise<unknown> => {
    // 超时交给对话框自己（Pi 会显示倒计时后自动关闭），不在这里另起计时器——
    // 否则两处超时对不上，且关闭后仍有一个悬空 timer 持有运行。
    const dialogOptions: UiDialogOptions | undefined = options.timeoutMs
      ? { timeout: options.timeoutMs }
      : undefined;
    const fallback = options.default ?? true;
    // input/select 没有「正文」位置（标题 + placeholder/选项），所以提问文本只能占用标题；
    // confirm 有正文位置，问题归正文，标题固定。两者都不丢信息。
    const titled = `${DIALOG_TITLE}: ${promptText}`;
    switch (options.kind ?? "confirm") {
      case "select": {
        // 无选项的 select 无意义：退回 default，不弹一个空对话框。
        const choices = options.choices;
        if (!choices || choices.length === 0 || !ui.select) return fallback;
        const chosen = await ui.select.call(ui, titled, choices, dialogOptions);
        return chosen === undefined ? fallback : chosen;
      }
      case "input": {
        if (!ui.input) return fallback;
        const typed = await ui.input.call(ui, titled, undefined, dialogOptions);
        return typed === undefined ? fallback : typed;
      }
      default: {
        if (!ui.confirm) return fallback;
        return ui.confirm.call(ui, DIALOG_TITLE, promptText, dialogOptions);
      }
    }
  };
}
