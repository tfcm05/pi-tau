/**
 * 零依赖 TS 运行桥：让 `node --test` 能直读 src/*.ts。
 *
 * Node 22.18+ 自带类型擦除，但不会把 `./x.js` 说明符改写为 `./x.ts`。
 * 仅补本仓的相对 .js → .ts 解析，不替换官方 Pi 包。
 *
 * 另：把 HOME/USERPROFILE 重定向到一次性 fake home（进程退出即删）。
 * WorkflowManager / storage / logger 的持久化都落在 `<homedir()>/.pi/workflows`，
 * 而写盘常发生在用例体之外（logger 惰性 mkdir、execute 的 sidecar）——
 * 只包 newManager 挡不住。harness 层统一隔离，测试内无需各自包裹；
 * 个别用例需要更细粒度时仍可用 helpers/fake-home.ts 叠加。
 */
import { registerHooks } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const fakeHome = mkdtempSync(join(tmpdir(), "pdw-test-home-"));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.on("exit", () => {
  try {
    rmSync(fakeHome, { recursive: true, force: true });
  } catch {
    // 退出路径不值得为清理失败报错
  }
});

const RELATIVE_JS = /^\.{1,2}\/.*\.js$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    // 绝对路径的 .js（如 new Worker(new URL("./x.js", import.meta.url)) 递来的
    // 已解析 URL）：钩子拿到的不再是 ./x 说明符，故单独走一条同样的改写。
    if ((specifier.startsWith("file:") || specifier.startsWith("/")) && specifier.endsWith(".js") && !specifier.includes("node_modules")) {
      const asJs = specifier.startsWith("file:") ? fileURLToPath(specifier) : specifier;
      if (!existsSync(asJs)) {
        const asTs = asJs.replace(/\.js$/, ".ts");
        if (existsSync(asTs)) return nextResolve(pathToFileURL(asTs).href, context);
      }
    }
    if (RELATIVE_JS.test(specifier) && typeof context.parentURL === "string" && context.parentURL.startsWith("file:")) {
      try {
        const asJs = fileURLToPath(new URL(specifier, context.parentURL));
        if (!existsSync(asJs)) {
          const asTs = fileURLToPath(new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL));
          if (existsSync(asTs)) return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
        }
      } catch {
        // 交回默认解析器报错，保持原有错误信息。
      }
    }
    return nextResolve(specifier, context);
  },
});
