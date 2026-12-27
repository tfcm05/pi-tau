/**
 * G3 contextMode + G4 per-call skills：过滤、解析优先级、journal 身份哈希。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  FilteredSkillsLoader,
  FocusedContextLoader,
  resolveAgentContextMode,
  resolveAgentSkills,
} from "../../../src/workflow/agents/agent/tools.js";
import {
  agentDefinitionKey,
  parseAgentDefinition,
  type AgentDefinition,
} from "../../../src/workflow/agents/registry.js";
import { hashAgentCall, normalizeAgentContextMode, normalizeAgentSkills } from "../../../src/workflow/dispatch/value.js";
import type { AgentOptions } from "../../../src/workflow/types.js";
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";

function fakeLoader(opts: {
  skills?: Array<{ name: string }>;
  agentsFiles?: Array<{ path: string; content: string }>;
  append?: string[];
}): ResourceLoader {
  const skills = opts.skills ?? [];
  const agentsFiles = opts.agentsFiles ?? [];
  const append = opts.append ?? [];
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: undefined as never }),
    getSkills: () => ({ skills: skills as never, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => append,
    getAppendSystemPromptSources: () => append.map((_, i) => `/virtual/APPEND_${i}.md`),
    extendResources: () => undefined,
    reload: async () => undefined,
  } as unknown as ResourceLoader;
}

test("FilteredSkillsLoader: 允许列表过滤；[] 为零技能", () => {
  const inner = fakeLoader({ skills: [{ name: "a" }, { name: "b" }, { name: "c" }] });
  assert.deepEqual(
    new FilteredSkillsLoader(inner, ["b", "c"]).getSkills().skills.map((s) => s.name),
    ["b", "c"],
  );
  assert.deepEqual(new FilteredSkillsLoader(inner, []).getSkills().skills, []);
});

test("FocusedContextLoader: 清空 AGENTS 与 APPEND，保留 skills", () => {
  const inner = fakeLoader({
    skills: [{ name: "keep" }],
    agentsFiles: [{ path: "/proj/AGENTS.md", content: "host rules" }],
    append: ["APPEND from host"],
  });
  const focused = new FocusedContextLoader(inner);
  assert.deepEqual(focused.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(focused.getAppendSystemPrompt(), []);
  assert.deepEqual(focused.getAppendSystemPromptSources(), []);
  assert.deepEqual(focused.getSkills().skills.map((s) => s.name), ["keep"]);
});

test("resolveAgentSkills: 调用点覆盖 agentType；[] 保留；省略回落定义", () => {
  assert.deepEqual(resolveAgentSkills(["scout"], ["a", "b"]), ["scout"]);
  assert.deepEqual(resolveAgentSkills([], ["a", "b"]), []);
  assert.deepEqual(resolveAgentSkills(undefined, ["a", "b"]), ["a", "b"]);
  assert.equal(resolveAgentSkills(undefined, undefined), undefined);
});

test("resolveAgentContextMode: 缺省 focused；调用点覆盖定义", () => {
  assert.equal(resolveAgentContextMode(undefined, undefined), "focused");
  assert.equal(resolveAgentContextMode(undefined, "legacy"), "legacy");
  assert.equal(resolveAgentContextMode("focused", "legacy"), "focused");
  assert.equal(resolveAgentContextMode("legacy", "focused"), "legacy");
});

test("normalizeAgentSkills / contextMode: 非法值抛 SCRIPT_VALIDATION_ERROR", () => {
  assert.deepEqual(normalizeAgentSkills([" a ", "b"]), ["a", "b"]);
  assert.deepEqual(normalizeAgentSkills([]), []);
  assert.equal(normalizeAgentSkills(undefined), undefined);
  assert.throws(() => normalizeAgentSkills("a" as unknown), /skills must be a string array/);
  assert.throws(() => normalizeAgentSkills([1] as unknown), /skills must be a string array/);
  assert.equal(normalizeAgentContextMode(undefined), undefined);
  assert.equal(normalizeAgentContextMode("focused"), "focused");
  assert.throws(() => normalizeAgentContextMode("isolated"), /contextMode must be/);
});

test("parseAgentDefinition: skills [] 与 contextMode 入定义", () => {
  const emptySkills = parseAgentDefinition(
    "---\nname: scout\nskills: []\ncontextMode: legacy\n---\nbody",
    "project",
    "scout.md",
  );
  assert.ok(emptySkills);
  assert.deepEqual(emptySkills!.skills, []);
  assert.equal(emptySkills!.contextMode, "legacy");

  const listed = parseAgentDefinition(
    "---\nname: worker\nskills: [a, b]\n---\nbody",
    "project",
    "worker.md",
  );
  assert.deepEqual(listed!.skills, ["a", "b"]);
  assert.equal(listed!.contextMode, undefined);
});

test("agentDefinitionKey: skills/contextMode 变更改变身份", () => {
  const base: AgentDefinition = {
    name: "x",
    prompt: "p",
    source: "project",
    skills: ["a"],
  };
  const k1 = agentDefinitionKey(base);
  const k2 = agentDefinitionKey({ ...base, skills: [] });
  const k3 = agentDefinitionKey({ ...base, contextMode: "legacy" });
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
});

test("hashAgentCall: 调用点 skills（含 []）进入身份；focused 默认不改旧哈希形状", () => {
  const base: AgentOptions = {};
  const h0 = hashAgentCall("p", undefined, undefined, base, null, undefined);
  const hFocused = hashAgentCall(
    "p",
    undefined,
    undefined,
    { ...base, contextMode: "focused" },
    null,
    undefined,
  );
  assert.equal(h0, hFocused, "explicit focused must match omitted (default)");

  const hLegacy = hashAgentCall(
    "p",
    undefined,
    undefined,
    { ...base, contextMode: "legacy" },
    null,
    undefined,
  );
  assert.notEqual(h0, hLegacy);

  const hSkills = hashAgentCall("p", undefined, undefined, { skills: ["z", "a"] }, null, undefined);
  const hSkillsSorted = hashAgentCall("p", undefined, undefined, { skills: ["a", "z"] }, null, undefined);
  assert.equal(hSkills, hSkillsSorted, "skills sorted for stable hash");
  assert.notEqual(h0, hSkills);

  const hEmpty = hashAgentCall("p", undefined, undefined, { skills: [] }, null, undefined);
  assert.notEqual(h0, hEmpty, "[] must differ from omitted skills");
  assert.notEqual(hSkills, hEmpty);
});
