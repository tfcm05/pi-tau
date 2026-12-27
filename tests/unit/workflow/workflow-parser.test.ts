/**
 * 脚本契约的行为证据：`workflow.script.metadata`、`workflow.script.determinism`、
 * `workflow.script.return-value` 三条声明在 `src/workflow/contract/definition.ts`
 * 里指向的守卫文件。
 *
 * 这些指针原先指向 `tests/unit/workflow/workflow-parser.test.ts` —— fork 裁剪（a368cb3）随
 * `tests/` 一起删掉的文件，之后没有测试网，字段变成只写不读的死数据。这里按
 * fork 的模块布局（`src/workflow/script/parse.ts` 等）重写，只断言**实测过的行为**：
 * 每条断言都先在当前源码上跑通，而不是照抄上游措辞。
 *
 * 契约说的「determinism 由 parseWorkflowScript 与 VM prelude 共同执行」是两
 * 阶段：这里锁静态阶段（blocklist 正则）与 prelude 自身的实效（注入独立
 * realm 后真跑）；「prelude 确实被注入脚本 realm」由
 * workflow-runtime-context.test.ts 用真实 runWorkflow 锁。
 *
 * 运行：npm run test:unit
 */
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { DETERMINISM_BLOCKLIST, DETERMINISM_PRELUDE, parseWorkflowScript } from "../../../src/workflow/script/parse.js";

/** 最小合法脚本；`body` 追加在 meta 之后。 */
function script(body = "return 1;", meta = "{ name: 'probe', description: 'probe' }"): string {
  return `export const meta = ${meta}\n${body}`;
}

// ---------------------------------------------------------------- metadata

test("meta 必须是第一条语句，且只有 export const meta 这一种形状", () => {
  assert.deepEqual(parseWorkflowScript(script()).meta, { name: "probe", description: "probe" });

  // 前置语句（哪怕只是声明）就失去「第一条」身份。
  assert.throws(
    () => parseWorkflowScript(`const x = 1;\n${script()}`),
    (error: unknown) =>
      error instanceof WorkflowError &&
      error.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
      /must be the first statement/.test(error.message),
  );
  // 非 export / 非 const / 多个声明符 / 变量名不是 meta，四条各自单独报错。
  assert.throws(() => parseWorkflowScript(`const meta = {}`), WorkflowError);
  assert.throws(() => parseWorkflowScript(`export let meta = {}`), WorkflowError);
  assert.throws(() => parseWorkflowScript(`export const meta = {}, other = {}`), WorkflowError);
  assert.throws(
    () => parseWorkflowScript(`export const notMeta = {}`),
    (error: unknown) => error instanceof WorkflowError && /must declare `meta`/.test(error.message),
  );
});

test("meta 只接受字面量：表达式、展开、计算键、方法、插值全被拒", () => {
  const rejected: Array<[string, RegExp]> = [
    // 拼接是表达式，不是字面量 —— 作者以为能算，其实解析期就红。
    [`{ name: 'a' + 'b', description: 'd' }`, /non-literal node type/],
    [`{ ...base, name: 'a', description: 'd' }`, /spread not allowed/],
    [`{ [key]: 'a', description: 'd' }`, /computed keys not allowed/],
    [`{ name: 'a', description: 'd', extra() {} }`, /methods\/accessors not allowed/],
  ];
  for (const [meta, pattern] of rejected) {
    assert.throws(
      () => parseWorkflowScript(script("return 1;", meta)),
      (error: unknown) => error instanceof Error && pattern.test(error.message),
      `期望拒绝：${meta}`,
    );
  }

  // 无插值的模板字面量是字面量，接受；带插值则不是。
  assert.equal(
    parseWorkflowScript("export const meta = { name: `tpl`, description: `tpl` }").meta.name,
    "tpl",
  );
  assert.throws(
    () => parseWorkflowScript("export const meta = { name: `a${1}`, description: 'd' }"),
    /template interpolation not allowed/,
  );
  // 稀疏数组（空洞）同样不是字面量：`[a, , b]` 不能悄悄变成 undefined。
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [,] }")),
    /sparse arrays not allowed|must have a title string/,
  );
});

test("原型链键名被拒，防止 meta 字面量污染原型", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.throws(
      () => parseWorkflowScript(script("return 1;", `{ ${key}: {}, name: 'a', description: 'd' }`)),
      (error: unknown) => error instanceof Error && /reserved key name not allowed/.test(error.message),
      `${key} 必须被拒`,
    );
  }
});

