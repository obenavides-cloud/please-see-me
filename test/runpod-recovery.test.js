import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rankCompatibleGpuCandidates } from "../server/runpod-recovery.js";
import { getActivePodId, getRunpodSession } from "../server/store.js";
import { recoverUnavailablePod, verifyRecoveryPlacement } from "../server/runpod-recovery.js";
import { comfyUrl } from "../server/comfy.js";

function gpu({
  id,
  memory = 24,
  rate,
  cuda = "12.8",
  availability = "HIGH",
  manufacturer = "NVIDIA"
}) {
  return {
    id,
    name: id,
    manufacturer,
    memory,
    secure: true,
    availability,
    price: { secure: rate },
    cudaVersions: [{ version: cuda, available: true }],
    dataCenters: [{ id: `${id}-dc`, availability }]
  };
}

test("GPU recovery sorts by estimated pilot cost and rejects incompatible, unavailable, or over-limit GPUs", () => {
  const production = {
    scenes: Array.from({ length: 4 }, () => ({ status: "pending" }))
  };
  const productions = [{
    gpuTypeId: "fast-24gb",
    startupSeconds: 30,
    scenes: [
      { gpuTypeId: "fast-24gb", status: "completed", renderSeconds: 60 },
      { gpuTypeId: "fast-24gb", status: "completed", renderSeconds: 70 }
    ]
  }];
  const candidates = rankCompatibleGpuCandidates({
    production,
    productions,
    remainingUsd: 1.99,
    gpus: [
      gpu({ id: "mid-price-24gb", rate: 0.35 }),
      gpu({ id: "fast-24gb", rate: 0.50 }),
      gpu({ id: "over-hourly-cap", rate: 0.76, memory: 80 }),
      gpu({ id: "under-vram", rate: 0.30, memory: 16 }),
      gpu({ id: "old-cuda", rate: 0.30, cuda: "12.6" }),
      gpu({ id: "no-stock", rate: 0.30, availability: "NONE" }),
      gpu({ id: "non-nvidia", rate: 0.30, manufacturer: "AMD" })
    ]
  });

  assert.deepEqual(candidates.map((candidate) => candidate.gpuId), ["fast-24gb", "mid-price-24gb"]);
  assert.equal(candidates[0].performanceBasis, "P90 of 2 measured scene renders on this GPU");
  assert.ok(candidates[0].estimatedProductionCostUsd < candidates[1].estimatedProductionCostUsd);
  assert.ok(candidates.every((candidate) => candidate.hourlyRateUsd <= 0.75));
  assert.ok(candidates.every((candidate) => candidate.vramGb >= 24));
});

test("GPU recovery rejects estimates that exceed the remaining US$2 pilot balance", () => {
  const candidates = rankCompatibleGpuCandidates({
    production: {
      scenes: Array.from({ length: 4 }, () => ({ status: "pending" }))
    },
    remainingUsd: 0.01,
    gpus: [gpu({ id: "eligible-but-unaffordable", rate: 0.50 })]
  });

  assert.deepEqual(candidates, []);
});

test("the live RTX A5000 is preferred only when total rendering estimates tie", () => {
  const production = {
    scenes: Array.from({ length: 4 }, () => ({ status: "pending" }))
  };
  const tied = rankCompatibleGpuCandidates({
    production,
    remainingUsd: 2,
    gpus: [
      gpu({ id: "generic-27gb", rate: 0.27 }),
      gpu({ id: "RTX A5000", rate: 0.27 })
    ]
  });
  assert.equal(tied[0].gpuName, "RTX A5000");

  const lowerTotalCost = rankCompatibleGpuCandidates({
    production,
    remainingUsd: 2,
    gpus: [
      gpu({ id: "RTX A5000", rate: 0.27 }),
      gpu({ id: "lower-cost-option", rate: 0.20 })
    ],
    maxHourlyRateUsd: 0.75
  });
  assert.equal(lowerTotalCost[0].gpuName, "lower-cost-option");
});

