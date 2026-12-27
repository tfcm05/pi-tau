import { defineConfig, type Options } from "tsup";

// 入口：扩展入口（薄）、薄壳（冷 ready）、扩展重图与沙箱 worker。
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
    "acorn",
  ],
} satisfies Options;

export default defineConfig([
  {
    ...base,
    entry: { "workflow-shell": "src/shell.ts" },
    clean: true,
  },
  {
    ...base,
    entry: { index: "src/extension-entry.ts" },
    clean: false,
  },
  {
    ...base,
    entry: { workflow: "src/pi-extension.ts" },
    clean: false,
  },
  {
    ...base,
    entry: ["src/workflow/script/script-worker.ts"],
    clean: false,
  },
  {
    ...base,
    entry: ["src/workflow/script/script-subprocess.ts"],
    clean: false,
  },
]);
