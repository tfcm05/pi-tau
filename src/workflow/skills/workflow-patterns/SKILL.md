---
name: workflow-patterns
description: Parameter formats for built-in Workflow patterns, invoked with the workflow tool. Saved workflows of the same name win. To write scripts see workflow-authoring.
metadata:
  version: "2.2.0"
---

# workflow patterns

Use the `workflow` tool with `name` and `args` (omit `script`). Workflow is independently callable and unrelated to the `/goal` state: calling a built-in pattern inside a Goal is a normal call.

A saved workflow wins over a built-in with the same name. Lookup order is project, then user:

- user: `~/.pi/workflows/saved/`
- project: `~/.pi/workflows/projects/<slug>-<hash>/saved/` — `<slug>` is the cwd basename (lowercased, characters outside `[a-z0-9._-]` collapsed to `-`, max 48) and `<hash>` is the first 12 hex characters of sha256(absolute cwd)

When `PI_CODING_AGENT_DIR` is set, that `~/.pi/workflows` root moves to `$PI_CODING_AGENT_DIR/workflows`. Existing files stay put. In-repo `<cwd>/.pi/workflows` does not move.

In-script `await workflow(savedNameOrScript, childArgs)` does not use this table. A saved name loads that script; a script body (a newline, or the text `export const meta`) runs inline; any other name throws `no saved workflow named ...` and does not resolve `deep-research` or `plan`. Call those through `name` or the slash command.

`saved/` holds published reusable Workflow definitions. A file placed there manually is not a named workflow: it does not resolve by `name`, does not shadow a built-in, and gets no slash command. A save action publishes a definition: use `workflow_control` with `action: "save"`. Keeping a draft as a reusable definition is the user's decision.

## Parameters

| `name` | Use when | `args` |
| --- | --- | --- |
| `deep-research` | Research a question by cross-validating web sources | `{ question: string, angles?: number, minSupport?: number }` — `angles` default 4, `minSupport` default 2 |
| `plan` | Dispatch tasks the main session already planned | `{ tasks: [{ description, label?, constraints?, agentType? }], context?: string }`|

The `plan` workflow is only a reusable dispatch pattern; use `/goal <objective>` for the design, execution, and verification loop.

The tasks in `plan` must be independent: it dispatches them in parallel, not in array order. A thrown task failure fails the batch. For dependencies, write a script with an explicit handoff. `deep-research` needs the web tools and network access; `minSupport` guides the reviewer, not a machine-checked citation count.

## Examples

```json
{ "name": "deep-research", "args": { "question": "What are the trade-offs between X and Y?" } }
```

```json
{ "name": "plan", "args": { "tasks": [{ "description": "review module A", "label": "review-a" }, { "description": "review module B", "label": "review-b" }] } }
```

This is a `workflow` tool call, not a script — omit `script`. It starts in the background by default. Use `workflow_control` with `action: "status"` and the returned `runId` to check the outcome. With `background: false` a long run can still hand off to the background; do not submit it twice.

## Writing new workflows

If the request does not fit the shapes above, write a script with `script` — see workflow-authoring.
