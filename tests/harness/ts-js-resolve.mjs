/**
 * 零依赖 TS 运行桥：让 `node --test` 能直读 src/*.ts。
 *
 * Node 22.18+ 自带类型擦除，但不会把 `./x.js` 说明符改写为 `./x.ts`
 * （仓库按 nodenext 约定全用 .js 后缀）。补两件事：
 *  1. 目标 .js 不存在而 .ts 存在时，改抛给 Node 自己的解析器处理。
 *  2. 把上游未声明的 `@earendil-works/pi-server` 指到本地替身（见
 *     pi-server-stub.mjs）。其余一律不动。
 */
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const RELATIVE_JS = /^\.{1,2}\/.*\.js$/;
const PI_SERVER_STUB = new URL("./pi-server-stub.mjs", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-server" || specifier.startsWith("@earendil-works/pi-server/")) {
      return nextResolve(PI_SERVER_STUB.href, context);
    }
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
