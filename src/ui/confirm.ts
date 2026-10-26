/**
 * 薄封装：一律走宿主 `ui.confirm`；无 UI → fail-closed（false）。
 * 禁止新增永久 ConfirmPort / ConvergenceConfirm 类型层。
 * checkpoint / plan / todos / script-rev / force-live / prune 传不同 title/body 即可。
 */

export type ConfirmUI = {
  confirm?: (title: string, body: string) => Promise<boolean | undefined> | boolean | undefined;
  select?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
};

const ACT_CONFIRM = "确认开启";
const ACT_CANCEL = "取消";

/**
 * 有 `ui.confirm` 用之；否则有 `select` 时降级二选一；皆无 → false（fail-closed）。
 */
export async function confirmWithUi(
  ui: ConfirmUI,
  title: string,
  body: string,
): Promise<boolean> {
  if (typeof ui.confirm === "function") {
    return Boolean(await ui.confirm(title, body));
  }
  if (typeof ui.select === "function") {
    const choice = await ui.select(`${title}\n${body}`, [ACT_CONFIRM, ACT_CANCEL]);
    return choice === ACT_CONFIRM;
  }
  return false;
}
