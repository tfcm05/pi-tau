/**
 * `workflow` 工具入参面的行为证据——契约里 `workflow.tool-input.*`
 * 能力都指向本文件。
 *
 * 为什么单独一层：这些入参是**模型看到的 wire format**。schema 上少一个属性、
 * `prepareArguments` 丢掉一个旋钮、或者 handler 不把旋钮转交给 manager，三种
 * 坏法都不会让任何别处的测试变红——只有这里直接对着工具对象断言。
 *
 * 两层分开测，因为坏点不同：
 *   1. schema 层（参数是否存在、类型、缺省语义）——模型看不看得到这个旋钮。
 *   2. 转发层（execute 收到的值是否原样落到 manager 的选项上）——旋钮有没有接线。
 *
 * 实测过一次后果：`workflow-tool.test.ts` 随上游 fork 裁剪被删掉后，契约里的
 * 27 条行为证据指针全部悬空，而整套测试依然全绿（见
 * `tests/system/workflow-capability-evidence.test.ts`）。
 *
 * 运行：npm run test:unit
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { newTestManager } from "../../helpers/manager.js";
import { BUILTIN_WORKFLOW_NAMES } from "../../../src/workflow/patterns/builtin.js";
import { createWorkflowTool, WORKFLOW_GATE_GUIDELINE } from "../../../src/workflow/commands/tools/workflow.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import type { WorkflowManagerOptions } from "../../../src/workflow/manager/types.js";
import type { WorkflowAgentRunner } from "../../../src/workflow/types.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";
import { createWorkflowStorage } from "../../../src/workflow/infra/persistence/saved.js";
import { bindSessionDelivery, dropSessionDelivery, installResultDelivery } from "../../../src/workflow/ui/delivery/session.js";

const SCRIPT = `export const meta = { name: 'tool_probe', description: 'tool input probe' }
await agent('ping')
return 'pong'
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 取工具 schema 的 properties 表。TypeBox 的静态类型不带索引签名，这里回到运行时形状。 */
function schemaProperties(tool: ReturnType<typeof createWorkflowTool>): Record<string, unknown> {
  const parameters = tool.parameters as unknown as Record<string, unknown>;
  assert.ok(isRecord(parameters), "工具必须暴露 parameters schema");
  const properties = parameters.properties;
  assert.ok(isRecord(properties), "parameters 必须有 properties");
  return properties;
}

/** 取工具 wire schema 上某个属性的 JSON Schema 形状。 */
function parameterSchema(tool: ReturnType<typeof createWorkflowTool>, name: string): Record<string, unknown> {
  const property = schemaProperties(tool)[name];
  assert.ok(isRecord(property), `parameters.properties.${name} 必须存在`);
  return property;
}

function parameterNames(tool: ReturnType<typeof createWorkflowTool>): string[] {
  return Object.keys(schemaProperties(tool)).sort();
}

/** 每个用例一份临时目录 + 唯一 sessionId，避免持久化串味。 */
let caseCount = 0;
function newManager(agent: WorkflowAgentRunner) {
  return newTestManager({ agent, prefix: `pdw-tool-${++caseCount}-` });
}

/**
 * 调工具就像宿主调它：execute 的真实签名是
 * `(toolCallId, params, signal, onUpdate, ctx)`。测试里只关心前两个，
 * 但**不能**因此就少传——下面这个壳让每个用例的意图（参数 → 结果）
 * 仍然一眼可见，同时把 arity 钉在真实接口上。
 */
function invoke(
  tool: ReturnType<typeof createWorkflowTool>,
  toolCallId: string,
  params: Record<string, unknown>,
  /**
   * 少传第 4 参 → 默认 `{ hasUI: false }`（测例无头可内联）。
   * 显式传 `undefined` / `{}` / `{ hasUI: true }` / `{ hasUI: null }` 原样交给 execute（测内联校验）。
   */
  ctx?: unknown,
): Promise<{ content: { text: string }[]; details: unknown }> {
  const execute = tool.execute as unknown as (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: { text: string }[]; details: unknown }>;
  const resolved = arguments.length < 4 ? { hasUI: false } : ctx;
  return execute(toolCallId, params, undefined, undefined, resolved);
}

