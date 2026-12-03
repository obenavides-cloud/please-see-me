import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { inflateSync } from "node:zlib";
import { createApp } from "../server/index.js";

const exec = promisify(execFile);
const envKeys = [
  "DATA_DIR",
  "RUNPOD_API_KEY",
  "RUNPOD_POD_ID",
  "RUNPOD_API_URL",
  "RUNPOD_REST_API_URL",
  "RUNPOD_BILLING_APPROVED",
  "RUNPOD_APPROVAL_SCOPE",
  "RUNPOD_GPU_RATE_USD",
  "RUNPOD_MAX_BUDGET_USD",
  "RUNPOD_ESTIMATED_SECONDS_PER_SCENE",
  "RUNPOD_STARTUP_RETRY_DELAYS_MS",
  "RUNPOD_RECOVERY_RETRY_DELAYS_MS",
  "RUNPOD_WATCHDOG_URL",
  "RUNPOD_WATCHDOG_TOKEN",
  "PUBLIC_BASE_URL",
  "COMFYUI_URL",
  "LYRIC_ALIGNER_COMMAND",
  "LYRIC_ALIGNER_DELAY_MS",
  "LYRIC_ALIGNER_FAILURE",
  "LYRIC_ALIGNMENT_LANGUAGE",
  "COMFY_POLL_INTERVAL_MS",
  "COMFY_STARTUP_TIMEOUT_MS"
];

function listen(server) {
  server.listen(0, "127.0.0.1");
  return once(server, "listening");
}

async function json(response) {
  const body = await response.json();
  assert.ok(response.ok, `${response.status}: ${body.error || "request failed"}`);
  return body;
}

async function prepare(base, form) {
  const response = await fetch(`${base}/api/production/prepare`, { method: "POST", body: form });
  assert.equal(response.status, 202);
  const accepted = await json(response);
  let result = await json(await fetch(`${base}/api/production/preparation/${accepted.preparationId}`));
  assert.equal(result.status, "preparing", "alignment must continue after the upload request returns");
  result = await pollPreparation(base, accepted.preparationId, result);
  assert.equal(result.status, "prepared", result.error || "storyboard preparation did not finish");
  return result;
}

async function pollPreparation(base, id, result) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && result.status === "preparing") {
    await new Promise((resolve) => setTimeout(resolve, 50));
    result = await json(await fetch(`${base}/api/production/preparation/${id}`));
  }
  return result;
}

