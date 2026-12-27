import assert from "node:assert/strict";
import test from "node:test";
import { formatWorkflowsHelp, getWorkflowsArgumentCompletions, parseWorkflowsSlashArgs } from "../../../src/workflow/commands/slash/workflows-catalog.js";

test("only human-facing subcommands remain; model-side actions are not slash commands", () => {
  assert.equal(parseWorkflowsSlashArgs("").kind, "default");
  for (const gone of ["?", "more", "run x", "recover r", "save name", "delete r", "pause r", "resume r", "detach r", "rerun r", "residue r"]) {
    assert.equal(parseWorkflowsSlashArgs(gone).kind, "unknown", gone);
  }
  assert.deepEqual(getWorkflowsArgumentCompletions("")?.map((item) => item.value),
    ["help", "list", "status", "stop", "logs", "models", "progress"]);
  assert.deepEqual(getWorkflowsArgumentCompletions("st")?.map((item) => item.value), ["status", "stop"]);
  const help = formatWorkflowsHelp();
  assert.match(help, /\/workflows status <id>/);
  assert.doesNotMatch(help, /residue/);
  assert.match(help, /workflow_control/);
});

test("logs keeps its argument rules; residue moved to /worktree", () => {
  assert.deepEqual(parseWorkflowsSlashArgs("logs r"), { kind: "logs", id: "r", lines: 40 });
  assert.equal(parseWorkflowsSlashArgs("logs r 0").kind, "invalid");
  assert.equal(parseWorkflowsSlashArgs("residue r merge").kind, "unknown");
  assert.deepEqual(parseWorkflowsSlashArgs("stop r"), { kind: "stop", id: "r" });
  assert.deepEqual(getWorkflowsArgumentCompletions("status r", { runIds: () => ["r-1"] })?.map((item) => item.value), ["status r-1"]);
});
