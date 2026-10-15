/**
 * 工作流脚本解析与元信息校验（脚本解析与元信息校验）。
 */
import type { Node } from "acorn";
import { parse } from "acorn";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { hasControlCharacters } from "../infra/runtime/sanitize.js";
import type { WorkflowMeta, WorkflowMetaPhase } from "./types.js";

type AnyNode = Node & { [key: string]: any; start: number; end: number };

// 解析时给作者的提示（快速反馈）。真正强制的是 DETERMINISM_PRELUDE。
export const DETERMINISM_BLOCKLIST = /\bDate\s*\.\s*now\b|\bMath\s*\.\s*random\b|\bnew\s+Date\s*\(\s*\)/;

/**
 * 运行时确定性加固，在 vm realm 内、用户脚本之前运行。使破坏恢复的
 * 非确定性内建失效（否则重跑会产出与缓存 journal 不同的值）：
 *   - Math.random()        -> 抛出（defineProperty，不可 delete/再赋值）；globalThis.Math 不可还原
 *   - Date.now()           -> 抛出（同上）；经 .constructor 也拿不到原生 now
 *   - Date() / new Date()  -> 抛出（无参），new Date(arg) 仍可用；globalThis.Date 不可还原
 *
 * 用 vm realm 自己的 Math/Date/Reflect，避免从宿主注入对象。桩函数在
 * `script-worker.ts` 的 vm context 里创建（闭包捕获 bridge），所以桩的
 * `.constructor` 是 vm 的 Function，不是宿主的——因而堵住了旧的
 * `fn.constructor.constructor("return process")` 逃逸。
 *
 * 即便如此，vm + worker_threads 仍不是安全沙箱：目标是确定性和事故隔离；
 * 脚本经 `agent()` 仍能用到宿主工具。本 prelude 防的是受信任脚本里的
 * 意外非确定性，不是防恶意代码。
 */
export const DETERMINISM_PRELUDE = [
  '"use strict";',
  // Math.random / Date：不可还原桩（writable+configurable=false）。别名
  // `const f = Math.random; f()` 仍走同一抛错函数。defineProperty 包在
  // try 里以保持幂等（同 realm 重复注入不炸）。目标是 resume 确定性，
  // 不是安全沙箱——脚本仍可通过 agent() 用宿主工具。
  "{",
  '  const failRandom = () => { throw new Error("Math.random() is unavailable in a workflow (it breaks resume); pass randomness via args or vary by index"); };',
  "  try {",
  '    Object.defineProperty(Math, "random", { value: failRandom, writable: false, configurable: false });',
  "  } catch (_)",
  "  {",
  "    /* already sealed in this realm */",
  "  }",
  "  try {",
  '    Object.defineProperty(globalThis, "Math", { value: Math, writable: false, configurable: false });',
  "  } catch (_)",
  "  {",
  "    /* already sealed in this realm */",
  "  }",
  "}",
  "{",
  "  const RealDate = Date;",
  '  const fail = (w) => { throw new Error(w + " is unavailable in a workflow (it breaks resume); pass a timestamp via args"); };',
  "  const SafeDate = function (...a) {",
  '    if (!new.target) fail("Date()");',
  '    if (a.length === 0) fail("new Date()");',
  "    return Reflect.construct(RealDate, a, SafeDate);",
  "  };",
  "  SafeDate.UTC = RealDate.UTC;",
  "  SafeDate.parse = RealDate.parse;",
  // 独立原型链：共享 RealDate.prototype 会让 (new Date(0)).constructor
  // 仍指向原生 Date，经 .now() / constructor() 漏出当前时间。
  "  SafeDate.prototype = Object.create(RealDate.prototype);",
  '  Object.defineProperty(SafeDate.prototype, "constructor", { value: SafeDate, writable: true, configurable: true });',
  "  try {",
  '    Object.defineProperty(SafeDate, "now", { value: () => fail("Date.now()"), writable: false, configurable: false });',
  "  } catch (_)",
  "  {",
  "    /* already sealed */",
  "  }",
  "  try {",
  // 防御：即使拿到闭包外的 RealDate，now 也已钉死。
  '    Object.defineProperty(RealDate, "now", { value: () => fail("Date.now()"), writable: false, configurable: false });',
  "  } catch (_)",
  "  {",
  "    /* already sealed */",
  "  }",
  "  try {",
  '    Object.defineProperty(globalThis, "Date", { value: SafeDate, writable: false, configurable: false });',
  "  } catch (_)",
  "  {",
  "    /* already sealed in this realm */",
  "  }",
  "}",
].join("\n");


