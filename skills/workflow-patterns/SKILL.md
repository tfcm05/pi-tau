---
name: workflow-patterns
description: Parameter formats for the built-in deep-research and plan workflows, invoked by the workflow tool's name parameter or the /deep-research and /plan slash commands. A saved workflow with the same name wins. To write new scripts see workflow-authoring.
metadata:
  version: "2.1.0"
---

# workflow patterns

Set the `workflow` tool's `name` and pass `args` (omit `script`). The same names are slash commands: `/deep-research` and `/plan <task>`. Layers: `/plan` authors; `workflow` executes (approved dispatch / resume); saved is the named path (by name). With UI (or when hasUI is omitted), inline `script` on the tool is rejected at execute time — use `/plan` or save then `name`.

A saved workflow wins over a built-in with the same name. Lookup order is project, then user:

- user: `~/.pi/workflows/saved/`
- project: `~/.pi/workflows/projects/<slug>-<hash>/saved/` — `<slug>` is the cwd basename (lowercased, characters outside `[a-z0-9._-]` collapsed to `-`, max 48) and `<hash>` is the first 12 hex characters of sha256(absolute cwd)

When `PI_CODING_AGENT_DIR` is set, that `~/.pi/workflows` root moves to `$PI_CODING_AGENT_DIR/workflows`. Existing files stay put. In-repo `<cwd>/.pi/workflows` does not move.

In-script `await workflow(savedNameOrScript, childArgs)` does not use this table. A saved name loads that script; a script body (a newline, or the text `export const meta`) runs inline; any other name throws `no saved workflow named ...` and does not resolve `deep-research` or `plan`. Call those through `name` or the slash command.

## Parameters

| `name` | Use when | `args` |
| --- | --- | --- |
| `deep-research` | Research a question by cross-validating web sources | `{ question: string, angles?: number, minSupport?: number }` — `angles` default 4, `minSupport` default 2 |
| `plan` | Dispatch tasks the main session already planned | `{ tasks: [{ description, label?, constraints?, agentType? }], context?: string }` |

`/plan <task>`: interactive planner — **author** (restricted writes; `Design:` / `Tasks:` / `Agents:` / `Script:`) → **approve** `planId@rev` → **dispatch** (materialize `plan--<planId>` and start WorkflowManager); cascade until `[PLAN COMPLETE]` or `/plan exit`. Bare `/plan` prints the subcommand card. `Script:` picks a template (`plan` or `deep-research`) plus optional JSON args; approve does not run a free-form script body. Cascade, `plan-session`, and web-tool bounds: repository README.

`name: "plan"` is the same dispatch layer without the interactive loop.

## Examples

```json
{ "name": "deep-research", "args": { "question": "What are the trade-offs between X and Y?" } }
```

```json
{ "name": "plan", "args": { "tasks": [{ "description": "fix bug A", "label": "fix-a" }, { "description": "add tests", "label": "tests" }] } }
```

This is a `workflow` tool call, not a script — omit `script`. It starts in the background; `background`, `maxAgents`, `concurrency`, `agentRetries`, `agentTimeoutMs`, and `tokenBudget` apply as usual.

## Writing new workflows

If the request does not fit the shapes above, write a script with `script` — see workflow-authoring.