test("full production uses mocked RunPod and ComfyUI, exports 1080p bilingual video, then stops the Pod", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-production-"));
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const podOperations = [];
  const submittedWorkflows = [];
  const watchdogSessions = [];
  let stopSnapshot;
  let podStatus = "EXITED";
  let mockVideo;
  let promptRequests = 0;
  let modelsAvailable = true;
  let mockGpuRate = 0.71;
  let mockGpuAvailability = "HIGH";
  let duplicateRecoveryPod = null;

  const runpod = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(request.headers.authorization, "Bearer mock-key");
    if (request.url === "/v2/pods/mock-pod" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        id: "mock-pod",
        status: podStatus,
        gpu: { id: "mock-gpu" },
        dataCenterId: "mock-dc",
        cudaVersion: "12.8",
        mounts: { global: [{ volumeId: "mock-volume", path: "/workspace" }] },
        cost: 0.71
      }));
      return;
    }
    if (request.url === "/v2/global-volumes/mock-volume" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "mock-volume" }));
      return;
    }
    if (request.url.startsWith("/v2/catalog/gpus?") && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ gpus: [{
        id: "mock-gpu",
        name: "Mock GPU",
        manufacturer: "NVIDIA",
        memory: 24,
        secure: true,
        availability: mockGpuAvailability,
        price: { secure: mockGpuRate },
        cudaVersions: [{ version: "12.8", available: true }],
        dataCenters: [{ id: "mock-dc", availability: mockGpuAvailability }]
      }] }));
      return;
    }
    if (request.url.startsWith("/v2/pods?") && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        pods: duplicateRecoveryPod ? [duplicateRecoveryPod] : [],
        pagination: { hasNextPage: false, nextCursor: null }
      }));
      return;
    }
    if (request.url === "/v2/pods/mock-pod/action" && request.method === "POST") {
      const { action } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (action === "start") {
        podOperations.push("resume");
        podStatus = "RUNNING";
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
        return;
      }
      assert.equal(action, "stop");
      const sceneFiles = await readdir(path.join(temp, "data", "results"));
      const lastFrameFiles = await readdir(path.join(temp, "data", "uploads"));
      stopSnapshot = {
        sceneCount: sceneFiles.filter((file) => /-scene-\d{3}\.mp4$/.test(file)).length,
        lastFrameCount: lastFrameFiles.filter((file) => /-scene-\d{3}-last\.png$/.test(file)).length,
        finalVideoExists: sceneFiles.some((file) => /-pilot\.mp4$/.test(file))
      };
      podOperations.push("stop");
      podStatus = "EXITED";
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "mock-pod", status: podStatus }));
      return;
    }
    if (request.url === "/v2/pods/mock-pod/exec") {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.command[0], "python3");
      assert.ok(body.command[2].length <= 4096);
      const compressed = body.command[2].match(/b64decode\("([^"]+)"\)/)?.[1];
      assert.ok(compressed, "bootstrap script should be compressed into a valid Python command");
      const script = inflateSync(Buffer.from(compressed, "base64")).toString("utf8");
      assert.equal(script, await readFile(new URL("../scripts/bootstrap-comfy.py", import.meta.url), "utf8"));
      assert.equal(body.cwd, "/workspace");
      assert.equal(body.env.PSM_MODELS_DIR, "/workspace/psm-models");
      podOperations.push("bootstrap");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ stdout: '{"ready":true}', stderr: "", exitCode: 0, timedOut: false }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.query.includes("podStop")) {
      response.writeHead(410, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ errors: [{ message: "Production shutdown must use REST v2" }] }));
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        data: { myself: { pods: [{ id: "mock-pod", name: "Mock", desiredStatus: podStatus }] } }
      }));
    }
  });

  const watchdog = createServer(async (request, response) => {
    const authorized = request.headers.authorization === "Bearer mock-watchdog-token";
    if (!authorized) {
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        ready: true,
        directRunpodStop: true,
        persistentSessions: true,
        instanceId: "mock-independent-watchdog"
      }));
      return;
    }
    if (request.method === "POST" && request.url === "/sessions") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const session = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      watchdogSessions.push(session);
      response.writeHead(201, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ scheduled: true, sessionId: session.sessionId, podId: session.podId }));
      return;
    }
    response.writeHead(404);
    response.end();
  });

  const comfy = createServer(async (request, response) => {
    if (request.url === "/system_stats") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ system: { device_name: "Mock GPU" } }));
      return;
    }
    if (request.url === "/object_info") {
      const schema = (required) => ({ input: { required } });
      const objectInfo = {
        UNETLoader: schema({ unet_name: [[modelsAvailable ? "wan2.2_ti2v_5B_fp16.safetensors" : "another-model.safetensors"]], weight_dtype: [["default"]] }),
        CLIPLoader: schema({ clip_name: [["umt5_xxl_fp8_e4m3fn_scaled.safetensors"]], type: [["wan"]], device: [["default"]] }),
        VAELoader: schema({ vae_name: [["wan2.2_vae.safetensors"]] }),
        SaveVideo: schema({ video: ["VIDEO"], filename_prefix: ["STRING"], format: [["auto", "mp4"]] }),
        LoadImage: schema({ image: [["mock-reference.png"]] }),
        CLIPTextEncode: schema({ clip: ["CLIP"], text: ["STRING"] }),
        Wan22ImageToVideoLatent: schema({
          vae: ["VAE"], start_image: ["IMAGE"], width: ["INT"], height: ["INT"], length: ["INT"], batch_size: ["INT"]
        }),
        ModelSamplingSD3: schema({ model: ["MODEL"], shift: ["FLOAT"] }),
        KSampler: schema({
          model: ["MODEL"], positive: ["CONDITIONING"], negative: ["CONDITIONING"], latent_image: ["LATENT"],
          seed: ["INT"], steps: ["INT"], cfg: ["FLOAT"], sampler_name: [["uni_pc"]], scheduler: [["simple"]], denoise: ["FLOAT"]
        }),
        VAEDecode: schema({ samples: ["LATENT"], vae: ["VAE"] }),
        CreateVideo: schema({ images: ["IMAGE"], fps: ["FLOAT"] })
      };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(objectInfo));
      return;
    }
    if (request.url === "/upload/image") {
      for await (const _chunk of request) { /* consume multipart request */ }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ name: "mock-reference.png" }));
      return;
    }
    if (request.url === "/prompt" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      submittedWorkflows.push(JSON.parse(Buffer.concat(chunks).toString("utf8")).prompt);
      promptRequests += 1;
      if (promptRequests === 1) {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "temporary mock submission failure" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ prompt_id: "mock-prompt-1" }));
      return;
    }
    if (request.url === "/history/mock-prompt-1") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        "mock-prompt-1": {
          outputs: { "12": { videos: [{ filename: "scene.mp4", subfolder: "", type: "output" }] } },
          status: { status_str: "success" }
        }
      }));
      return;
    }
    if (request.url.startsWith("/view?")) {
      response.writeHead(200, { "Content-Type": "video/mp4" });
      response.end(mockVideo);
      return;
    }
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: `Unexpected mock ComfyUI path ${request.url}` }));
  });

  let appServer;
  try {
    await Promise.all([listen(runpod), listen(comfy), listen(watchdog)]);
    const songPath = path.join(temp, "song.mp3");
    const videoPath = path.join(temp, "scene.mp4");
    const referencePath = path.join(temp, "reference.png");
    await exec("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=278",
      "-c:a", "libmp3lame", songPath
    ]);
    await exec("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=832x480:r=24:d=5.04",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath
    ]);
    await exec("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64",
      "-frames:v", "1", referencePath
    ]);
    mockVideo = await readFile(videoPath);

    process.env.DATA_DIR = path.join(temp, "data");
    process.env.RUNPOD_API_KEY = "mock-key";
    process.env.RUNPOD_POD_ID = "mock-pod";
    process.env.RUNPOD_API_URL = `http://127.0.0.1:${runpod.address().port}/graphql`;
    process.env.RUNPOD_REST_API_URL = `http://127.0.0.1:${runpod.address().port}/v2`;
    process.env.RUNPOD_BILLING_APPROVED = "true";
    process.env.RUNPOD_GPU_RATE_USD = "0.71";
    process.env.RUNPOD_MAX_BUDGET_USD = "10";
    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    process.env.COMFYUI_URL = `http://127.0.0.1:${comfy.address().port}`;
    process.env.LYRIC_ALIGNER_COMMAND = JSON.stringify([
      process.execPath,
      path.resolve("test/fixtures/mock-aligner.js")
    ]);
    process.env.LYRIC_ALIGNER_DELAY_MS = "1000";
    process.env.LYRIC_ALIGNER_FAILURE = "false";
    process.env.RUNPOD_WATCHDOG_URL = `http://127.0.0.1:${watchdog.address().port}`;
    process.env.RUNPOD_WATCHDOG_TOKEN = "mock-watchdog-token";
    process.env.COMFY_POLL_INTERVAL_MS = "10";
    process.env.COMFY_STARTUP_TIMEOUT_MS = "2000";

    appServer = createApp().listen(0, "127.0.0.1");
    await once(appServer, "listening");
    let base = `http://127.0.0.1:${appServer.address().port}`;
    process.env.PUBLIC_BASE_URL = "https://studio.example.test";
    const health = await json(await fetch(`${base}/api/health`));
    assert.equal(health.watchdogConfigured, true);
    assert.equal(JSON.stringify(health).includes("mock-key"), false);
    assert.equal(JSON.stringify(health).includes("mock-watchdog-token"), false);
    const form = new FormData();
    form.append("song", new Blob([await readFile(songPath)], { type: "audio/mpeg" }), "song.mp3");
    form.append("reference", new Blob([await readFile(referencePath)], { type: "image/png" }), "reference.png");
    form.append("concept", "A child discovers courage and friendship");
    form.append("characterDescription", "Curly dark hair, yellow sweater, blue backpack");
    form.append("lyricsEnglish", "I will find my way");
    form.append("lyricsSpanish", "Encontraré mi camino");

    const prepared = await prepare(base, form);
    assert.equal(prepared.production.scenes.length, 4);
    assert.equal(prepared.production.mode, "pilot");
    assert.ok(prepared.production.songDuration >= 278);
    assert.ok(prepared.estimate.estimatedCostUsd > 0);

    duplicateRecoveryPod = {
      id: "stale-recovery-pod",
      name: `psm-${prepared.production.id}-old`,
      status: "EXITED"
    };
    const duplicateBlocked = await fetch(
      `${base}/api/production/${prepared.production.id}/recovery-estimate`
    );
    assert.equal(duplicateBlocked.status, 409);
    assert.match((await duplicateBlocked.json()).error, /previous recovery Pod/);
    duplicateRecoveryPod = null;

    let liveEstimate = await json(await fetch(
      `${base}/api/production/${prepared.production.id}/recovery-estimate`
    ));
    assert.equal(liveEstimate.selection.gpuId, "mock-gpu");
    assert.equal(liveEstimate.estimate.dataCenterId, "mock-dc");
    assert.equal(liveEstimate.estimate.globalMountPath, "/workspace");
    assert.equal(liveEstimate.estimate.budgetLimitUsd, 2);
    assert.deepEqual(podOperations, []);

    mockGpuRate = 0.70;
    const changedCatalog = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: liveEstimate.selection })
    });
    assert.equal(changedCatalog.status, 409);
    assert.match((await changedCatalog.json()).error, /Live GPU prices or availability changed/);
    assert.deepEqual(podOperations, []);
    mockGpuRate = 0.71;

    mockGpuAvailability = "LOW";
    const changedAvailability = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: liveEstimate.selection })
    });
    assert.equal(changedAvailability.status, 409);
    assert.match((await changedAvailability.json()).error, /Live GPU prices or availability changed/);
    assert.deepEqual(podOperations, []);
    mockGpuAvailability = "HIGH";

    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "50000";
    const overBudget = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: liveEstimate.selection })
    });
    assert.equal(overBudget.status, 409);
    assert.match((await overBudget.json()).error, /No compatible GPU.*within the remaining pilot budget/);
    assert.deepEqual(podOperations, []);

    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    liveEstimate = await json(await fetch(
      `${base}/api/production/${prepared.production.id}/recovery-estimate`
    ));
    const watchdogUrl = process.env.RUNPOD_WATCHDOG_URL;
    delete process.env.RUNPOD_WATCHDOG_URL;
    const noWatchdog = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: liveEstimate.selection })
    });
    assert.equal(noWatchdog.status, 409);
    assert.match((await noWatchdog.json()).error, /RUNPOD_WATCHDOG_URL/);
    process.env.RUNPOD_WATCHDOG_URL = watchdogUrl;
    assert.deepEqual(podOperations, []);

    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    const noApproval = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: false, selection: liveEstimate.selection })
    });
    assert.equal(noApproval.status, 400);
    assert.deepEqual(podOperations, []);

    const started = await json(await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: liveEstimate.selection })
    }));
    assert.equal(started.production.status, "starting");

    let production;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const result = await json(await fetch(`${base}/api/production/${prepared.production.id}`));
      production = result.production;
      if (production.status === "completed" || production.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.equal(production.status, "quality-review", production.error || "pilot did not finish");
    assert.equal(production.pilotValidation.width, 1920);
    assert.equal(production.pilotValidation.height, 1080);
    assert.equal(production.pilotValidation.hasAudio, true);
    assert.equal(production.scenes[0].status, "completed");
    assert.equal(production.scenes[0].attempts, 2);
    assert.deepEqual(podOperations, ["resume", "bootstrap", "stop"]);
    assert.deepEqual(stopSnapshot, { sceneCount: 4, lastFrameCount: 4, finalVideoExists: false });
    assert.equal(submittedWorkflows.length, 5);
    assert.equal(submittedWorkflows[1]["7"].inputs.start_image[0], "6");
    assert.equal(submittedWorkflows[1]["7"].inputs.length, 121);
    assert.equal(watchdogSessions.length, 1);
    assert.equal(watchdogSessions[0].podId, "mock-pod");

    const english = await fetch(`${base}${production.pilotSubtitlesEnglish}`).then((response) => response.text());
    const spanish = await fetch(`${base}${production.pilotSubtitlesSpanish}`).then((response) => response.text());
    assert.match(english, /I will find my way/);
    assert.match(spanish, /Encontraré mi camino/);
    const ass = await readFile(path.join(temp, "data", "results", `${production.id}-pilot.mp4.ass`), "utf8");
    assert.match(ass, /\\k\d+/);
    assert.match(ass, /\{\\k10\}/);
    assert.match(ass, /\{\\k30\}/);
    assert.match(ass, /Style: Spanish/);
    assert.deepEqual(JSON.parse(await readFile(path.join(temp, "data", "costs.json"), "utf8")).length, 1);

    const qualityApproved = await json(await fetch(`${base}/api/production/${production.id}/approve-quality`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qualityApproved: true })
    }));
    assert.equal(qualityApproved.production.mode, "full");
    assert.equal(qualityApproved.production.scenes.length, 56);
    assert.equal(qualityApproved.production.completedScenes, 4);
    assert.ok(qualityApproved.production.scenes.slice(0, 4).every((scene) => scene.status === "completed"));
    assert.match(qualityApproved.estimate.timingBasis, /measured scene renders/);
    assert.deepEqual(podOperations, ["resume", "bootstrap", "stop"]);

    appServer.closeAllConnections();
    await new Promise((resolve) => appServer.close(resolve));
    appServer = createApp().listen(0, "127.0.0.1");
    await once(appServer, "listening");
    base = `http://127.0.0.1:${appServer.address().port}`;
    const restored = await json(await fetch(`${base}/api/production/${production.id}`));
    assert.equal(restored.production.pilotOutput, production.pilotOutput);
    assert.equal(restored.production.scenes.length, 56);
    assert.equal(restored.production.lyricTimings, undefined);
    assert.equal((await fetch(`${base}${production.pilotOutput}`)).status, 200);

    modelsAvailable = false;
    const secondForm = new FormData();
    secondForm.append("song", new Blob([await readFile(songPath)], { type: "audio/mpeg" }), "song.mp3");
    secondForm.append("reference", new Blob([await readFile(referencePath)], { type: "image/png" }), "reference.png");
    secondForm.append("concept", "A child discovers courage and friendship");
    secondForm.append("lyricsEnglish", "I will find my way");
    secondForm.append("lyricsSpanish", "Encontraré mi camino");
    const missingModels = await prepare(base, secondForm);
    const missingModelsEstimate = await json(await fetch(
      `${base}/api/production/${missingModels.production.id}/recovery-estimate`
    ));
    await json(await fetch(`${base}/api/production/${missingModels.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true, selection: missingModelsEstimate.selection })
    }));

    let failedProduction;
    const failureDeadline = Date.now() + 10000;
    while (Date.now() < failureDeadline) {
      failedProduction = (await json(await fetch(`${base}/api/production/${missingModels.production.id}`))).production;
      if (failedProduction.status === "failed" && podOperations.length === 6) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(failedProduction.status, "failed");
    assert.match(failedProduction.error, /No model download was attempted/);
    assert.equal(submittedWorkflows.length, 5);
    assert.deepEqual(podOperations, ["resume", "bootstrap", "stop", "resume", "bootstrap", "stop"]);

    process.env.LYRIC_ALIGNER_FAILURE = "true";
    const failedForm = new FormData();
    const originalSong = await readFile(songPath);
    const originalReference = await readFile(referencePath);
    failedForm.append("song", new Blob([originalSong], { type: "audio/mpeg" }), "song.mp3");
    failedForm.append("reference", new Blob([originalReference], { type: "image/png" }), "reference.png");
    failedForm.append("concept", "A child discovers courage and friendship");
    failedForm.append("lyricsEnglish", "I will find my way");
    failedForm.append("lyricsSpanish", "Encontraré mi camino");
    const failedResponse = await fetch(`${base}/api/production/prepare`, {
      method: "POST",
      body: failedForm
    });
    assert.equal(failedResponse.status, 202);
    const failedAccepted = await json(failedResponse);
    let preparationFailure = await json(await fetch(
      `${base}/api/production/preparation/${failedAccepted.preparationId}`
    ));
    preparationFailure = await pollPreparation(base, failedAccepted.preparationId, preparationFailure);
    assert.equal(preparationFailure.status, "failed");
    assert.match(preparationFailure.error, /mock forced alignment diagnostic/);
    const failedRecord = JSON.parse(await readFile(path.join(temp, "data", "productions.json"), "utf8"))
      .find((item) => item.id === failedAccepted.preparationId);
    assert.deepEqual(
      await readFile(path.join(temp, "data", "uploads", failedRecord.songFile)),
      originalSong
    );
    assert.deepEqual(
      await readFile(path.join(temp, "data", "uploads", failedRecord.referenceFile)),
      originalReference
    );
    assert.deepEqual(podOperations, ["resume", "bootstrap", "stop", "resume", "bootstrap", "stop"]);
  } finally {
    if (appServer) {
      appServer.closeAllConnections();
      await new Promise((resolve) => appServer.close(resolve));
    }
    runpod.closeAllConnections();
    comfy.closeAllConnections();
    watchdog.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => runpod.close(resolve)),
      new Promise((resolve) => comfy.close(resolve)),
      new Promise((resolve) => watchdog.close(resolve))
    ]);
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    await rm(temp, { recursive: true, force: true });
  }
});
