/**
 * 敏感路径与根的边界判定：沙箱与 hostGate 共用的一套路径校验。
 *
 * 只回答「这个路径能不能碰」，不含任何许可语义——谁能调到它由上层决定。
 */

import { isAbsolute, normalize, resolve, sep } from "node:path";
import { homedir } from "node:os";

/** 敏感路径：即使在 readRoot 内也拒（防密钥/元数据读穿）。 */
export function isSensitivePath(filePath: string, cwd: string): boolean {
  if (!filePath) return false;
  // git blob 风格：HEAD:.env / origin/main:path/.env —— 评估冒号右侧
  const colon = filePath.lastIndexOf(":");
  if (colon >= 0) {
    const left = filePath.slice(0, colon);
    const right = filePath.slice(colon + 1);
    // left 像 git ref（不含绝对路径前缀）；右侧再走敏感判定
    if (
      right &&
      left.length > 0 &&
      !left.startsWith("/") &&
      !left.startsWith("~") &&
      /^[A-Za-z0-9._\/-]+$/.test(left)
    ) {
      if (isSensitivePath(right, cwd)) return true;
    }
  }
  const expanded = filePath.startsWith("~/") ? `${homedir()}/${filePath.slice(2)}` : filePath;
  const abs = isAbsolute(expanded) ? normalize(expanded) : resolve(cwd, expanded);
  const home = homedir();
  const lower = abs.toLowerCase();
  const base = abs.split(sep).pop()?.toLowerCase() ?? "";
  // `.env` 与 `.env.local` 算敏感；`.env.example` 一类样板是给人读了照抄的，放行。
  const ENV_SAMPLES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);
  if (base === ".env" || (base.startsWith(".env.") && !ENV_SAMPLES.has(base))) return true;
  // 凭据类文件名（任意目录下）：npm/netrc/git-credentials 与 ssh 私钥（id_rsa*、id_ed25519* 等）。
  if (base === ".npmrc" || base === ".netrc" || base === ".git-credentials" || base === ".pgpass") return true;
  // ssh 私钥名：`id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519` 开头的文件名一律拒（含 id_ed25519_github、id_rsa2、
  // id_ecdsa_sk、id_rsa.old 等任意后缀），只放行以 `.pub` 结尾的公钥。不按扩展名放行源码文件：
  // `id_rsa_test.go` 这类名字会被误拒，取 fail-closed。
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(base) && !base.endsWith(".pub")) return true;
  if (abs.includes(`${sep}.aws${sep}credentials`)) return true;
  // git 配置与 hooks：写入即宿主侧执行（fsmonitor/sshCommand/hook），读也不放。
  if (/\/\.git\/config(?:\.[^/]*)?$/.test(abs.split(sep).join("/"))) return true;
  if (abs.includes(`${sep}.git${sep}hooks${sep}`) || abs.endsWith(`${sep}.git${sep}hooks`)) return true;
  if (abs.includes(`${sep}.ssh${sep}`) || abs.endsWith(`${sep}.ssh`)) return true;
  // 宿主 agent 目录里的 provider 凭据：读到它就等于拿到所有 API key。
  // provider 凭据：pi 的 agent 目录（默认 ~/.pi/agent，可被 PI_CODING_AGENT_DIR 改），
  // 以及把配置放在 ~/.config/pi 的安装形态。
  if (base === "auth.json" && /(?:^|\/)\.?pi\/(?:agent\/)?auth\.json$/.test(abs.replaceAll(sep, "/"))) {
    return true;
  }
  // /proc 的 environ 是进程环境变量快照，里面通常直接是 API key。
  if (/^\/proc\/(?:self|thread-self|\d+)\/(?:environ|cmdline)$/.test(abs.split(sep).join("/"))) return true;
  if (lower.includes(`${sep}.gnupg${sep}`) || lower.endsWith(`${sep}.gnupg`)) return true;
  if (home && (abs === `${home}/.ssh` || abs.startsWith(`${home}/.ssh/`))) return true;
  if (abs.includes(`${sep}rules${sep}`) && abs.endsWith(".json")) {
    // 规则绑定路径：禁止子代理读写自己的规则记录
    if (abs.includes(`${sep}runs${sep}`)) return true;
  }
  return false;
}
