// 薄入口：宿主 SDK 由 Pi 的扩展 loader（jiti alias）解析，编译后的图用原生
// ESM import 语义载入（静态 require 会让 import-only 的 SDK 子路径落到宿主
// 前缀 alias，成为无效文件系统路径）。
//
// 只有薄壳在冷 ready 时被求值；宿主补丁 + 重图 workflow.js 在 session_start 后
// idle 再 hydrate（见 src/shell.ts）。
const host = await import("@earendil-works/pi-coding-agent");
// 走 URL 说明符，避免打包器把薄壳内联进本文件（那会让两份薄壳状态并存）。
const shell = await import(new URL("./workflow-shell.js", import.meta.url).href);
shell.setHostModule(host);
export const sessionFileCwd = shell.sessionFileCwd;
export default shell.default;
