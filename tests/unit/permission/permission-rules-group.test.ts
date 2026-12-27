/** 权限规则与规则组：加载、校验、判定；组只打包规则，不再携带沙箱/worktree 声明。 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultGroupName,
  evaluateRules,
  loadRuleSet,
  saveRuleSet,
  userRulesDir,
  rulesOfGroup,
  validateGroup,
  validateRule,
} from "../../../src/permission/index.js";

function withProject(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ptau-rules-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeProjectRules(root: string, content: unknown): void {
  const dir = join(root, ".pi", "permission", "rules");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rules.json"), JSON.stringify(content), "utf8");
}

test("组把若干规则聚在一起，但不携带边界声明", () => {
  withProject((root) => {
    writeProjectRules(root, {
      rules: [
        { id: "read-ok", match: { name: "read" }, action: "allow", group: "edit" },
        { id: "bash-deny", match: { name: "bash" }, action: "deny", group: "edit" },
      ],
      groups: [{ name: "edit", rules: ["read-ok", "bash-deny"] }],
    });
    const set = loadRuleSet(root);
    assert.equal(set.groups.length, 1);
    assert.deepEqual(rulesOfGroup(set, "edit").map((r) => r.id), ["read-ok", "bash-deny"]);
    assert.equal("boundary" in set.groups[0]!, false);
  });
});

test("未知组规则 id 报错；组不允许携带 boundary 等未知键", () => {
  withProject(() => {
    assert.throws(
      () => validateGroup({ name: "g", rules: ["missing"] }, "where", []),
      /引用了不存在的规则/,
    );
    const bad = [
      { name: "g", rules: [], boundary: { net: "deny" } },
      { name: "g", rules: [], boundary: {} },
      { name: "g", rules: [], extra: true },
      { rules: [] },
    ];
    for (const group of bad) {
      assert.throws(() => validateGroup(group, "where", []), /where/, JSON.stringify(group));
    }
  });
});

test("规则动作是 allow / deny / ask；写别的报错", () => {
  assert.throws(
    () => validateRule({ id: "x", action: "maybe", match: { name: "bash" } }, "where"),
    /allow \/ deny \/ ask/,
  );
  assert.ok(validateRule({ id: "x", action: "allow", match: { name: "bash" } }, "where"));
  assert.ok(validateRule({ id: "z", action: "ask", match: { name: "workflow" } }, "where"));
  // 斜杠命令不是规则的对象：写 kind 这种不存在字段要报错，而不是静默忽略。
  assert.throws(
    () => validateRule({ id: "y", action: "deny", match: { kind: "command", name: "workflows" } }, "where"),
    /未知键 match\.kind/,
  );
});

test("判定：deny > allow > ask", () => {
  withProject((root) => {
    writeProjectRules(root, {
      rules: [
        { id: "r-allow", match: { name: "bash" }, action: "allow", group: "g" },
        { id: "r-deny", match: { name: "bash" }, action: "deny", group: "g" },
      ],
      groups: [{ name: "g", rules: ["r-allow", "r-deny"] }],
    });
    const set = loadRuleSet(root);
    const decision = evaluateRules(rulesOfGroup(set, "g"), { name: "bash" });
    assert.equal(decision.action, "deny");
  });
});

test("判定：没命中任何规则 → default（默认放行）", () => {
  const rules = [{ id: "r", action: "allow" as const, match: { name: "read" } }];
  assert.equal(evaluateRules(rules, { name: "write" }).action, "default");
  assert.equal(evaluateRules([], { name: "write" }).action, "default");
});

test("判定：显式 allow 能压过 ask（想放开 workflow 就写一条 allow）", () => {
  const ask = { id: "ask", action: "ask" as const, match: { name: "workflow" } };
  const allow = { id: "allow", action: "allow" as const, match: { name: "workflow" } };
  assert.equal(evaluateRules([ask], { name: "workflow" }).action, "ask");
  assert.equal(evaluateRules([allow, ask], { name: "workflow" }).action, "allow");
});

test("判定支持路径 glob 与命令正则", () => {
  const rules = [
    {
      id: "deny-secret",
      action: "deny" as const,
      match: { name: "read", path: "**/secret.txt" },
    },
    {
      id: "deny-rm",
      action: "deny" as const,
      match: { name: "bash", commandPattern: "^rm\\s" },
    },
  ];
  assert.equal(
    evaluateRules(rules, { name: "read", path: "/p/nested/secret.txt" }).action,
    "deny",
  );
  assert.equal(
    evaluateRules(rules, { name: "read", path: "/p/nested/ok.txt" }).action,
    "default",
  );
  assert.equal(
    evaluateRules(rules, { name: "bash", command: "rm -rf x" }).action,
    "deny",
  );
  assert.equal(
    evaluateRules(rules, { name: "bash", command: "ls -la" }).action,
    "default",
  );
});

