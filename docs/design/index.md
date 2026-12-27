# 系统设计

本目录定义 pi-tau 的**正式系统契约**，不是发布功能清单。实际用法见 [README](../../README.md) 和随扩展安装的 Skill。入口、公开说明和 Skill 不得把未提供的目标行为写成现有能力。

| 唯一权威 | 范围 |
|---|---|
| [总体规范](specification.md) | 系统定位、领域关系、架构、状态权威、保证、全局不变量 |
| [执行](execution.md) | 身份、代际、所有权、生命周期、结算与资源 |
| [失败](failure.md) | 错误事实、控制、重试与并发传播 |
| [检查点](checkpoint.md) | 调用事实、提交、Store、失效、重放及外部副作用 |
| [执行边界](execution-boundary.md) | 授权、隔离要求与实际实施、工作区归属、准入及恢复复核 |
| [接口](interfaces.md) | 脚本 API、Manager 与适配接口、操作和确认契约 |
| [术语表](../i18n/glossary.md) | 名词及控制动词的定义，不另维护操作矩阵 |

[文档写作规范](../documentation-rules.md)和 [I18N 规则](../i18n/rules.md)约束表达，不定义系统行为。