test("name/description/phase title 不接受空串或控制字符，model 必须是字符串", () => {
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: '   ', description: 'd' }")),
    /meta.name must be a non-empty string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: '' }")),
    /meta.description must be a non-empty string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [''] }")),
    /meta\.phases\[0\] title must be a non-empty string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: ['   '] }")),
    /meta\.phases\[0\] title must be a non-empty string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [{ title: '' }] }")),
    /meta\.phases\[0\] title must be a non-empty string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [{ title: '   ' }] }")),
    /meta\.phases\[0\] title must be a non-empty string/,
  );
  // 控制字符会在渲染与日志里伪造结构，必须挡在解析期。
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a\\u0007', description: 'd' }")),
    /must not contain control or format characters/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [{ title: 'p\\u0007' }] }")),
    /meta\.phases\[0\] title must not contain control or format characters/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', model: 1 }")),
    /meta.model must be a string/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: 1 }")),
    /meta\.phases must be an array of string \| \{title: string\}; got 1/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [{}] }")),
    /meta\.phases\[0\] must be string \| \{title: string\}; got \{\}/,
  );
});

test("meta.phases 接受字符串 shorthand，并规范成 { title }", () => {
  const parsed = parseWorkflowScript(
    script("return 1;", "{ name: 'a', description: 'd', phases: ['Scan', { title: 'Analyze', detail: 'x' }, 'Verify'] }"),
  );
  assert.deepEqual(parsed.meta.phases, [
    { title: "Scan" },
    { title: "Analyze", detail: "x" },
    { title: "Verify" },
  ]);
});

test("meta.phases 非法元素报错写出期望形状与 got", () => {
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [42] }")),
    /meta\.phases\[0\] must be string \| \{title: string\}; got 42/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [[]] }")),
    /meta\.phases\[0\] must be string \| \{title: string\}; got \[\]/,
  );
  assert.throws(
    () => parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', phases: [{ title: 1 }] }")),
    /meta\.phases\[0\] must be string \| \{title: string\}; got \{"title":1\}/,
  );
});

test("meta 摘除后 body 保留其余代码，未知 meta 字段不报错", () => {
  const parsed = parseWorkflowScript(script("const a = 1;\nreturn a;"));
  // meta 那一整条 export 被切掉，剩下的原样留在 body（前置换行也保留）。
  assert.equal(parsed.body, "\nconst a = 1;\nreturn a;");
  // 字段集是白名单校验而非封闭结构：未来新增字段不会因旧校验器报错。
  assert.equal(parseWorkflowScript(script("return 1;", "{ name: 'a', description: 'd', whenToUse: 'x' }")).meta.name, "a");
});

// -------------------------------------------------------------- determinism

test("静态 blocklist 捕获三种非确定性 API，但放行带参 new Date", () => {
  const offending = [
    "const t = Date.now();",
    "const t = Date . now();",
    "const t = Math.random();",
    "const t = Math . random();",
    "const t = new Date();",
    "const t = new Date( );",
  ];
  for (const body of offending) {
    assert.ok(DETERMINISM_BLOCKLIST.test(body), `blocklist 应捕获：${body}`);
    assert.throws(
      () => parseWorkflowScript(script(body)),
      (error: unknown) =>
        error instanceof WorkflowError &&
        error.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
        error.retryable === false,
      `${body} 应在解析期被拒`,
    );
  }

  // 带参构造是确定的（由输入决定），必须放行——否则没法格式化已知时间戳。
  assert.equal(DETERMINISM_BLOCKLIST.test("new Date(args.iso)"), false);
  assert.doesNotThrow(() => parseWorkflowScript(script("const t = new Date('2020-01-01'); return t.getTime();")));
});

