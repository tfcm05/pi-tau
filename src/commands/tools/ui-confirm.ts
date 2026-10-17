/**
 * checkpoint() 的人类交互宿主适配：把 `CheckpointOptions.kind` 映射到 Pi 的对话框原语。
 *
 * 契约与哈希把 `kind: "confirm" | "input" | "select"`、`choices`、`timeoutMs`
 * 当作既成事实，本模块让宿主这一跳与之完整对齐，而非只发一个布尔 confirm。
 * 纯函数设计：一个假 ctx 即可覆盖四种 kind × 降级 × 超时的测试矩阵。
 */

import type { CheckpointOptions } from "../../workflow/types.js";
import { WorkflowError, WorkflowErrorCode } from "../../infra/runtime/errors.js";

/** Pi 对话框三原语共用的可选参数（超时/中止）——不在此重抄一遍形状。 */
export type UiDialogOptions = { timeout?: number; signal?: AbortSignal };

/** 本适配需要的最小 UI 面：`hasUI` 为假即视为无头。 */
export interface CheckpointUiContext {
  hasUI?: boolean;
  ui?: {
    /** `undefined` = 取消/超时；`true`/`false` 是有效回答（false 不得被 default 顶掉）。 */
    confirm?(title: string, message: string, options?: UiDialogOptions): Promise<boolean | undefined>;
    input?(title: string, placeholder?: string, options?: UiDialogOptions): Promise<string | undefined>;
    select?(title: string, options: string[], dialogOptions?: UiDialogOptions): Promise<string | undefined>;
  };
}

/** 对话框标题——三种 kind 共用，工作流脚本无法改写。 */
const DIALOG_TITLE = "Workflow checkpoint";

/**
 * 造 `WorkflowRunOptions.confirm`。
 *
 * 无 UI（后台/分离运行）时返回 `undefined`：`checkpoint()` 走无头路径
 * （默认 abort；仅 `headless:"default"` 且显式 `default` 时用该值）。
 *
 * 取消 / 超时 / 缺原语 → 有显式 `default` 则用之，否则抛错（fail-closed），
 * 不再静默 `true`。`confirm` 返回的 `false` 仍是有效回答，不被 default 顶掉。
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
    const useFallbackOrAbort = (why: string): unknown => {
      if (options.default !== undefined) return options.default;
      throw new WorkflowError(
        `checkpoint "${promptText}" ${why} and no explicit default (fail-closed)`,
        WorkflowErrorCode.WORKFLOW_ABORTED,
        { recoverable: false },
      );
    };
    // input/select 没有「正文」位置（标题 + placeholder/选项），所以提问文本只能占用标题；
    // confirm 有正文位置，问题归正文，标题固定。两者都不丢信息。
    const titled = `${DIALOG_TITLE}: ${promptText}`;
    switch (options.kind ?? "confirm") {
      case "select": {
        // 无选项的 select 无意义：不弹空对话框，走 fallback/abort。
        const choices = options.choices;
        if (!choices || choices.length === 0 || !ui.select) {
          return useFallbackOrAbort("has no selectable choices / ui.select");
        }
        const chosen = await ui.select.call(ui, titled, choices, dialogOptions);
        return chosen === undefined ? useFallbackOrAbort("was cancelled or timed out") : chosen;
      }
      case "input": {
        if (!ui.input) return useFallbackOrAbort("lacks ui.input");
        const typed = await ui.input.call(ui, titled, undefined, dialogOptions);
        return typed === undefined ? useFallbackOrAbort("was cancelled or timed out") : typed;
      }
      default: {
        if (!ui.confirm) return useFallbackOrAbort("lacks ui.confirm");
        const answered = await ui.confirm.call(ui, DIALOG_TITLE, promptText, dialogOptions);
        // undefined = 取消/超时 → 与 input/select 同路径；boolean false 是有效拒绝。
        return answered === undefined ? useFallbackOrAbort("was cancelled or timed out") : answered;
      }
    }
  };
}
