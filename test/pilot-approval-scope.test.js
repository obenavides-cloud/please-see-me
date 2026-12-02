import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createApp } from "../server/index.js";
import { beginProduction } from "../server/production-runner.js";
import { saveProduction } from "../server/store.js";

const envKeys = [
  "DATA_DIR",
  "RUNPOD_BILLING_APPROVED",
  "RUNPOD_APPROVAL_SCOPE",
  "RUNPOD_API_KEY",
  "RUNPOD_POD_ID"
];

async function withPilotOnlyApproval(run) {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "psm-pilot-scope-"));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    RUNPOD_BILLING_APPROVED: "true",
    RUNPOD_APPROVAL_SCOPE: "pilot",
    RUNPOD_API_KEY: "mock-key",
    RUNPOD_POD_ID: "mock-pod"
  });

  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("pilot-only approval rejects full-production starts before RunPod access", async () => {
  await withPilotOnlyApproval(async () => {
    saveProduction({
      id: "full-production",
      mode: "full",
      status: "prepared",
      scenes: [{ status: "pending" }]
    });

    await assert.rejects(beginProduction("full-production"), {
      message: "Billing approval is limited to the four-scene pilot"
    });
  });
});

test("pilot-only approval blocks the manual Pod-start endpoint", async () => {
  await withPilotOnlyApproval(async () => {
    const server = createApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/runpod/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true })
      });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        error: "Manual Pod starts are disabled; billing approval is limited to the four-scene pilot"
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
