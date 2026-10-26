import { defineConfig, type Options } from "tsup";

// 三入口：扩展主包、沙箱 worker、子代理 policy-gate。
const base = {
  format: ["esm"] as const,
  target: "es2022",
  dts: false,
  sourcemap: false,
  splitting: false,
  external: [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-tui",
    "typebox",
  ],
  noExternal: ["acorn"],
} satisfies Options;

export default defineConfig([
  {
    ...base,
    entry: { workflow: "src/pi-extension.ts" },
    clean: true,
  },
  {
    ...base,
    entry: ["src/workflow/script-worker.ts"],
    clean: false,
  },
  {
    ...base,
    entry: ["src/workflow/script-subprocess.ts"],
    clean: false,
  },
  {
    ...base,
    entry: { "policy-gate": "src/sealed-tool-policy/gate-extension.ts" },
    clean: false,
  },
]);
