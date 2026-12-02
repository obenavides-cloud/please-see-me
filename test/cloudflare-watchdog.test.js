import test from "node:test";
import assert from "node:assert/strict";
import worker, { RunpodWatchdog } from "../workers/cloudflare-watchdog/src/index.js";

class MemoryStorage {
  values = new Map();
  alarmAt = null;

  async get(key) {
    return this.values.get(key);
  }

  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }

  async delete(key) {
    return this.values.delete(key);
  }

  async getAlarm() {
    return this.alarmAt;
  }

  async setAlarm(timestamp) {
    this.alarmAt = timestamp;
  }
}

function makeEnvironment({ runpodFetch, storage = new MemoryStorage() }) {
  const ctx = { storage };
  const env = {
    RUNPOD_API_KEY: "mock-runpod-key",
    RUNPOD_POD_ID: "mock-pod",
    RUNPOD_REST_API_URL: "https://api.runpod.io/v2",
    RUNPOD_WATCHDOG_TOKEN: "mock-watchdog-token"
  };
  const durableObject = new RunpodWatchdog(ctx, env);
  env.WATCHDOGS = {
    idFromName(name) {
      assert.equal(name, env.RUNPOD_POD_ID);
      return name;
    },
    get(id) {
      assert.equal(id, env.RUNPOD_POD_ID);
      return { fetch: (request) => durableObject.fetch(request) };
    }
  };
  return { ctx, env, storage, durableObject, runpodFetch };
}

function authorizedRequest(path, { method = "GET", body } = {}) {
  return new Request(`https://watchdog.example${path}`, {
    method,
    headers: {
      Authorization: "Bearer mock-watchdog-token",
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

test("Cloudflare Worker keeps the existing authenticated health and schedule API contract", async () => {
  const originalFetch = globalThis.fetch;
  const state = makeEnvironment({
    runpodFetch: async (url, options) => {
      assert.equal(url, "https://api.runpod.io/v2/pods/mock-pod");
      assert.equal(options.headers.Authorization, "Bearer mock-runpod-key");
      return Response.json({ id: "mock-pod", status: "EXITED" });
    }
  });
  globalThis.fetch = state.runpodFetch;

  try {
    const health = await worker.fetch(authorizedRequest("/health"), state.env);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      ready: true,
      directRunpodStop: true,
      persistentSessions: true,
      activePodId: "mock-pod",
      instanceId: "watchdog.example"
    });

    const stopAt = new Date(Date.now() + 60000).toISOString();
    const scheduled = await worker.fetch(authorizedRequest("/sessions", {
      method: "POST",
      body: { sessionId: "production-1", podId: "mock-pod", stopAt }
    }), state.env);
    assert.equal(scheduled.status, 201);
    assert.deepEqual(await scheduled.json(), { scheduled: true, sessionId: "production-1", podId: "mock-pod" });
    assert.equal((await state.storage.get("runpod-session")).stopAt, stopAt);
    assert.equal(await state.storage.get("active-pod-id"), "mock-pod");
    assert.equal(state.storage.alarmAt, Date.parse(stopAt));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare Worker rejects missing authentication and retargets the verified active Pod", async () => {
  const originalFetch = globalThis.fetch;
  const checkedPods = [];
  const state = makeEnvironment({
    runpodFetch: async (url) => {
      const podId = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
      checkedPods.push(podId);
      return Response.json({ id: podId, status: "EXITED" });
    }
  });
  globalThis.fetch = state.runpodFetch;
  const unauthorized = await worker.fetch(new Request("https://watchdog.example/health"), state.env);
  assert.equal(unauthorized.status, 403);

  try {
    const retargeted = await worker.fetch(authorizedRequest("/sessions", {
    method: "POST",
    body: {
      sessionId: "production-1",
      podId: "another-pod",
      stopAt: new Date(Date.now() + 60000).toISOString()
    }
    }), state.env);
    assert.equal(retargeted.status, 201);
    assert.deepEqual(await retargeted.json(), {
      scheduled: true,
      sessionId: "production-1",
      podId: "another-pod"
    });
    assert.equal(await state.storage.get("active-pod-id"), "another-pod");
    const health = await state.durableObject.fetch(authorizedRequest("/health"));
    assert.equal(health.status, 200);
    assert.deepEqual(checkedPods, ["another-pod", "another-pod"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare Worker reports unhealthy when RunPod cannot be reached", async () => {
  const originalFetch = globalThis.fetch;
  const state = makeEnvironment({
    runpodFetch: async () => new Response(null, { status: 401 })
  });
  globalThis.fetch = state.runpodFetch;

  try {
    const health = await worker.fetch(authorizedRequest("/health"), state.env);
    assert.equal(health.status, 503);
    assert.deepEqual(await health.json(), {
      ready: false,
      error: "RunPod REST API returned HTTP 401"
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("alarm retries failed stops durably, verifies stopped state, then clears the session", async () => {
  const originalFetch = globalThis.fetch;
  const state = makeEnvironment({});
  const session = {
    sessionId: "production-2",
    podId: "mock-pod",
    stopAt: new Date(Date.now() - 1000).toISOString(),
    retryCount: 0
  };
  await state.storage.put("runpod-session", session);
  const operations = [];
  let stopResponseStatus = 503;
  let podStatus = "RUNNING";
  globalThis.fetch = async (url, options = {}) => {
    operations.push(`${options.method || "GET"} ${url}`);
    if (options.method === "POST") {
      if (stopResponseStatus === 200) return new Response(null, { status: 204 });
      return new Response(null, { status: stopResponseStatus });
    }
    return Response.json({ id: "mock-pod", status: podStatus });
  };

  try {
    await state.durableObject.alarm();
    let saved = await state.storage.get("runpod-session");
    assert.equal(saved.retryCount, 1);
    assert.ok(state.storage.alarmAt > Date.now());
    assert.equal(operations.length, 2);

    stopResponseStatus = 200;
    await state.durableObject.alarm();
    saved = await state.storage.get("runpod-session");
    assert.equal(saved.retryCount, 0);
    assert.equal(saved.stopRequested, true);
    assert.ok(state.storage.alarmAt >= Date.now() + 4000);
    assert.equal(operations.length, 4);

    await state.durableObject.alarm();
    assert.equal(operations.length, 5);
    assert.ok(state.storage.alarmAt >= Date.now() + 4000);

    await state.durableObject.alarm();
    await state.durableObject.alarm();
    saved = await state.storage.get("runpod-session");
    assert.equal(saved.stopRequested, false);
    assert.equal(saved.retryCount, 1);
    assert.ok(state.storage.alarmAt >= Date.now() + 1000);

    await state.durableObject.alarm();
    assert.equal(operations.length, 9);
    assert.equal((await state.storage.get("runpod-session")).stopRequested, true);

    podStatus = "STOPPED";
    await state.durableObject.alarm();
    assert.equal(await state.storage.get("runpod-session"), undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("alarm reschedules itself when the persisted deadline has not arrived", async () => {
  const state = makeEnvironment({});
  const stopAt = new Date(Date.now() + 60000).toISOString();
  await state.storage.put("runpod-session", {
    sessionId: "production-3",
    podId: "mock-pod",
    stopAt,
    retryCount: 0
  });

  await state.durableObject.alarm();
  assert.equal(state.storage.alarmAt, Date.parse(stopAt));
});
