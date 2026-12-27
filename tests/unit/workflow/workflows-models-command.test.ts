/**
 * Tests for commands/slash/models.ts
 *
 * 整个交互只开一次 `ctx.ui.custom()`，所以测试不能再靠「按次序返回值」，
 * 而是取出常驻组件 `ModelsScreen`，用真实按键序列驱动它。
 * 这样覆盖到的正是修复点：单次 custom、就地切视图、指针不重置、进档位可搜索、
 * 菜单层无搜索框且三个档位套在边框里。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";

async function loadCommand() {
  return import("../../../src/workflow/commands/slash/models.js");
}

// ModelsScreen 是常驻组件本身，测试直接驱动它。
const { ModelsScreen } = await import("../../../src/workflow/commands/slash/models.js");

interface ScreenLike extends Component {
  handleInput(data: string): void;
  getView(): string;
  getVisibleItems(): Array<{ value: string; label: string; description?: string }>;
  getSelectedValue(): string | undefined;
  getSearchQuery(): string;
  typeQuery(text: string): void;
}

const KEYS = {
  enter: "\r",
  esc: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
};

const themeMock = {
  fg: (_key: string, text: string) => text,
  bg: (_key: string, text: string) => text,
  bold: (text: string) => text,
};

function makeTui() {
  return { requestRender: mock.fn() };
}

/** 从 custom factory 取出组件，但不结束它。 */
function mountScreen(
  factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
) {
  const tui = makeTui();
  let finishCount = 0;
  const component = factory(tui, themeMock, {}, () => {
    finishCount += 1;
  }) as ScreenLike;
  return {
    screen: component,
    tui,
    getFinished: () => finishCount > 0,
  };
}

/** 把一个按键序列喂给组件；组件结束后立即停止（真实输入也不会再进去）。 */
function press(screen: ScreenLike, keys: string[], finished: () => boolean) {
  for (const key of keys) {
    if (finished()) return;
    screen.handleInput(key);
  }
}

