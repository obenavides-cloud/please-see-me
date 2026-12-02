import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getCosts, getRunpodSession, saveRunpodSession } from "../server/store.js";
import { stopRunpodSessionIfDue } from "../server/runpod-session.js";

test("auto-stop waits for RunPod's stopped-state readback and records the session cost", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-stop-"));
  const env = {
    DATA_DIR: process.env.DATA_DIR,
    RUNPOD_API_KEY: process.env.RUNPOD_API_KEY,
    RUNPOD_REST_API_URL: process.env.RUNPOD_REST_API_URL,
    RUNPOD_STOP_VERIFY_TIMEOUT_MS: process.env.RUNPOD_STOP_VERIFY_TIMEOUT_MS,
    RUNPOD_POLL_INTERVAL_MS: process.env.RUNPOD_POLL_INTERVAL_MS
  };
  let podStatus = "RUNNING";
  let stopCalled = false;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === "GET" && request.url === "/v2/pods/mock-pod") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
      return;
    }
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v2/pods/mock-pod/action");
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), { action: "stop" });
    stopCalled = true;
    podStatus = "EXITED";
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    process.env.DATA_DIR = path.join(temp, "data");
    process.env.RUNPOD_API_KEY = "mock-key";
    process.env.RUNPOD_REST_API_URL = `http://127.0.0.1:${server.address().port}/v2`;
    process.env.RUNPOD_STOP_VERIFY_TIMEOUT_MS = "100";
    process.env.RUNPOD_POLL_INTERVAL_MS = "10";
    saveRunpodSession({
      podId: "mock-pod",
      startedAt: new Date(Date.now() - 60000).toISOString(),
      stopAt: new Date(Date.now() - 1000).toISOString(),
      hourlyRateUsd: 0.71,
      budgetLimitUsd: 6
    });

    const result = await stopRunpodSessionIfDue();
    assert.equal(result.stopped, true);
    assert.equal(result.verified, true);
    assert.equal(stopCalled, true);
    assert.equal(getRunpodSession(), null);
    assert.equal(getCosts().length, 1);
    assert.ok(JSON.parse(await readFile(path.join(temp, "data", "costs.json"), "utf8"))[0].costUsd > 0);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temp, { recursive: true, force: true });
  }
});