export function parseWorkflowScript(script: string): { meta: WorkflowMeta; body: string } {
  if (DETERMINISM_BLOCKLIST.test(script)) {
    throw new WorkflowError(
      "Workflow scripts must be deterministic: Date.now()/Math.random()/new Date() are unavailable",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  const ast = parse(script, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    ranges: false,
  }) as AnyNode;

  const first = ast.body?.[0] as AnyNode | undefined;
  if (first?.type !== "ExportNamedDeclaration") {
    throw new WorkflowError(
      "`export const meta = { name, description, phases }` must be the first statement in the script",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  const declaration = first.declaration as AnyNode | null;
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {
    throw new WorkflowError(
      "meta export must be `export const meta = ...`",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      {
        recoverable: false,
      },
    );
  }
  if (declaration.declarations.length !== 1) {
    throw new WorkflowError("meta export must declare only `meta`", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }

  const declarator = declaration.declarations[0] as AnyNode;
  if (declarator.id?.type !== "Identifier" || declarator.id.name !== "meta") {
    throw new WorkflowError("meta export must declare `meta`", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }
  if (!declarator.init)
    throw new WorkflowError("meta must have a literal value", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });

  const meta = evaluateLiteral(declarator.init, "meta");
  validateMeta(meta);

  return {
    meta,
    body: script.slice(0, first.start) + script.slice(first.end),
  };
}

function evaluateLiteral(node: AnyNode, path: string): unknown {
  switch (node.type) {
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const prop of node.properties as AnyNode[]) {
        if (prop.type === "SpreadElement") throw new Error(`spread not allowed in ${path}`);
        if (prop.type !== "Property") throw new Error(`only plain properties allowed in ${path}`);
        if (prop.computed) throw new Error(`computed keys not allowed in ${path}`);
        if (prop.kind !== "init" || prop.method) throw new Error(`methods/accessors not allowed in ${path}`);
        const key = propertyKey(prop.key as AnyNode, path);
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          throw new Error(`reserved key name not allowed in ${path}: ${key}`);
        }
        out[key] = evaluateLiteral(prop.value as AnyNode, `${path}.${key}`);
      }
      return out;
    }
    case "ArrayExpression":
      return (node.elements as Array<AnyNode | null>).map((element, index) => {
        if (!element) throw new Error(`sparse arrays not allowed in ${path}`);
        if (element.type === "SpreadElement") throw new Error(`spread not allowed in ${path}`);
        return evaluateLiteral(element, `${path}[${index}]`);
      });
    case "Literal":
      return node.value;
    case "TemplateLiteral":
      if (node.expressions.length > 0) throw new Error(`template interpolation not allowed in ${path}`);
      return node.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? quasi.value.raw).join("");
    case "UnaryExpression":
      if (node.operator === "-" && node.argument?.type === "Literal" && typeof node.argument.value === "number") {
        return -node.argument.value;
      }
      throw new Error(`only negative-number unary allowed in ${path}`);
    default:
      throw new Error(`non-literal node type in ${path}: ${node.type}`);
  }
}

function propertyKey(node: AnyNode, path: string): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number"))
    return String(node.value);
  throw new Error(`unsupported key type in ${path}: ${node.type}`);
}

function formatGot(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return String(value);
    return encoded.length > 120 ? `${encoded.slice(0, 117)}...` : encoded;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function validateMeta(meta: unknown): asserts meta is WorkflowMeta {
  if (!meta || typeof meta !== "object") throw new Error("meta must be an object");
  const value = meta as WorkflowMeta;
  if (typeof value.name !== "string" || !value.name.trim()) throw new Error("meta.name must be a non-empty string");
  if (hasControlCharacters(value.name)) throw new Error("meta.name must not contain control or format characters");
  if (typeof value.description !== "string" || !value.description.trim())
    throw new Error("meta.description must be a non-empty string");
  if (hasControlCharacters(value.description)) throw new Error("meta.description must not contain control or format characters");
  if (value.model !== undefined && typeof value.model !== "string") throw new Error("meta.model must be a string");
  if (value.phases !== undefined) {
    if (!Array.isArray(value.phases)) {
      throw new Error(`meta.phases must be an array of string | {title: string}; got ${formatGot(value.phases)}`);
    }
    const normalized: WorkflowMetaPhase[] = [];
    for (let i = 0; i < value.phases.length; i++) {
      const phase = value.phases[i] as unknown;
      if (typeof phase === "string") {
        if (!phase.trim()) {
          throw new Error(`meta.phases[${i}] title must be a non-empty string`);
        }
        if (hasControlCharacters(phase)) {
          throw new Error(`meta.phases[${i}] title must not contain control or format characters`);
        }
        normalized.push({ title: phase });
        continue;
      }
      if (!phase || typeof phase !== "object" || Array.isArray(phase) || typeof (phase as WorkflowMetaPhase).title !== "string") {
        throw new Error(
          `meta.phases[${i}] must be string | {title: string}; got ${formatGot(phase)}`,
        );
      }
      const objectPhase = phase as WorkflowMetaPhase;
      if (!objectPhase.title.trim()) {
        throw new Error(`meta.phases[${i}] title must be a non-empty string`);
      }
      if (hasControlCharacters(objectPhase.title)) {
        throw new Error(`meta.phases[${i}] title must not contain control or format characters`);
      }
      normalized.push(objectPhase);
    }
    value.phases = normalized;
  }
}