// ---------------------------------------------------------------------------
// 1. schema 层：模型看得见的形状
// ---------------------------------------------------------------------------

test("gate 引导语写清 goal 与 workflow 的分工", () => {
  const tool = createWorkflowTool();
  assert.equal(tool.name, "workflow");
  assert.deepEqual(tool.promptGuidelines, [WORKFLOW_GATE_GUIDELINE]);
  // workflow 是普通工具：不因 Goal 状态拒绝调用。
  assert.match(WORKFLOW_GATE_GUIDELINE, /workflow is an ordinary tool/);
  assert.ok(!WORKFLOW_GATE_GUIDELINE.includes("hasUI"), "引导语不应拿 hasUI 当判据");
});

/**
 * `saved/` 的边界写在两个渠道上，且重要性不同：
 *
 * 1. **schema**：`name` 参数的 description 随工具声明或 `tool_search` 加载一起到达，是主渠道
 * 2. **skill**：`workflow-patterns` 与 `workflow-authoring`，与工具暴露无关
 *
 * `promptGuidelines` 只能是补充：宿主只把 **declared** 工具的 guideline 拼进系统提示
 * （Pi 宿主内部 `resources/system-prompt.ts` → `buildRules(declaredTools, …)`），而本扩展以
 * `exposure: "deferred"` 注册；有 `tool_search` 时工具不在 declared 集里，guideline 不会出现。
 *
 * 断言钉**事实**（手放的文件为什么不算已保存工作流、该走哪条路），不钉整句措辞：措辞可以精简，
 * 事实丢了才是回归。
 */
