# `src/infra/net/` — 公网地址判定

| 文件 | 职责 |
|---|---|
| `public-url.ts` | `isPrivateIp`、`looksLikePublicHttpUrl`（同步字面量）、`assertPublicHttpUrl`（异步 DNS） |

研究 web 工具用带 DNS 的 `assertPublicHttpUrl`；规划 bash 白名单用同步的 `looksLikePublicHttpUrl`（钩子不能 await）。私网判定含环回、RFC1918、链路本地、CGNAT（100.64/10）、IPv6 ULA（fc00::/7）。
