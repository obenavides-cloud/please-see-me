import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createApp } from "../server/index.js";

const exec = promisify(execFile);
const envKeys = [
  "DATA_DIR",
  "RUNPOD_API_KEY",
  "RUNPOD_POD_ID",
  "RUNPOD_API_URL",
  "RUNPOD_BILLING_APPROVED",
  "RUNPOD_GPU_RATE_USD",
  "RUNPOD_MAX_BUDGET_USD",
  "RUNPOD_ESTIMATED_SECONDS_PER_SCENE",
  "COMFYUI_URL",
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

test("full production uses mocked RunPod and ComfyUI, exports 1080p bilingual video, then stops the Pod", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-production-"));
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const podOperations = [];
  const submittedWorkflows = [];
  let mockVideo;
  let promptRequests = 0;
  let modelsAvailable = true;

  const runpod = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(request.headers.authorization, "Bearer mock-key");
    if (body.query.includes("podResume")) {
      podOperations.push("resume");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: { podResume: { id: "mock-pod", desiredStatus: "RUNNING" } } }));
    } else if (body.query.includes("podStop")) {
      podOperations.push("stop");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: { podStop: { id: "mock-pod", desiredStatus: "EXITED" } } }));
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: { myself: { pods: [{ id: "mock-pod", name: "Mock", desiredStatus: "EXITED" }] } } }));
    }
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
    await Promise.all([listen(runpod), listen(comfy)]);
    const songPath = path.join(temp, "song.mp3");
    const videoPath = path.join(temp, "scene.mp4");
    const referencePath = path.join(temp, "reference.png");
    await exec("ffmpeg", [
      "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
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
    process.env.RUNPOD_BILLING_APPROVED = "true";
    process.env.RUNPOD_GPU_RATE_USD = "0.71";
    process.env.RUNPOD_MAX_BUDGET_USD = "6";
    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    process.env.COMFYUI_URL = `http://127.0.0.1:${comfy.address().port}`;
    process.env.COMFY_POLL_INTERVAL_MS = "10";
    process.env.COMFY_STARTUP_TIMEOUT_MS = "2000";

    appServer = createApp().listen(0, "127.0.0.1");
    await once(appServer, "listening");
    const base = `http://127.0.0.1:${appServer.address().port}`;
    const form = new FormData();
    form.append("song", new Blob([await readFile(songPath)], { type: "audio/mpeg" }), "song.mp3");
    form.append("reference", new Blob([await readFile(referencePath)], { type: "image/png" }), "reference.png");
    form.append("concept", "A child discovers courage and friendship");
    form.append("characterDescription", "Curly dark hair, yellow sweater, blue backpack");
    form.append("lyricsEnglish", "I will find my way");
    form.append("lyricsSpanish", "Encontraré mi camino");

    const prepared = await json(await fetch(`${base}/api/production/prepare`, { method: "POST", body: form }));
    assert.equal(prepared.production.scenes.length, 1);
    assert.ok(prepared.estimate.estimatedCostUsd > 0);

    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "50000";
    const overBudget = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true })
    });
    assert.equal(overBudget.status, 409);
    assert.match((await overBudget.json()).error, /exceeds the remaining budget/);
    assert.deepEqual(podOperations, []);

    process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE = "1";
    const noApproval = await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: false })
    });
    assert.equal(noApproval.status, 400);
    assert.deepEqual(podOperations, []);

    const started = await json(await fetch(`${base}/api/production/${prepared.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true })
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

    assert.equal(production.status, "completed", production.error || "production did not finish");
    assert.equal(production.validation.width, 1920);
    assert.equal(production.validation.height, 1080);
    assert.equal(production.validation.hasAudio, true);
    assert.equal(production.scenes[0].status, "completed");
    assert.equal(production.scenes[0].attempts, 2);
    assert.deepEqual(podOperations, ["resume", "stop"]);
    assert.equal(submittedWorkflows.length, 2);
    assert.equal(submittedWorkflows[1]["7"].inputs.start_image[0], "6");
    assert.equal(submittedWorkflows[1]["7"].inputs.length, 121);

    const english = await fetch(`${base}${production.subtitlesEnglish}`).then((response) => response.text());
    const spanish = await fetch(`${base}${production.subtitlesSpanish}`).then((response) => response.text());
    assert.match(english, /I will find my way/);
    assert.match(spanish, /Encontraré mi camino/);
    const ass = await readFile(path.join(temp, "data", "results", `${production.id}-final.mp4.ass`), "utf8");
    assert.match(ass, /\\k\d+/);
    assert.match(ass, /Style: Spanish/);
    assert.deepEqual(JSON.parse(await readFile(path.join(temp, "data", "costs.json"), "utf8")).length, 1);

    modelsAvailable = false;
    const secondForm = new FormData();
    secondForm.append("song", new Blob([await readFile(songPath)], { type: "audio/mpeg" }), "song.mp3");
    secondForm.append("reference", new Blob([await readFile(referencePath)], { type: "image/png" }), "reference.png");
    secondForm.append("concept", "A child discovers courage and friendship");
    secondForm.append("lyricsEnglish", "I will find my way");
    secondForm.append("lyricsSpanish", "Encontraré mi camino");
    const missingModels = await json(await fetch(`${base}/api/production/prepare`, {
      method: "POST",
      body: secondForm
    }));
    await json(await fetch(`${base}/api/production/${missingModels.production.id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true })
    }));

    let failedProduction;
    const failureDeadline = Date.now() + 10000;
    while (Date.now() < failureDeadline) {
      failedProduction = (await json(await fetch(`${base}/api/production/${missingModels.production.id}`))).production;
      if (failedProduction.status === "failed" && podOperations.length === 4) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(failedProduction.status, "failed");
    assert.match(failedProduction.error, /No model download was attempted/);
    assert.equal(submittedWorkflows.length, 2);
    assert.deepEqual(podOperations, ["resume", "stop", "resume", "stop"]);
  } finally {
    if (appServer) {
      appServer.closeAllConnections();
      await new Promise((resolve) => appServer.close(resolve));
    }
    runpod.closeAllConnections();
    comfy.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => runpod.close(resolve)),
      new Promise((resolve) => comfy.close(resolve))
    ]);
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    await rm(temp, { recursive: true, force: true });
  }
});
