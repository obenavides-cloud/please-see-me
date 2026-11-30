import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { checkWatchdogSession, createWatchdogApp } from "../server/watchdog.js";

test("independent watchdog persists a schedule and stops its Pod directly after the deadline", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-watchdog-"));
  const keys = ["DATA_DIR", "WATCHDOG_DATA_FILE", "RUNPOD_API_KEY", "RUNPOD_POD_ID", "RUNPOD_WATCHDOG_TOKEN", "RUNPOD_REST_API_URL", "RUNPOD_STOP_VERIFY_TIMEOUT_MS", "RUNPOD_POLL_INTERVAL_MS"];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let podStatus = "RUNNING";
  let stopRequests = 0;
  const runpod = createServer(async (req, res) => {
    if (req.url === "/v2/pods/mock-pod" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
    } else if (req.url === "/v2/pods/mock-pod/action" && req.method === "POST") {
      stopRequests += 1;
      podStatus = "EXITED";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  let appServer;

  try {
    runpod.listen(0, "127.0.0.1");
    await once(runpod, "listening");
    process.env.DATA_DIR = temp;
    process.env.WATCHDOG_DATA_FILE = path.join(temp, "session.json");
    process.env.RUNPOD_API_KEY = "watchdog-key";
    process.env.RUNPOD_POD_ID = "mock-pod";
    process.env.RUNPOD_WATCHDOG_TOKEN = "private-token";
    process.env.RUNPOD_REST_API_URL = `http://127.0.0.1:${runpod.address().port}/v2`;
    process.env.RUNPOD_STOP_VERIFY_TIMEOUT_MS = "1000";
    process.env.RUNPOD_POLL_INTERVAL_MS = "10";

    appServer = createWatchdogApp().listen(0, "127.0.0.1");
    await once(appServer, "listening");
    const url = `http://127.0.0.1:${appServer.address().port}`;
    const headers = { Authorization: "Bearer private-token", "Content-Type": "application/json" };
    const health = await fetch(`${url}/health`, { headers }).then((response) => response.json());
    assert.equal(health.ready, true);

    const scheduled = await fetch(`${url}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sessionId: "production-1",
        podId: "mock-pod",
        stopAt: new Date(Date.now() + 60000).toISOString()
      })
    });
    assert.equal(scheduled.status, 201);
    assert.equal(JSON.parse(await readFile(process.env.WATCHDOG_DATA_FILE, "utf8")).sessionId, "production-1");

    const beforeDeadline = await checkWatchdogSession(Date.now());
    assert.equal(beforeDeadline.stopped, false);
    assert.equal(stopRequests, 0);

    const afterDeadline = await checkWatchdogSession(Date.now() + 120000);
    assert.equal(afterDeadline.verified, true);
    assert.equal(stopRequests, 1);
    assert.equal(podStatus, "EXITED");
    await assert.rejects(readFile(process.env.WATCHDOG_DATA_FILE, "utf8"), { code: "ENOENT" });
  } finally {
    if (appServer) {
      appServer.closeAllConnections();
      await new Promise((resolve) => appServer.close(resolve));
    }
    runpod.closeAllConnections();
    await new Promise((resolve) => runpod.close(resolve));
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    await rm(temp, { recursive: true, force: true });
  }
});
