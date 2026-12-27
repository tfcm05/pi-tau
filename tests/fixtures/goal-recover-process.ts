import { once } from "node:events";
import { WorkflowManager } from "../../src/workflow/manager/index.js";
import { deferredAgent, waitUntil } from "../helpers/manager-fixtures.js";

// The test hook isolates HOME per process. Both managers must deliberately share the parent's test store.
const [cwd, sessionId, runId, testHome] = process.argv.slice(2);
process.env.HOME = process.env.USERPROFILE = testHome;
const agent = deferredAgent();
const manager = new WorkflowManager({ cwd, sessionId, agent: agent.runner });
const outcome = await manager.recoverRun(runId, { fromStart: true }, async () => true);
if (outcome.kind === "accepted") {
  const finish = once(process, "message");
  process.send!(outcome);
  await finish;
  agent.resolve("second generation output");
  await waitUntil("committed rerun completion", () => manager.getPersistence().loadCommitted(runId)?.status === "completed");
} else {
  process.send!(outcome);
}
process.disconnect!();
