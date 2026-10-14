import { defineConfig, type Options } from "tsup";

// 双配置：扩展与沙箱 worker 各自单入口构建。单入口 tsup 输出扁平文件名
// （dist/workflow.js + dist/script-worker.js），保持既有发布布局与 gate 校验。
const base = {
  format: ["esm"] as const,
  target: "es2022",
  dts: false,
  sourcemap: false,
  splitting: false,
  // pi 运行时通过 jiti 别名提供这些包（与 pai-acp 相同策略）
  external: [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-tui",
  ],
  // 其余依赖（acorn、typebox、node: 内置）全部内联进单文件
  noExternal: ["typebox", "acorn"],
} satisfies Options;

export default defineConfig([
  {
    ...base,
    // 对象入口：逻辑在 src/pi-extension.ts，产物名仍保持 dist/workflow.js
    entry: { workflow: "src/pi-extension.ts" },
    clean: true, // 只清一次；第二个配置不再 clean，避免互删产物
  },
  {
    ...base,
    entry: ["src/workflow/script-worker.ts"],
    clean: false,
  },
]);