function fakeModel(provider: string, id: string, output = 1) {
  return {
    provider,
    id,
    name: `${provider}/${id}`,
    cost: { input: 0, output, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
  };
}

const MODEL_POOL = [
  fakeModel("mockvendor", "cheap-model", 1),
  fakeModel("mockvendor", "pricey-model", 50),
  fakeModel("ollama-cloud", "kimi-k2", 3),
  fakeModel("openai-codex", "gpt-5.6-sol", 10),
];

function registryOf(models = MODEL_POOL) {
  return {
    getAvailable: () => models,
    getAll: () => models,
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
  };
}

/**
 * 直接构造 `ModelsScreen`（它就是被验证的组件）。
 *
 * 旧测试靠 mock `ctx.ui.custom()` 的返回次序来"模拟"UI；组件化之后
 * 交互全在一次 custom 里，所以这里直接拿到真实实例、喂真实按键序列。
 */
function mountEditScreen(
  tiers: Record<string, string>,
  tierName: string,
  models = MODEL_POOL,
) {
  const tui = makeTui();
  let finishCount = 0;
  let updated: Record<string, string> | null = null;

  const screen = new ModelsScreen({
    theme: themeMock as never,
    tui,
    modelRegistry: registryOf(models) as never,
    initialScope: "global",
    loadForScope: () => ({ tiers }),
    saveForScope: () => {},
    notify: () => {},
    editTier: {
      tierName,
      tiers,
      onResult: (result) => {
        updated = result;
      },
    },
  });
  screen.onFinish = () => {
    finishCount += 1;
  };

  return {
    screen: screen as unknown as ScreenLike,
    tui,
    getUpdated: () => updated,
    getFinished: () => finishCount > 0,
  };
}

/** 按键驱动单档位编辑，返回 onResult 报告的档位映射。 */
function driveEdit(
  tiers: Record<string, string>,
  tierName: string,
  keys: string[],
  models = MODEL_POOL,
) {
  const mounted = mountEditScreen(tiers, tierName, models);
  press(mounted.screen, keys, mounted.getFinished);
  return mounted;
}

describe("workflows-models-command", () => {
  describe("ModelsScreen single-tier edit mode", () => {
    it("is exported for reuse", async () => {
      const mod = await import("../../../src/workflow/commands/slash/models.js");
      assert.equal(typeof mod.ModelsScreen, "function");
    });

    it("reports nothing when the user presses Escape without changing anything", () => {
      const mounted = driveEdit({ small: "mockvendor/cheap-model" }, "small", [KEYS.esc]);
      assert.equal(mounted.getUpdated(), null);
      assert.equal(mounted.getFinished(), true, "escape should finish the screen");
    });

    it("reports nothing when the same model and default thinking are chosen", () => {
      // 预选命中当前模型，enter 确认 → 思考级别选「默认」。
      const mounted = driveEdit({ small: "mockvendor/cheap-model" }, "small", [KEYS.enter, KEYS.enter]);
      assert.equal(mounted.getUpdated(), null, "same model plus no thinking suffix should be unchanged");
    });

    it("selects a different model and reports updated tiers", () => {
      // 打 "pricey" 过滤 → enter 选模型 → enter 选「默认思考级别」（列表首项）。
      const mounted = driveEdit({ small: "mockvendor/cheap-model" }, "small", [
        "p",
        "r",
        "i",
        "c",
        "e",
        "y",
        KEYS.enter,
        KEYS.enter,
      ]);
      const updated = mounted.getUpdated();
      assert.ok(updated, "should report updated tiers");
      assert.equal(updated.small, "mockvendor/pricey-model");
    });

    it("offers thinking levels, including xhigh and max", () => {
      const { screen } = mountEditScreen({ big: "openai-codex/gpt-5.6-sol" }, "big");
      assert.equal(screen.getView(), "model");
      screen.handleInput(KEYS.enter); // 选模型 → 进入思考级别
      assert.equal(screen.getView(), "thinking");
      const labels = screen.getVisibleItems().map((item) => item.label);
      assert.ok(labels.includes("xhigh"), `thinking list should include xhigh; got ${labels.join(",")}`);
      assert.ok(labels.includes("max"), `thinking list should include max; got ${labels.join(",")}`);
    });

    it("applies a chosen thinking level to the tier", () => {
      // 选模型 → 思考级别列表里直接打 "xhigh" 过滤 → enter。
      const mounted = driveEdit({ big: "openai-codex/gpt-5.6-sol" }, "big", [
        KEYS.enter,
        "x",
        "h",
        "i",
        "g",
        "h",
        KEYS.enter,
      ]);
      const updated = mounted.getUpdated();
      assert.ok(updated, "should report updated tiers");
      assert.equal(
        updated.big,
        "openai-codex/gpt-5.6-sol:xhigh",
        `typing "xhigh" should pick that level; got ${updated.big}`,
      );
    });

    it("preselects the base model when the tier already has a thinking suffix", () => {
      const { screen } = mountEditScreen({ big: "openai-codex/gpt-5.6-sol:xhigh" }, "big");
      // 预选的是去掉后缀的基础模型。
      assert.equal(screen.getSelectedValue(), "model:openai-codex/gpt-5.6-sol");
      screen.handleInput(KEYS.enter);
      // 思考级别预选到已存的 xhigh。
      assert.equal(screen.getSelectedValue(), "thinking:xhigh");
    });

    it("preselects the first model when the tier has no current model", () => {
      const mounted = driveEdit({}, "small", [KEYS.enter, KEYS.enter]);
      const updated = mounted.getUpdated();
      assert.ok(updated, "should report updated tiers");
      assert.equal(updated.small, "mockvendor/cheap-model");
    });
  });

  describe("model list search", () => {
    it("filters models as the user types", async () => {
      const { screen } = mountEditScreen({ big: "mockvendor/cheap-model" }, "big");
      assert.equal(screen.getVisibleItems().length, MODEL_POOL.length);

      screen.typeQuery("sol");
      const filtered = screen.getVisibleItems().map((item) => item.value);
      assert.deepEqual(filtered, ["model:openai-codex/gpt-5.6-sol"], `typing should narrow the list; got ${filtered}`);
      assert.equal(screen.getSearchQuery(), "sol");

      // esc 先清空搜索词，不退出界面
      screen.handleInput(KEYS.esc);
      assert.equal(screen.getSearchQuery(), "");
      assert.equal(screen.getVisibleItems().length, MODEL_POOL.length);
    });

    it("fuzzy-matches tokens across provider and model id", async () => {
      const { screen } = mountEditScreen({ big: "mockvendor/cheap-model" }, "big");
      screen.typeQuery("ollama kimi");
      const filtered = screen.getVisibleItems().map((item) => item.value);
      assert.deepEqual(filtered, ["model:ollama-cloud/kimi-k2"], `got ${filtered}`);
    });
  });

  describe("main command: no overlay churn, no pointer reset", () => {
    // 生产入口只有 `/workflows models` → openWorkflowModels(ctx)；这里直接调它，
    // 保留 (args, ctx) 的调用形状，免得改一堆调用点。
    async function loadHandler(models = MODEL_POOL) {
      const { openWorkflowModels } = await loadCommand();
      return { handler: (_args: unknown, ctx: unknown) => openWorkflowModels(ctx as never), models };
    }

    it("opens a single custom component for the whole interaction (no flicker)", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-single-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      assert.equal(ctx.ui.custom.mock.callCount(), 1, "the UI must be mounted once, not once per step");
      assert.equal(ctx.ui.confirm.mock.callCount(), 0, "confirmations must be inline, not new overlays");
      assert.ok(screen, "screen should have been mounted");
      assert.equal(screen.getView(), "menu");
    });

    it("keeps the pointer on the same item after switching scope", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-scope-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);

      // 菜单：[small, medium, big, switch-scope, reset, exit]
      const before = mounted.getSelectedValue();
      assert.equal(before, "tier:small", "menu should start on the first tier");
      press(mounted, [KEYS.down, KEYS.down, KEYS.down], () => false);
      assert.equal(mounted.getSelectedValue(), "switch-scope");
      mounted.handleInput(KEYS.enter);

      // 就地切范围：仍是同一个界面、同一个视图，指针还在这一项。
      assert.equal(mounted.getView(), "menu");
      assert.equal(mounted.getSelectedValue(), "switch-scope", "pointer must not jump back to the top");
      assert.equal(ctx.ui.custom.mock.callCount(), 1, "switching scope must not remount the UI");
      assert.equal(ctx.ui.confirm.mock.callCount(), 0, "no separate confirm overlay when there is nothing to lose");
    });

    it("keeps the pointer on the edited tier after finishing an edit", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-edit-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);

      mounted.handleInput(KEYS.enter); // 打开第一个档位
      assert.equal(mounted.getView(), "model");
      mounted.handleInput(KEYS.enter); // 选模型
      assert.equal(mounted.getView(), "thinking");
      mounted.handleInput(KEYS.enter); // 选思考级别
      assert.equal(mounted.getView(), "menu");
      assert.equal(mounted.getSelectedValue(), "tier:small", "pointer should stay on the edited tier");
      assert.equal(ctx.ui.custom.mock.callCount(), 1, "an edit must not remount the UI");
    });

    it("asks inline (no extra overlay) before discarding unsaved changes", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-dirty-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);

      mounted.handleInput(KEYS.enter); // 档位
      mounted.handleInput(KEYS.enter); // 模型
      mounted.handleInput(KEYS.enter); // 思考级别 → 变脏
      press(mounted, [KEYS.down, KEYS.down, KEYS.down], () => false);
      assert.equal(mounted.getSelectedValue(), "switch-scope");
      mounted.handleInput(KEYS.enter);

      assert.equal(mounted.getView(), "confirm", "dirty switch should confirm inline");
      assert.equal(ctx.ui.confirm.mock.callCount(), 0, "confirmation must not open a second overlay");

      mounted.handleInput(KEYS.esc);
      assert.equal(mounted.getView(), "menu");
      assert.equal(mounted.getSelectedValue(), "switch-scope", "cancelling returns to the same row");
    });

    it("has no search box on the menu view (typing does nothing there)", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-menu-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);
      assert.equal(mounted.getView(), "menu");
      const before = mounted.getVisibleItems().map((item) => item.value);
      mounted.typeQuery("rst");
      assert.equal(mounted.getSearchQuery(), "", "menu must not accept filter input");
      assert.deepEqual(
        mounted.getVisibleItems().map((item) => item.value),
        before,
        "menu items must not be filtered by typing",
      );
    });

    it("boxes the three tiers so they read as one group above the actions", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-box-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);
      const lines = mounted.render(60).map((line) => stripTerminalSequences(line));
      const openIndex = lines.findIndex((line) => line.startsWith("╭"));
      const closeIndex = lines.findIndex((line) => line.startsWith("╰"));
      assert.ok(openIndex >= 0, `menu should draw a box; got:\n${lines.join("\n")}`);
      assert.ok(closeIndex > openIndex);

      const boxed = lines.slice(openIndex, closeIndex + 1).join("\n");
      for (const tier of ["small 档位", "medium 档位", "big 档位"]) {
        assert.ok(boxed.includes(tier), `tier ${tier} should be inside the box; box was:\n${boxed}`);
      }
      const actions = lines.slice(closeIndex + 1).join("\n");
      assert.ok(!actions.includes("档位"), `actions must sit outside the box; got:\n${actions}`);
      assert.ok(actions.includes("切换到"), "scope switch should be an action below the box");
    });

    it("draws the box frame to the full width at any width", async () => {
      const { handler, models } = await loadHandler();
      let screen: ScreenLike | undefined;

      const ctx = {
        model: undefined,
        modelRegistry: registryOf(models),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              screen = mounted.screen;
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-width-"));
      try {
        await withFakeHomeAsync(home, () => handler?.(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      const mounted = screen;
      assert.ok(mounted);
      for (const width of [40, 60, 100]) {
        for (const line of mounted.render(width)) {
          const visible = visibleWidth(line);
          assert.ok(visible <= width, `line exceeds ${width} columns (${visible}): ${JSON.stringify(line)}`);
        }
      }
    });
  });

  describe("default tier config on first use (pi >= 0.80.8 regression)", () => {
    it("builds defaults from ctx.modelRegistry, not the empty async disk fallback", async () => {
      const { openWorkflowModels } = await loadCommand();
      const handler = (_args: unknown, ctx: unknown) => openWorkflowModels(ctx as never);

      const cheap = fakeModel("mockvendor", "cheap-model");
      const menuDescriptions: string[] = [];
      const ctx = {
        model: undefined,
        modelRegistry: registryOf([cheap]),
        cwd: undefined,
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(
            async (
              factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component,
            ) => {
              const mounted = mountScreen(factory);
              for (const item of mounted.screen.getVisibleItems()) {
                if (item.description) menuDescriptions.push(item.description);
              }
              return undefined;
            },
          ),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-home-"));
      try {
        await withFakeHomeAsync(home, () => handler(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      assert.ok(menuDescriptions.length >= 1, "the tier menu should have been shown");
      assert.ok(
        menuDescriptions.join("\n").includes("mockvendor/cheap-model"),
        `default tiers must rank from the host registry's models; menu was:\n${menuDescriptions.join("\n")}`,
      );
    });

    it("does not waitForIdle before opening the UI (usable during model output)", async () => {
      const { openWorkflowModels } = await loadCommand();
      const handler = (_args: unknown, ctx: unknown) => openWorkflowModels(ctx as never);

      let waitForIdleCalled = false;
      const ctx = {
        waitForIdle: async () => {
          waitForIdleCalled = true;
        },
        model: undefined,
        modelRegistry: registryOf([fakeModel("mockvendor", "cheap-model")]),
        ui: {
          notify: mock.fn(),
          confirm: mock.fn(async () => false),
          custom: mock.fn(async () => null),
        },
      };

      const home = mkdtempSync(join(tmpdir(), "pi-dw-wmc-idle-"));
      try {
        await withFakeHomeAsync(home, () => handler(undefined, ctx));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }

      assert.equal(waitForIdleCalled, false, "/workflows-models must not block on waitForIdle");
    });
  });
});