test("saved/ 边界落在 schema 与 skill 上，不只靠 promptGuidelines", () => {
  const tool = createWorkflowTool();
  const nameDesc =
    (tool.parameters as { properties?: Record<string, { description?: string }> }).properties?.name?.description ?? "";
  const skills = ["workflow-patterns", "workflow-authoring"].map((skill) => ({
    skill,
    text: readFileSync(new URL(`../../../src/workflow/skills/${skill}/SKILL.md`, import.meta.url), "utf8"),
  }));

  // 手放文件的事实：三个渠道都该写，但字面形式各不相同。
  // 「不解析、不注册、不遮蔽」是 `saved.ts` 读回判定的直接后果（未发布记录不进 load/list），
  // 因此这三条一旦丢失，就意味着判定被绕过了。
  const FACTS = [
    ["不按名解析", /does not resolve by `name`/, /not a named workflow|does not resolve by `name`/],
    ["不会注册斜杠命令", /registers (?:as )?a slash command|no slash command/, /slash command/],
    ["不遮蔽同名内置", /does not shadow a built-in/, /does not shadow a built-in|never shadows/],
    ["只有保存动作创建", /only a save action creates a saved workflow/i, /save action/],
  ] as const;

  // schema 是主渠道（随声明与 tool_search 加载到达）：三项事实 + 该走哪条路。
  assert.match(nameDesc, /Only a save action creates a saved workflow/);
  for (const [label, inSchema] of FACTS) assert.match(nameDesc, inSchema, `schema 没写${label}`);
  // 写脚本仍是正当用法：该写在哪要能照着做。
  assert.match(nameDesc, /pass `script`/);
  // 名字可以指向稳定渠道，但不能把唯一说明指向 guideline（deferred 下可能整段丢掉）。
  assert.match(nameDesc, /workflow-patterns skill/);
  assert.doesNotMatch(nameDesc, /tool guidelines/, "schema 不得依赖可能不出现的 guideline");

  // guideline 里是同一套事实；它丢了不构成缺口，但不能反过来只靠它。
  assert.match(WORKFLOW_GATE_GUIDELINE, /saved\/ holds saved workflows/);
  for (const [label, inSchema] of FACTS) assert.match(WORKFLOW_GATE_GUIDELINE, inSchema, `guideline 没写${label}`);

  // skill 进系统提示与工具暴露无关；同样钉事实，且要写「要不要留成命令由用户定」。
  for (const { skill, text } of skills) {
    for (const [label, , inSkill] of FACTS) assert.match(text, inSkill, `${skill} 没写${label}`);
    assert.match(text, /user's (call|decision)/, `${skill} 没写「要不要留成命令由用户定」`);
  }
});

test("outputSchema 只给代码模式结构化结果，入参清单不变", () => {
  const tool = createWorkflowTool() as { outputSchema?: { properties?: Record<string, unknown> } };
  assert.deepEqual(Object.keys(tool.outputSchema?.properties ?? {}).sort(), ["operation", "result", "runId", "status"]);
});

test("入参清单与契约声明的 tool-input 面逐字相等", () => {
  const tool = createWorkflowTool();
  // 少一个 = 模型看不见那个旋钮；多一个 = 有未被契约登记的入参。
  assert.deepEqual(parameterNames(tool), [
    "agentRetries",
    "agentTimeoutMs",
    "args",
    "background",
    "concurrency",
    "costBudget",
    "forceLiveFromCallId",
    "maxAgents",
    "name",
    "reattachFromRunId",
    "replayPolicy",
    "script",
    "tokenBudget",
  ]);
});

test("script 与 name 都是可选，二者择一的约束由 handler 而非 schema 兜住", () => {
  const tool = createWorkflowTool();
  for (const name of ["script", "name"]) {
    const schema = parameterSchema(tool, name);
    assert.equal(schema.type, "string", `${name} 必须是字符串`);
  }
});

test("args 声明为显式 object，而不是无类型的 Any", () => {
  const schema = parameterSchema(createWorkflowTool(), "args");
  // Type.Any() 编译出的 schema 没有 "type"，某些 MCP 桥接会把它扁平化成
  // undefined，于是所有需要 args 字段的内置模式都从处理器侧开始就校验失败。
  assert.equal(schema.type, "object");
});

test("布尔与数值旋钮的类型与契约一致", () => {
  const tool = createWorkflowTool();
  assert.equal(parameterSchema(tool, "background").type, "boolean");
  for (const name of ["maxAgents", "concurrency", "agentRetries", "agentTimeoutMs", "tokenBudget", "costBudget"]) {
    assert.equal(parameterSchema(tool, name).type, "number", `${name} 必须是数值`);
  }
  assert.equal(parameterSchema(tool, "reattachFromRunId").type, "string");
});

test("name 的描述带上真实的内置模式名，使模型不必猜", () => {
  const schema = parameterSchema(createWorkflowTool(), "name");
  const description = String(schema.description ?? "");
  for (const builtin of BUILTIN_WORKFLOW_NAMES) {
    assert.ok(description.includes(builtin), `name 描述里应列出内置模式 ${builtin}`);
  }
});

test("background 的缺省语义写进描述（默认后台，false 才阻塞）", () => {
  const description = String(parameterSchema(createWorkflowTool(), "background").description ?? "");
  assert.match(description, /default true/i);
});

// ---------------------------------------------------------------------------
// 2. prepareArguments：模型给的原始入参如何被规范化
// ---------------------------------------------------------------------------

test("prepareArguments 对脚本只做 trim，不再剥 markdown 围栏", () => {
  const tool = createWorkflowTool();
  const prepared = tool.prepareArguments?.({ script: "  " + SCRIPT + "\n" });
  assert.ok(isRecord(prepared));
  assert.equal(prepared.script, SCRIPT.trim());
});

test("prepareArguments 拒绝既非对象也无论据的调用", () => {
  const tool = createWorkflowTool();
  assert.throws(() => tool.prepareArguments?.(undefined), /object argument/);
  assert.throws(() => tool.prepareArguments?.("a string"), /object argument/);
});

test("prepareArguments 拒绝缺少 script 与 name 的调用", () => {
  const tool = createWorkflowTool();
  assert.throws(() => tool.prepareArguments?.({ background: false }), /requires either `script` or `name`/);
  // name 为空串等同于没给，不能当成「按名字运行」。
  assert.throws(() => tool.prepareArguments?.({ name: "   " }), /requires either `script` or `name`/);
});

test("prepareArguments 在 name 旁接受可选 script，但拒绝非字符串的 script", () => {
  const tool = createWorkflowTool();
  const withName = tool.prepareArguments?.({ name: "deep-research" });
  assert.ok(isRecord(withName));
  assert.equal(withName.name, "deep-research");
  assert.equal(withName.script, undefined);
  // 畸形 script 必须报错，而不是被静默丢弃。
  assert.throws(
    () => tool.prepareArguments?.({ name: "deep-research", script: 42 }),
    /`script` must be a string/,
  );
});

test("prepareArguments 去掉 name 两端空白", () => {
  const prepared = createWorkflowTool().prepareArguments?.({ name: "  deep-research  " });
  assert.ok(isRecord(prepared));
  assert.equal(prepared.name, "deep-research");
});

// ---------------------------------------------------------------------------
// 3. 转发层：execute 收到的旋钮必须真的落到 manager 上
// ---------------------------------------------------------------------------

test("name 与 reattachFromRunId 同传时明确报错，而不是二选一静默生效", async () => {
  const tool = createWorkflowTool();
  await assert.rejects(
    () => invoke(tool, "call-1", { name: "deep-research", reattachFromRunId: "audit-abc123" }),
    /cannot be combined with `reattachFromRunId`/,
  );
});

test("name 与 script 同传时明确报错，而不是静默丢掉 script", async () => {
  const tool = createWorkflowTool();
  await assert.rejects(
    () =>
      invoke(tool, "call-1", {
        name: "deep-research",
        script: "export const meta = { name: 'x', description: 'x' }; return 1",
      }),
    /cannot be combined with `script`/,
  );
});

test("replayPolicy 不和 reattachFromRunId 一起传时明确报错", async () => {
  const tool = createWorkflowTool();
  await assert.rejects(
    () =>
      invoke(tool, "call-1", {
        script: "export const meta = { name: 'x', description: 'x' }; return 1",
        replayPolicy: "prefix",
      }),
    /only applies together with `reattachFromRunId`/,
  );
});

test("forceLiveFromCallId 不和 reattachFromRunId 一起传时明确报错", async () => {
  const tool = createWorkflowTool();
  await assert.rejects(
    () =>
      invoke(tool, "call-1", {
        script: "export const meta = { name: 'x', description: 'x' }; return 1",
        forceLiveFromCallId: "run:0",
      }),
    /only appli(?:es|y) together with `reattachFromRunId`/,
  );
});

test("未知 name 报错时列出可用内置名，便于模型自我纠正", async () => {
  const tool = createWorkflowTool();
  await assert.rejects(
    () => invoke(tool, "call-2", { name: "no_such_workflow" }),
    (error: Error) => {
      assert.match(error.message, /no saved or built-in workflow named "no_such_workflow"/);
      for (const builtin of BUILTIN_WORKFLOW_NAMES) {
        assert.ok(error.message.includes(builtin), `错误里应列出 ${builtin}`);
      }
      return true;
    },
  );
});

test("前台运行把调用方给的每个旋钮原样转交给 manager", async () => {
  const seen: Record<string, unknown>[] = [];
  const manager = new WorkflowManager({
    cwd: mkdtempSync(join(tmpdir(), "pdw-tool-knobs-")),
    sessionId: "tool-knobs",
    agent: {
      async run() {
        return "pong";
      },
    } as unknown as WorkflowManagerOptions["agent"],
    persistAgentSessions: false,
  });
  // 只替换 runSync，观察工具投影出的 options；真实执行仍走同一个 manager。
  const original = manager.runSync.bind(manager);
  manager.runSync = async (script, args, options) => {
    seen.push({ ...(options as Record<string, unknown>), args });
    return original(script, args, options);
  };

  const tool = createWorkflowTool({ manager, getCwd: () => process.cwd() });
  await invoke(tool, "call-3", {
    script: SCRIPT,
    args: { scope: "src" },
    background: false,
    maxAgents: 7,
    concurrency: 3,
    agentRetries: 2,
    agentTimeoutMs: 1234,
    tokenBudget: 50000,
  });

  assert.equal(seen.length, 1);
  const options = seen[0];
  assert.deepEqual(options.args, { scope: "src" });
  assert.equal(options.maxAgents, 7);
  assert.equal(options.concurrency, 3);
  assert.equal(options.agentRetries, 2);
  assert.equal(options.agentTimeoutMs, 1234);
  assert.equal(options.tokenBudget, 50000);
});

test("background 缺省为真：不传 background 时立刻返回 runId 而不阻塞", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const result = await invoke(tool, "call-4", { script: SCRIPT });
    const details = result.details as Record<string, unknown>;
    assert.equal(details.background, true);
    assert.equal(typeof details.runId, "string");
    // 后台路径不得把 result 内联返回（结果稍后回传到对话里）。
    assert.equal(details.result, undefined);
    const structured = (result as { structuredContent?: { status?: string; runId?: string; result?: unknown } })
      .structuredContent;
    assert.equal(structured?.status, "started");
    assert.equal(structured?.runId, details.runId);
    assert.equal(structured?.result, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background: false 时内联返回结果，且 details 带上结果与 meta", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const result = await invoke(tool, "call-5", { script: SCRIPT, background: false });
    const details = result.details as Record<string, unknown>;
    assert.equal(details.background, undefined);
    assert.equal(details.result, "pong");
    assert.equal((details.meta as Record<string, unknown>).name, "tool_probe");
    assert.equal(details.agentCount, 1);
    // 内联结果必须出现在 content 里，模型才看得到。
    const text = (result.content[0] as { text: string }).text;
    assert.match(text, /tool_probe/);
    assert.match(text, /pong/);
    const structured = (result as { structuredContent?: { status?: string; result?: unknown } }).structuredContent;
    assert.equal(structured?.status, "completed");
    assert.equal(structured?.result, "pong");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("前台等待到期后同一运行在后台完成，不取消、不重新派发", { timeout: 5_000 }, async () => {
  const hostAbort = new AbortController();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  let dispatches = 0;
  const { manager, dir, sessionId } = newManager({ run: async () => {
    dispatches++;
    await blocked;
    return "pong";
  } });
  const completed = new Promise<string>((resolve) => manager.once("complete", ({ runId }) => resolve(runId)));
  try {
    const pi = {} as Parameters<typeof installResultDelivery>[0];
    installResultDelivery(pi, manager);
    let receive!: (content: string) => void;
    const delivered = new Promise<string>((resolve) => { receive = resolve; });
    bindSessionDelivery(sessionId, pi, {
      manager,
      stableSend: async (message) => { receive(message.content); },
    });
    const tool = createWorkflowTool({ manager, cwd: dir, foregroundWaitMs: 10 });
    const result = await tool.execute("handoff", { script: SCRIPT, background: false }, hostAbort.signal, undefined, {} as never);
    const details = result.details as { runId: string; background: boolean; foregroundWaitExpired: boolean };
    const structured = (result as { structuredContent?: { status: string; runId: string } }).structuredContent;
    assert.deepEqual(structured, { status: "started", runId: details.runId });
    assert.equal(details.background, true);
    assert.equal(details.foregroundWaitExpired, true);
    assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /无需重跑/);
    const run = manager.getRun(details.runId);
    assert.equal(run?.status, "running");
    assert.equal(run?.executionSeq, 0);
    assert.equal(run?.background, true);
    hostAbort.abort();
    assert.equal(run?.controller.signal.aborted, false);
    finish();
    assert.equal(await completed, details.runId);
    assert.equal(manager.getRun(details.runId)?.status, "completed");
    assert.equal(dispatches, 1);
    assert.match(await delivered, /tool_probe/);
  } finally {
    finish();
    dropSessionDelivery(sessionId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("交接前收到宿主取消仍然中止运行，不转入后台", { timeout: 5_000 }, async () => {
  const hostAbort = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const { manager, dir } = newManager({ run: (_prompt, options) => new Promise<string>((resolve) => {
    options?.signal?.addEventListener("abort", () => resolve("cancelled"), { once: true });
    started();
  }) });
  let runId: string | undefined;
  manager.once("started", (event) => { runId = event.runId; });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const pending = tool.execute("cancel-foreground", { script: SCRIPT, background: false }, hostAbort.signal, undefined, {} as never);
    const rejection = assert.rejects(pending, /interrupted|abort/i);
    await ready;
    hostAbort.abort();
    await rejection;
    assert.ok(runId);
    const run = manager.getRun(runId);
    assert.equal(run?.status, "aborted");
    assert.equal(run?.background, false);
  } finally {
    hostAbort.abort();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内联完成后的 content 附带 resume 提示，指向同一次运行", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const result = await invoke(tool, "call-6", { script: SCRIPT, background: false });
    const runId = (result.details as Record<string, unknown>).runId as string;
    const text = (result.content[0] as { text: string }).text;
    assert.ok(text.includes(`reattachFromRunId="${runId}"`), "应给出可复制的恢复提示");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没有调用任何 agent 的脚本被拒，而不是安静地空转成功", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const noop = `export const meta = { name: 'noop_probe', description: 'no agents' }\nreturn 1\n`;
    await assert.rejects(
      () => invoke(tool, "call-7", { script: noop, background: false }),
      /must call agent\(\) at least once/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("按 name 解析出的工具集被原样转交给 manager（研究模式带 web 工具）", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const seen: Record<string, unknown>[] = [];
    // 只观察投影，不让真运行跑完——研究模式要真的去发网络请求。
    manager.runSync = async (_script, args, options) => {
      seen.push({ ...(options as Record<string, unknown>), args });
      throw new WorkflowError("stopped after inspection", WorkflowErrorCode.WORKFLOW_ABORTED);
    };

    await withFakeHomeAsync(dir, async () => {
      const tool = createWorkflowTool({ manager, cwd: dir });
      await assert.rejects(
        () =>
          invoke(tool, "call-8", {
            name: "deep-research",
            args: { question: "does the toolset reach the manager?" },
            background: false,
          }),
        /stopped after inspection|aborted/i,
      );
    });

    assert.equal(seen.length, 1, "按 name 调用也必须转发进 manager");
    const options = seen[0];
    // 这两条是 deep-research 存在的理由：研究型 agent 需要真实网页访问，
    // 运行时凭 "web-research" 标签重新解析该环境。丢掉任一条，模式就退化成编码 agent。
    assert.equal(options.toolset, "web-research");
    const toolNames = (options.tools as { name: string }[]).map((t) => t.name);
    assert.ok(toolNames.includes("web_search"), `缺 web_search：${toolNames.join(", ")}`);
    assert.ok(toolNames.includes("web_fetch"), `缺 web_fetch：${toolNames.join(", ")}`);
    // 编码工具仍要在场，研究模式也会读写仓库。
    assert.ok(toolNames.length > 2, "研究模式应同时带上编码工具");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("按 name 运行 plan 模式时不注入工具集覆盖，留给运行时缺省", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const seen: Record<string, unknown>[] = [];
    manager.runSync = async (_script, args, options) => {
      seen.push({ ...(options as Record<string, unknown>), args });
      throw new WorkflowError("stopped after inspection", WorkflowErrorCode.WORKFLOW_ABORTED);
    };
    await withFakeHomeAsync(dir, async () => {
      const tool = createWorkflowTool({ manager, cwd: dir });
      await assert.rejects(
        () => invoke(tool, "call-9", { name: "plan", args: { tasks: [] }, background: false }),
        /stopped after inspection|aborted/i,
      );
    });
    assert.equal(seen.length, 1);
    // plan 只做 dispatch，不该无缘无故替调用方换掉工具环境。
    assert.equal(seen[0].toolset, undefined);
    assert.equal(seen[0].tools, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内置模式缺必填入参时报出该模式名与参数名，而不是静默跑空", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    await withFakeHomeAsync(dir, async () => {
      const tool = createWorkflowTool({ manager, cwd: dir });
      // 现在 args 是显式 object schema，但 question 仍可能缺失/为空。
      await assert.rejects(
        () => invoke(tool, "call-10", { name: "deep-research", args: {}, background: false }),
        /deep-research.*requires args\.question/,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 合并进度渲染：尾随沿 100ms 合并 + 每个出口都 flush
// ---------------------------------------------------------------------------

/** invoke 的带 onUpdate 变体：进度合并测试必须观察渲染回调。 */
function invokeWithUpdates(
  tool: ReturnType<typeof createWorkflowTool>,
  toolCallId: string,
  params: Record<string, unknown>,
  onUpdate: (update: unknown) => void,
  ctx?: unknown,
): Promise<{ content: { text: string }[]; details: unknown }> {
  const execute = tool.execute as unknown as (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: { text: string }[]; details: unknown }>;
  const resolved = arguments.length < 5 ? { hasUI: false } : ctx;
  return execute(toolCallId, params, undefined, onUpdate, resolved);
}

test("失败脚本不得留下游移的进度渲染计时器", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const updates: unknown[] = [];
    // log() 会武装合并渲染计时器；脚本从不调用 agent() → 工具抛
    // agentCount===0——失败后不得再有游移的更新触发。
    const logOnlyScript = `export const meta = { name: 'log_only', description: 'log only' }
log('progress without agents')
return 'never reaches agents'`;
    await assert.rejects(() =>
      invokeWithUpdates(tool, "tl1", { script: logOnlyScript, background: false }, (u) => updates.push(u)),
    );
    const updatesAtThrow = updates.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(updates.length, updatesAtThrow, "工具已 reject 后不得再有游移渲染");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("非中止的错误路径会 flush 出最后一帧合并进度", async () => {
  const { manager, dir } = newManager({
    run: async () => {
      throw new WorkflowError("boom", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
    },
  });
  manager.on("error", () => {});
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const updates: string[] = [];
    // log() 之后 agent 在 100ms 合并窗口内以不可恢复错误失败：
    // flushProgress 必须把挂起的一帧渲染出来，而不是丢掉。
    const failScript = `export const meta = { name: 'fail_fast', description: 'fail fast' }
log('about to fail')
await agent('x')
return 'unreachable'`;
    await assert.rejects(() =>
      invokeWithUpdates(tool, "tl2", { script: failScript, background: false }, (u) =>
        updates.push((u as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(updates.length >= 1, "错误路径上挂起的合并帧必须被 flush（渲染）出来");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 内联校验：有 UI / hasUI 缺省拒仅 script；显式 hasUI===false 可内联
// ---------------------------------------------------------------------------

test("workflow_tool_inline_is_an_ordinary_call", async () => {
  // workflow 是普通工具：任何宿主上下文都能直接跑内联脚本。
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    for (const ctx of [{ hasUI: true }, { hasUI: false }, {}]) {
      const result = await invoke(tool, `m1-out-${JSON.stringify(ctx).length}`, { script: SCRIPT }, ctx);
      assert.equal((result.details as { background?: boolean }).background, true, JSON.stringify(ctx));
      assert.equal(typeof (result.details as { runId?: string }).runId, "string");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflow_tool_name_saved_starts", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const storage = createWorkflowStorage(dir);
    storage.save({ name: "m1_saved", description: "saved for m1", script: SCRIPT });
    let started = 0;
    const orig = manager.startInBackground.bind(manager);
    manager.startInBackground = ((...args: Parameters<typeof orig>) => {
      started++;
      return orig(...args);
    }) as typeof manager.startInBackground;
    const tool = createWorkflowTool({ manager, cwd: dir, storage });
    const result = await invoke(tool, "m1-saved", { name: "m1_saved" }, { hasUI: true });
    assert.equal(started, 1);
    assert.equal(typeof (result.details as { runId?: string }).runId, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflow_tool_name_fail_no_inline_fallback", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  let starts = 0;
  manager.startInBackground = (() => {
    starts++;
    return { runId: "x", promise: Promise.resolve(null as never) };
  }) as unknown as typeof manager.startInBackground;
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    await assert.rejects(
      () =>
        invoke(
          tool,
          "m1-fail-name",
          { name: "no_such_m1", script: SCRIPT },
          { hasUI: true },
        ),
      // name 与 script 同传现在直接被拒（比「name 失败后才证明没回落」更早、更明确），
      // 真正的契约是：任何路径都不得把内联 script 当作 name 的兜底启动。
      /cannot be combined with `script`/,
    );
    assert.equal(starts, 0, "name 与 script 同传时不得启动任何运行");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflow_tool_resume_unaffected", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  let starts = 0;
  let resumes = 0;
  manager.startInBackground = (() => {
    starts++;
    return { runId: "should-not-start", promise: Promise.resolve(null as never) };
  }) as unknown as typeof manager.startInBackground;
  manager.runSync = (async () => {
    starts++;
    throw new Error("should not runSync");
  }) as unknown as typeof manager.runSync;
  const now = new Date().toISOString();
  manager.getPersistence().save({
    runId: "prior-run", sessionId: manager.getSessionId(), workflowName: "prior run", status: "failed", script: SCRIPT,
    phases: [], agents: [], logs: [], startedAt: now, updatedAt: now,
  });
  manager.reattachRun = async (runId) => {
    resumes++;
    return { kind: "accepted", value: { runId, action: "reattach", state: "running", executionSeq: 1 } };
  };
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const result = await invoke(
      tool,
      "m1-resume",
      {
        reattachFromRunId: "prior-run",
      },
      { hasUI: true },
    );
    assert.equal(resumes, 1, "resume 枝必须走到");
    assert.equal(starts, 0, "resume 不得回落 start");
    assert.equal((result.details as any).operation.kind, "accepted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workflow_tool_name_builtin_starts_with_hasUI", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  let started = 0;
  manager.startInBackground = ((script: string) => {
    started++;
    assert.ok(script.includes("export const meta"), "builtin 应解析出脚本");
    return { runId: "builtin-run", promise: Promise.resolve(null as never) };
  }) as unknown as typeof manager.startInBackground;
  try {
    await withFakeHomeAsync(dir, async () => {
      const tool = createWorkflowTool({ manager, cwd: dir });
      const result = await invoke(
        tool,
        "m1-builtin",
        { name: "deep-research", args: { question: "m1 gate builtin?" } },
        { hasUI: true },
      );
      assert.equal(started, 1);
      assert.equal((result.details as { runId?: string }).runId, "builtin-run");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("workflow reattach reports a structured rejection without guessing or starting fresh", async () => {
  const { manager, dir } = newManager({ run: async () => "pong" });
  try {
    const tool = createWorkflowTool({ manager, cwd: dir });
    const result = await invoke(tool, "missing", { reattachFromRunId: "missing" });
    assert.deepEqual((result.details as any).operation, { kind: "rejected", reason: "NOT_FOUND" });
    assert.equal(manager.listRuns().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