test("项目级规则在前、用户级在后", () => {
  withProject((root) => {
    writeProjectRules(root, {
      rules: [{ id: "p", match: { name: "read" }, action: "allow" }],
      groups: [{ name: "g", rules: ["p"] }],
    });
    const set = loadRuleSet(root);
    assert.deepEqual(set.rules.map((r) => r.id), ["p"]);
  });
});

test("全局规则：permission/rules 生效", () => {
  const home = mkdtempSync(join(tmpdir(), "tau-rules-home-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  try {
    const project = mkdtempSync(join(tmpdir(), "tau-rules-proj-"));
    const newDir = join(home, "permission", "rules");
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, "rules.json"), JSON.stringify({
      rules: [{ id: "new", action: "ask", match: { name: "workflow" } }],
    }), "utf8");
    assert.equal(userRulesDir(), newDir, "全局规则目录应在 permission 下");
    let set = loadRuleSet(project);
    assert.ok(set.rules.some((r) => r.id === "new"), "新位置的规则应被读到");

    // 强度：deny > allow > ask。项目级写 allow 能压过全局的 ask……
    const pdir = join(project, ".pi", "permission", "rules");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "rules.json"), JSON.stringify({
      rules: [{ id: "new", action: "allow", match: { name: "workflow" } }],
    }), "utf8");
    set = loadRuleSet(project);
    let decision = evaluateRules(set.rules, { name: "workflow" });
    assert.equal(decision.action, "allow", "项目级 allow 压过全局 ask");
    // ……但压不过 deny：强度优先于来源顺序
    writeFileSync(join(pdir, "rules.json"), JSON.stringify({
      rules: [{ id: "no", action: "deny", match: { name: "bash" } }],
    }), "utf8");
    decision = evaluateRules(loadRuleSet(project).rules, { name: "bash" });
    assert.equal(decision.action, "deny", "deny 最强");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

test("main 组是主会话的：不当作子代理的缺省组", () => {
  const set = {
    rules: [],
    groups: [
      { name: "main", rules: [] },
      { name: "worker", rules: [] },
    ],
  };
  assert.equal(defaultGroupName(set), "worker", "缺省子代理组应跳过 main");
  assert.equal(defaultGroupName({ rules: [], groups: [{ name: "main", rules: [] }] }), undefined);
});

test("保存规则集到项目级后立即读到", () => {
  withProject((root) => {
    const path = saveRuleSet(root, {
      rules: [{ id: "saved", action: "allow", match: { name: "read" } }],
      groups: [{ name: "edit", rules: ["saved"] }],
    });
    assert.equal(path, join(root, ".pi", "permission", "rules", "rules.json"));
    const set = loadRuleSet(root);
    assert.deepEqual(set.rules.map((r) => r.id), ["saved"]);
    assert.deepEqual(set.groups, [{ name: "edit", rules: ["saved"] }]);
  });
});

test("跨级同名以项目为准；同文件重复规则 id / 组名报错", () => {
  const home = mkdtempSync(join(tmpdir(), "tau-rules-override-home-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  const project = mkdtempSync(join(tmpdir(), "tau-rules-override-proj-"));
  try {
    const userDir = join(home, "permission", "rules");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "rules.json"), JSON.stringify({
      rules: [
        { id: "same", action: "allow", match: { name: "workflow" } },
        { id: "user-extra", action: "deny", match: { name: "read" } },
      ],
      groups: [{ name: "g", rules: ["same", "user-extra"] }],
    }), "utf8");

    const projectDir = join(project, ".pi", "permission", "rules");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "rules.json"), JSON.stringify({
      rules: [{ id: "same", action: "ask", match: { name: "workflow" } }],
      groups: [{ name: "g", rules: ["same"] }],
    }), "utf8");

    const set = loadRuleSet(project);
    assert.deepEqual(set.rules.map((r) => r.id), ["same", "user-extra"], "项目同名规则覆盖用户规则");
    assert.deepEqual(set.groups, [{ name: "g", rules: ["same"] }], "项目同名组覆盖用户组");
    assert.equal(
      evaluateRules(rulesOfGroup(set, "g"), { name: "workflow" }).action,
      "ask",
      "项目级同名规则（即使是 ask）覆盖全局 allow",
    );

    writeFileSync(join(projectDir, "rules.json"), JSON.stringify({
      rules: [
        { id: "dup", action: "allow", match: { name: "read" } },
        { id: "dup", action: "deny", match: { name: "write" } },
      ],
    }), "utf8");
    assert.throws(() => loadRuleSet(project), /规则 id 重复/);
    assert.throws(
      () => saveRuleSet(project, { rules: [
        { id: "dup", action: "allow", match: { name: "read" } },
        { id: "dup", action: "deny", match: { name: "write" } },
      ] }),
      /规则 id 重复/,
    );

    writeFileSync(join(projectDir, "rules.json"), JSON.stringify({
      rules: [{ id: "ok", action: "allow", match: { name: "read" } }],
      groups: [
        { name: "same-group", rules: ["ok"] },
        { name: "same-group", rules: ["ok"] },
      ],
    }), "utf8");
    assert.throws(() => loadRuleSet(project), /规则组名重复/);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
