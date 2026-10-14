# 隔离区：跑不过但值得救的旧套件

## ~~workflow-manager.test.ts.disabled~~ —— 已归队（116 例 → tests/workflow-manager.test.ts）

隔离解除。它当初被关进来的两个理由都不再成立：

1. **「未随上游把 agent 搬进 worker 线程的那次更新」** —— 真正坏掉的是三类具体形态，已逐条修：
   - 单次固定 sleep 当前置条件（5ms/150ms/50ms）：agent 进 worker 线程后不再可靠，
     统一换成 `waitUntil` 轮询到「A 已结算、B 仍在飞」这类**窗口本身**；
   - `resultPreview` 断言：字段已在「移除 resultPreview」那次有意移除，改断 `result`（生产者由
     「补回 onAgentEnd 漏写」那次补回）；其中「磁盘不背 journal 全量结果」那条原本因 `?? ""` 恒真，
     收紧成「已删字段不得回流」的结构性守卫；
   - 类型层：`agent` 注入缝的窄声明（「注入缝改用文档化 WorkflowAgentRunner」那次）曾逼出 104 处假件 cast。
2. **「148K 塞进 test:unit 会拖慢门」** —— 实测归队后全量门 184/184，未见回归。

留在记录里的教训：`.disabled` 后缀同时关掉了 tsc 检查，所以这文件攒了 25 处
从未被看的类型松弛（回调赋值被窄化成 never、`string | undefined` 直接传参等）。
**用扩展名隔离一个文件，等于把它从所有静态检查里摘出去**——下次宁可显式
`test.skip` 或独立 script，别用文件名。另：`git mv` 只搬索引条目、不带工作区
未暂存的修改，`git mv` 之后紧跟 `git restore` 会把补丁冲掉（本次踩过一次）。
