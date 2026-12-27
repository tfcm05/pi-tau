import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import type { WorkflowManager } from "../../../src/workflow/manager/index.js";
import { flushSessionDiskPending } from "../../../src/workflow/ui/delivery/core.js";
import { sessionEndpoints, type SessionDeliveryEndpoint } from "../../../src/workflow/ui/delivery/registries.js";
import { withTempCwd } from "../../helpers/manager-fixtures.js";

for (const live of [true, false]) {
  test(`${live ? "live" : "disk"} pending marker without ID is committed once before send, cleared only after ACK`,
    withTempCwd(async (cwd) => {
      const runId = "legacy-delivery";
      const sessionId = `legacy-delivery-session-${live}`;
      let writes = 0;
      const disk = createRunPersistence(cwd, {
        writeFileSync(path, data, options) {
          if (String(path).endsWith(runId + ".json.events.jsonl")) writes++;
          return writeFileSync(path, data, options);
        },
      });
      const state: PersistedRunState = {
        runId, workflowName: "legacy delivery", script: "", status: "completed",
        pendingDelivery: { kind: "text", text: "test result" },
        sessionId: live ? undefined : sessionId,
        phases: [], agents: [], logs: [], startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      disk.save(state);
      const run = live ? { ...state } : undefined;
      const manager = {
        getPersistence: () => disk,
        getRun: () => run,
        listLiveRuns: () => run ? [run] : [],
      } as unknown as WorkflowManager;
      let sent = 0;
      let ack!: () => void;
      const pending = new Promise<void>((resolve) => { ack = resolve; });
      const endpoint: SessionDeliveryEndpoint = {
        sessionId, suppressed: false, generation: 1,
        send(message) {
          const stored = disk.loadPreview(runId);
          assert.equal(message.content, "test result");
          assert.ok(message.details?.deliveryId);
          assert.equal(stored?.pendingDelivery?.deliveryId, message.details.deliveryId);
          assert.equal(stored?.sessionId, sessionId);
          sent++;
          return pending;
        },
      };
      sessionEndpoints.set(sessionId, endpoint);
      try {
        writes = 0;
        flushSessionDiskPending(manager, sessionId, endpoint);
        assert.equal(sent, 1);
        assert.equal(writes, 1, "ID and session must be committed together before send");
        assert.ok(disk.loadPreview(runId)?.pendingDelivery);
        ack();
        await tick();
        assert.equal(sent, 1);
        assert.equal(disk.loadPreview(runId)?.pendingDelivery, undefined);
        assert.equal(writes, 2, "only ACK clearing commits another update");
      } finally {
        sessionEndpoints.delete(sessionId);
      }
    }),
  );
}
