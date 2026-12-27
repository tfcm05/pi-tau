import { defineConfig } from "tsup";
export default defineConfig({
  entry: [
    "scripts/generate-workflow-capabilities.ts",
    "scripts/check-vocabulary.ts",
    "scripts/check-doc-inventory.ts",
  ],
  format: ["esm"],
  target: "es2022",
  dts: false,
  sourcemap: false,
  splitting: false,
  external: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"],
  noExternal: ["typebox", "acorn"],
  outDir: "node_modules/.cache/pi-dwf-scripts",
  clean: false,
});
