/**
 * 未打标签 agent 的模型路由单测：显式 model/tier、隐式 medium 档、以及
 * inheritMainModel 开启后的会话主模型继承。
 *
 * 重点不在单条规则，而在**两处判定必须一致**：`resolveAgentModelSpec`
 * 决定实际用哪个模型，`implicitModelRoute` 决定降级日志该报哪条路由。
 * 两者一旦漂移，日志就会指着一条没走过的路由（例如 inheritMainModel
 * 降级时仍报 "medium 档"），而运行结果本身看起来完全正常——这正是
 * 最容易静默烂掉的那类不一致。本套件用同一张输入矩阵同时驱动两者来锁住它。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  implicitModelRoute,
  resolveAgentModelSpec,
  type ImplicitModelRoute,
} from "../../../src/workflow/agents/agent/model.js";
import type { ModelTierConfig } from "../../../src/workflow/infra/models/tier.js";

const MAIN = "anthropic/claude-sonnet-4-5";
const CONFIG: ModelTierConfig = {
  tiers: { small: "anthropic/claude-haiku-4-5", medium: "openai/gpt-4o", big: "openai/o3" },
};

/** 固定返回给定配置的 loadConfig 替身，绕开磁盘。 */
function configLoader(config: ModelTierConfig | null): () => ModelTierConfig | null {
  return () => config;
}

test("显式 model 优先于一切，包括 inheritMainModel", () => {
  const spec = resolveAgentModelSpec({ model: "x/explicit" }, MAIN, configLoader(CONFIG), undefined, {
    inheritMainModel: true,
  });
  assert.equal(spec, "x/explicit");
});

test("显式 tier 优先于 inheritMainModel", () => {
  const spec = resolveAgentModelSpec({ tier: "big" }, MAIN, configLoader(CONFIG), undefined, {
    inheritMainModel: true,
  });
  assert.equal(spec, "openai/o3", "显式档位必须解析到档位配置，而不是继承主模型");
});

test("未打标签 + 开启继承 → 取会话主模型（即便存在档位配置）", () => {
  const spec = resolveAgentModelSpec({}, MAIN, configLoader(CONFIG), undefined, { inheritMainModel: true });
  assert.equal(spec, MAIN, "开启了继承就不该再落到隐式 medium 档");
});

test("未打标签 + 开启继承但无主模型 → 退回隐式 medium 档", () => {
  const spec = resolveAgentModelSpec({}, undefined, configLoader(CONFIG), undefined, { inheritMainModel: true });
  assert.equal(spec, "openai/gpt-4o", "没有可继承的会话模型时，继承这一档不适用");
});

test("未打标签 + 未开继承 → 隐式 medium 档（历史行为不变）", () => {
  const spec = resolveAgentModelSpec({}, MAIN, configLoader(CONFIG));
  assert.equal(spec, "openai/gpt-4o");
});

test("未打标签 + 未开继承 + 无档位配置 → undefined（交给会话默认）", () => {
  const spec = resolveAgentModelSpec({}, MAIN, configLoader(null));
  assert.equal(spec, undefined);
});

test("请求了档位但无配置 → 一次性通知调用方，并回落到主模型", () => {
  const notified: string[] = [];
  const spec = resolveAgentModelSpec(
    { tier: "big" },
    MAIN,
    configLoader(null),
    (tier) => notified.push(tier),
  );
  assert.equal(spec, MAIN);
  assert.deepEqual(notified, ["big"], "空操作必须可被察觉");
});

test("implicitModelRoute 与实际走的路由一致（降级日志不得指错路）", () => {
  const cases: { name: string; mainModel?: string; routing?: { inheritMainModel?: boolean } }[] = [
    { name: "继承开启 + 有主模型", mainModel: MAIN, routing: { inheritMainModel: true } },
    { name: "继承开启 + 无主模型", mainModel: undefined, routing: { inheritMainModel: true } },
    { name: "继承关闭", mainModel: MAIN, routing: { inheritMainModel: false } },
    { name: "未给 routing", mainModel: MAIN },
    { name: "继承开启、主模型为空串", mainModel: "", routing: { inheritMainModel: true } },
  ];
  for (const c of cases) {
    const route: ImplicitModelRoute = implicitModelRoute(c.mainModel, c.routing);
    const spec = resolveAgentModelSpec({}, c.mainModel, configLoader(CONFIG), undefined, c.routing);
    if (route === "inherit-main") {
      assert.equal(spec, c.mainModel, `${c.name}：报 inherit-main 就必须真的用了主模型`);
    } else {
      assert.equal(
        spec,
        "openai/gpt-4o",
        `${c.name}：报 medium-tier 就必须真的解析到档位模型（而不是悄悄继承）`,
      );
    }
  }
});

test("implicitModelRoute：继承开启但无主模型时不算走继承", () => {
  assert.equal(implicitModelRoute(undefined, { inheritMainModel: true }), "medium-tier");
  assert.equal(implicitModelRoute("", { inheritMainModel: true }), "medium-tier");
  assert.equal(implicitModelRoute(MAIN, { inheritMainModel: true }), "inherit-main");
  assert.equal(implicitModelRoute(MAIN, { inheritMainModel: false }), "medium-tier");
  assert.equal(implicitModelRoute(MAIN), "medium-tier");
});
