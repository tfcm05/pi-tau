# Registry ownership

## Model routes

- `model`: exact model selector (highest priority)
- `agentType`: a named user/project definition that can bind tools, skills, contextMode, model, role instructions, and `user_id` (see below)
- `tier`: a configured route name (e.g. small/medium/big)
- Phase `model` and top-level `meta.model` are explicit choices, not fallback routes. With `inheritMainModel: true`, untagged calls prefer the main model over implicit medium.

## Selector precedence

```
explicit model > agentType-bound model > tier > phase model > metadata.model > implicit medium > session default
```

## Failure and degradation

- An explicit selector (`model`/`agentType`/`tier`/phase `model`) that resolves to an **unavailable** model throws `MODEL_NOT_FOUND` (the message names the source, e.g. the tier name and its resolution) instead of silently degrading
- Only the **implicit default medium** (no explicit selector requested) degrades to the session default when unavailable, logging a run-visible warning instead of throwing
- Explicit selectors must come from names and purposes supplied by context; do not invent `agentType` or tier names

## Relationship to tiers

The `agentType`-bound model overrides `tier`; an explicit `model` overrides both.

## The role of user_id

A `user_id` frontmatter string is injected into the `user_id` of every subagent's per-request body for that type (via the Model's samplingParams), where supported by the provider. Do not treat this as an isolation guarantee.
It must match `[a-zA-Z0-9\-_]+` and be at most 512 characters. An explicit `userId` option passed to `agent()` overrides the agentType-defined `user_id`.

## Subagent skill, tool, context, and extension isolation

- Subagent frontmatter filtering: `tools:` (allowlist) and `disallowedTools:` (denylist) double-filter subagent-visible tools via `applyToolRule` (keep by allowlist first, then strip the denylist); `skills:` allowlist decides the subagent-visible skill allowlist (`[]` = zero skills)
- Call-site `agent({ skills })` overrides agentType `skills` (including `[]` for zero skills); omitted keeps the agentType allowlist (or all loaded skills). Call-site skills (including []) participate in journal replay identity; omit to keep the prior hash
- `contextMode`: `focused` (default) does not load host `AGENTS.md` / `APPEND_SYSTEM.md` into the subagent; `legacy` keeps the previous loader behavior. Call-site overrides agentType; non-default values participate in journal replay identity
- `~/.pi/workflows/settings.json` `subagentSkillPaths`: injects subagent-only skill directories, visible only to subagents — the host session loader never scans them (source-level isolation)
- `~/.pi/workflows/settings.json` `subagentExtensionPaths`: injects subagent-only extension packages (`npm:` or paths), likewise visible only to subagents and never loaded by the host session
- Subagents load these skills and extensions through a shared resourceLoader; tools registered by host extensions (MCP bridges etc.) are not exposed to subagents