test("recovery requires the selected GPU, location, CUDA floor and original global mount at startup", () => {
  const selection = {
    gpuId: "nvidia-24gb",
    dataCenterId: "US-TX-3",
    globalVolumeId: "global-volume",
    globalMountPath: "/workspace"
  };
  const pod = {
    gpu: { id: selection.gpuId },
    dataCenterId: selection.dataCenterId,
    cudaVersion: "12.8",
    cost: 0.4,
    mounts: { global: [{ volumeId: selection.globalVolumeId, path: selection.globalMountPath }] }
  };

  assert.equal(verifyRecoveryPlacement(pod, selection), undefined);
  assert.throws(
    () => verifyRecoveryPlacement({ ...pod, cudaVersion: "12.6" }, selection),
    /CUDA 12\.8\+/
  );
  assert.throws(
    () => verifyRecoveryPlacement({
      ...pod,
      mounts: { global: [{ volumeId: "different-volume", path: "/workspace" }] }
    }, selection),
    /global-volume mount/
  );
});

test("recovery mock reuses the saved global volume and retargets the independent watchdog", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-gpu-recovery-"));
  const envKeys = [
    "DATA_DIR",
    "RUNPOD_API_KEY",
    "RUNPOD_POD_ID",
    "RUNPOD_REST_API_URL",
    "RUNPOD_MAX_BUDGET_USD",
    "RUNPOD_ESTIMATED_SECONDS_PER_SCENE",
    "RUNPOD_RECOVERY_RETRY_DELAYS_MS",
    "RUNPOD_WATCHDOG_URL",
    "RUNPOD_WATCHDOG_TOKEN",
    "PUBLIC_BASE_URL"
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const operations = [];
  let createdConfiguration;
  let availabilityMode = "ready";
  const runpod = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    operations.push(`${request.method} ${request.url}`);
    assert.equal(request.headers.authorization, "Bearer mock-key");
    if (request.method === "GET" && request.url === "/v2/pods/original-pod") {
      return response.end(JSON.stringify({
        id: "original-pod",
        name: "original",
        status: "EXITED",
        template: "existing-template",
        image: "runpod/comfyui:tested",
        args: "",
        disk: 150,
        ports: ["8188/http"],
        env: { PSM_MODELS_DIR: "/workspace/psm-models" },
        registry: null,
        mounts: { global: [{ volumeId: "global-volume", path: "/workspace" }] },
        gpu: { id: "old-gpu" },
        cost: 0.69
      }));
    }
    if (request.method === "GET" && request.url === "/v2/global-volumes/global-volume") {
      if (availabilityMode === "volume-denied") {
        response.writeHead(403, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({ detail: "Forbidden" }));
      }
      return response.end(JSON.stringify({ id: "global-volume" }));
    }
    if (request.method === "GET" && request.url.startsWith("/v2/catalog/gpus?")) {
      if (availabilityMode === "catalog-denied") {
        response.writeHead(403, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({ detail: "Forbidden" }));
      }
      if (availabilityMode === "no-stock") {
        return response.end(JSON.stringify({ gpus: [] }));
      }
      return response.end(JSON.stringify({ gpus: [{
        id: "nvidia-24gb",
        name: "NVIDIA 24GB",
        manufacturer: "NVIDIA",
        memory: 24,
        secure: true,
        availability: "HIGH",
        price: { secure: 0.4 },
        cudaVersions: [{ version: "12.8", available: true }],
        dataCenters: [{ id: "US-TX-3", availability: "HIGH" }]
      }] }));
    }
    if (request.method === "GET" && request.url.startsWith("/v2/pods?")) {
      return response.end(JSON.stringify({ pods: [], pagination: { hasNextPage: false, nextCursor: null } }));
    }
    if (request.method === "POST" && request.url === "/v2/pods") {
      createdConfiguration = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return response.end(JSON.stringify({
        id: "recovery-pod",
        name: createdConfiguration.name,
        status: "PROVISIONING",
        gpu: { id: "nvidia-24gb" },
        dataCenterId: "US-TX-3",
        mounts: { global: createdConfiguration.mounts.global },
        cost: 0.4
      }));
    }
    if (request.method === "GET" && request.url === "/v2/pods/recovery-pod") {
      return response.end(JSON.stringify({
        id: "recovery-pod",
        name: createdConfiguration.name,
        status: "PROVISIONING",
        gpu: { id: "nvidia-24gb" },
        dataCenterId: "US-TX-3",
        mounts: { global: createdConfiguration.mounts.global },
        cost: 0.4
      }));
    }
    response.writeHead(404);
    response.end(JSON.stringify({ detail: "unexpected RunPod request" }));
  });
  const watchdog = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers.authorization !== "Bearer mock-watchdog-token") {
      response.writeHead(403);
      return response.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      return response.end(JSON.stringify({
        ready: true,
        directRunpodStop: true,
        persistentSessions: true,
        instanceId: "independent-watchdog"
      }));
    }
    if (request.method === "POST" && request.url === "/sessions") {
      const session = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(201, { "Content-Type": "application/json" });
      return response.end(JSON.stringify({
        scheduled: true,
        sessionId: session.sessionId,
        podId: session.podId
      }));
    }
    response.writeHead(404);
    response.end();
  });

  runpod.listen(0, "127.0.0.1");
  watchdog.listen(0, "127.0.0.1");
  await Promise.all([once(runpod, "listening"), once(watchdog, "listening")]);

  try {
    process.env.DATA_DIR = path.join(temp, "data");
    process.env.RUNPOD_API_KEY = "mock-key";
    process.env.RUNPOD_POD_ID = "original-pod";
    process.env.RUNPOD_REST_API_URL = `http://127.0.0.1:${runpod.address().port}/v2`;
    process.env.RUNPOD_MAX_BUDGET_USD = "2";
    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    process.env.RUNPOD_RECOVERY_RETRY_DELAYS_MS = "0";
    process.env.RUNPOD_WATCHDOG_URL = `http://127.0.0.1:${watchdog.address().port}`;
    process.env.RUNPOD_WATCHDOG_TOKEN = "mock-watchdog-token";
    process.env.PUBLIC_BASE_URL = "https://studio.example.test";
    const production = {
      id: "production-1",
      mode: "pilot",
      scenes: Array.from({ length: 4 }, () => ({ status: "pending" })),
      estimate: { sceneCount: 4 }
    };
    const session = {
      productionId: production.id,
      podId: "original-pod",
      startedAt: new Date().toISOString(),
      stopAt: new Date(Date.now() + 60000).toISOString(),
      hourlyRateUsd: 0.69,
      budgetLimitUsd: 2
    };

    await assert.rejects(
      recoverUnavailablePod({
        production,
        session,
        existingPodId: "original-pod",
        approvedSelection: {
          gpuId: "different-gpu",
          dataCenterId: "US-TX-3",
          hourlyRateUsd: 0.4,
          estimatedProductionCostUsd: 0.1
        }
      }),
      /Live GPU prices or availability changed after approval/
    );
    assert.equal(operations.filter((operation) => operation === "POST /v2/pods").length, 0);

    const result = await recoverUnavailablePod({
      production,
      session,
      existingPodId: "original-pod"
    });

    assert.equal(result.pod.id, "recovery-pod");
    assert.equal(result.session.hourlyRateUsd, 0.4);
    assert.equal(result.production.recoverySelection.dataCenterId, "US-TX-3");
    assert.deepEqual(createdConfiguration.mounts.global, [
      { volumeId: "global-volume", path: "/workspace" }
    ]);
    assert.equal(createdConfiguration.templateId, "existing-template");
    assert.equal(createdConfiguration.image, "runpod/comfyui:tested");
    assert.equal(createdConfiguration.gpu.minCudaVersion, "12.8");
    assert.equal(getActivePodId(), "recovery-pod");
    assert.equal(getRunpodSession().podId, "recovery-pod");
    assert.equal(comfyUrl("system_stats"), "https://recovery-pod-8188.proxy.runpod.net/system_stats");
    assert.ok(operations.includes("GET /v2/global-volumes/global-volume"));
    assert.ok(operations.includes("POST /v2/pods"));
    assert.ok(!operations.some((operation) => operation.includes("delete")));

    availabilityMode = "no-stock";
    await assert.rejects(
      recoverUnavailablePod({
        production: { ...production, id: "production-no-stock" },
        session,
        existingPodId: "original-pod"
      }),
      /No compatible GPU with at least 24 GB VRAM/
    );
    assert.equal(operations.filter((operation) => operation === "POST /v2/pods").length, 1);

    availabilityMode = "volume-denied";
    await assert.rejects(
      recoverUnavailablePod({
        production: { ...production, id: "production-volume-denied" },
        session,
        existingPodId: "original-pod"
      }),
      /volumes:read permission/
    );

    availabilityMode = "catalog-denied";
    await assert.rejects(
      recoverUnavailablePod({
        production: { ...production, id: "production-catalog-denied" },
        session,
        existingPodId: "original-pod"
      }),
      /catalog:read permission/
    );
    assert.equal(operations.filter((operation) => operation === "POST /v2/pods").length, 1);
  } finally {
    runpod.closeAllConnections();
    watchdog.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => runpod.close(resolve)),
      new Promise((resolve) => watchdog.close(resolve))
    ]);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temp, { recursive: true, force: true });
  }
});