test("prelude 让 Math.random 与无参 Date 失效，同时保留 Date.UTC/parse 与带参构造", () => {
  // prelude 以字符串注入 vm realm，这里先核对它替换了什么。
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(Math, "random"/);
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(SafeDate, "now"/);
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(globalThis, "Date"/);
  assert.match(DETERMINISM_PRELUDE, /if \(a\.length === 0\) fail\("new Date\(\)"\)/);
  // 无参 Date() 调用（不带 new）同样要失效，否则拿得到当前时间。
  assert.match(DETERMINISM_PRELUDE, /if \(!new\.target\) fail\("Date\(\)"\)/);
  // 但确定性的静态方法必须原样透传，否则脚本连已知时间戳都算不了。
  assert.match(DETERMINISM_PRELUDE, /SafeDate\.UTC = RealDate\.UTC/);
  assert.match(DETERMINISM_PRELUDE, /SafeDate\.parse = RealDate\.parse/);
  assert.match(DETERMINISM_PRELUDE, /SafeDate\.prototype = Object\.create\(RealDate\.prototype\)/);
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(SafeDate\.prototype, "constructor"/);
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(globalThis, "Math"/);
  assert.match(DETERMINISM_PRELUDE, /Object\.defineProperty\(RealDate, "now"/);

  // 真跑一遍 prelude：这是「注入后确实失效」而不是「文本里有这行」的证据。
  // 必须用独立 vm realm —— prelude 改的是 realm 内 globalThis.Date。
  const context = vm.createContext({});
  const runPrelude = (expression: string): unknown =>
    new vm.Script(`${DETERMINISM_PRELUDE}\n(${expression})`).runInContext(context);
  assert.throws(() => runPrelude("Math.random()"), /unavailable in a workflow/);
  assert.throws(() => runPrelude("Date.now()"), /unavailable in a workflow/);
  assert.throws(() => runPrelude("new Date()"), /unavailable in a workflow/);
  assert.throws(() => runPrelude("Date()"), /unavailable in a workflow/);
  // 带参构造仍是真 Date，且 UTC 可用。
  assert.equal(runPrelude("new Date(0).getTime()"), 0);
  assert.equal(runPrelude("Date.UTC(2020, 0, 1)"), 1577836800000);
  assert.equal(runPrelude("Date.parse('2020-01-01T00:00:00Z')"), 1577836800000);
  // getTime 走的是原型的真实现，不是被替换掉的桩。
  assert.equal(runPrelude("new Date('2020-01-01T00:00:00Z').getTime()"), 1577836800000);
  // 宿主 realm 的 Date 未被波及：prelude 只改它自己那个 realm 的 globalThis。
  assert.equal(new Date(0).getTime(), 0);
});

test("prelude 别名与还原路径仍挡 Math.random / Date.now（resume 确定性，非安全沙箱）", () => {
  const context = vm.createContext({});
  const run = (body: string): unknown =>
    new vm.Script(`${DETERMINISM_PRELUDE}\n"use strict";\n${body}`).runInContext(context);

  // 别名：取出后再调用，仍是同一抛错函数。
  assert.throws(() => run("const f = Math.random; f();"), /unavailable in a workflow/);
  assert.throws(() => run("const { random } = Math; random();"), /unavailable in a workflow/);
  assert.throws(() => run("const n = Date.now; n();"), /unavailable in a workflow/);

  // 不可还原：delete / 再赋值在严格模式下抛错，桩仍在。
  assert.throws(() => run("delete Math.random;"), /Cannot delete property 'random'/);
  assert.throws(() => run("Math.random = () => 0.5;"), /Cannot assign to read only property 'random'/);
  assert.throws(() => run("delete Date.now;"), /Cannot delete property 'now'/);
  assert.throws(() => run("Date.now = () => 0;"), /Cannot assign to read only property 'now'/);
  assert.throws(() => run("globalThis.Date = function(){};"), /Cannot assign to read only property 'Date'/);

  // 还原失败后直接调用仍应抛业务错误，而不是静默恢复原生实现。
  assert.throws(() => run("try { Math.random = () => 0.5; } catch (_) {} Math.random();"), /unavailable in a workflow/);
  assert.throws(() => run("try { Date.now = () => 0; } catch (_) {} Date.now();"), /unavailable in a workflow/);

  // H-1：经实例 .constructor 不得漏出原生 Date.now / Date()。
  assert.throws(() => run("(new Date(0)).constructor.now();"), /unavailable in a workflow/);
  assert.throws(() => run("(new Date(0)).constructor();"), /unavailable in a workflow/);
  assert.throws(
    () => run("Object.getPrototypeOf(new Date(0)).constructor.now();"),
    /unavailable in a workflow/,
  );
  // 带参构造与 instanceof 仍正常。
  assert.equal(run("new Date(0).getTime()"), 0);
  assert.equal(run("new Date(0) instanceof Date"), true);

  // M-1：globalThis.Math 不可整对象替换 / 删除后重定义。
  assert.throws(() => run("Math = { random: () => 0.42 };"), /Cannot assign to read only property 'Math'/);
  assert.equal(run("Reflect.deleteProperty(globalThis, 'Math')"), false);
  assert.throws(
    () => run("try { Math = { random: () => 0.42 }; } catch (_) {} Math.random();"),
    /unavailable in a workflow/,
  );
});
