import fs, { readFile } from "node:fs/promises";
import path from "node:path";
import {
  getProduction,
  getProductions,
  getRunpodSession,
  getCosts,
  saveProduction,
  saveRunpodSession
} from "./store.js";
import { getBudget, getStopAt } from "./budget.js";
import { executePodCommand, resumePod } from "./runpod.js";
import {
  getComfyStatus,
  inspectComfyModels,
  uploadComfyImage,
  submitPrompt,
  getHistory,
  fetchComfyFile
} from "./comfy.js";
import { validateGraphInputs } from "./wan.js";
import { createPilotStoryboard, createStoryboard, createWanWorkflow, SCENE_SECONDS } from "./production.js";
import { assembleProduction, extractLastFrame, validateVideo } from "./video.js";
import { finishRunpodSession } from "./runpod-session.js";
import { scheduleWatchdogSession } from "./watchdog-client.js";

const activeProductions = new Set();
const MAX_SCENE_ATTEMPTS = 3;
const DEFAULT_SCENE_SECONDS = 660;
const DEFAULT_STARTUP_SECONDS = 300;
const AUTO_STOP_GUARD_SECONDS = 120;
const RETRY_RESERVE_FACTOR = 1.25;
const PRODUCTION_TERMINAL_STATES = new Set(["quality-review", "completed", "failed"]);

function dataPath(directory, filename) {
  return path.resolve(process.env.DATA_DIR || "data", directory, filename);
}

function updateProduction(id, changes) {
  const production = getProduction(id);
  if (!production) throw new Error(`Production ${id} was not found`);
  Object.assign(production, changes, { updatedAt: new Date().toISOString() });
  saveProduction(production);
  return production;
}

function persist(production) {
  production.updatedAt = new Date().toISOString();
  saveProduction(production);
}

export function estimateProduction(production) {
  const completedScenes = getProductions()
    .flatMap((item) => item.scenes || [])
    .map((scene) => Number(scene.renderSeconds))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
    .sort((a, b) => a - b);
  const fallbackSceneSeconds = Number(process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE || DEFAULT_SCENE_SECONDS);
  const sceneSeconds = completedScenes.length
    ? completedScenes[Math.ceil(completedScenes.length * 0.9) - 1]
    : fallbackSceneSeconds;
  const startupSamples = getProductions()
    .map((item) => Number(item.startupSeconds))
    .filter((seconds) => Number.isFinite(seconds) && seconds >= 0)
    .sort((a, b) => a - b);
  const fallbackStartupSeconds = Number(process.env.RUNPOD_STARTUP_ESTIMATE_SECONDS || DEFAULT_STARTUP_SECONDS);
  const startupSeconds = startupSamples.length
    ? startupSamples[Math.ceil(startupSamples.length * 0.9) - 1]
    : fallbackStartupSeconds;
  const hourlyRateUsd = Number(process.env.RUNPOD_GPU_RATE_USD || 0);
  const maxBudgetUsd = Number(process.env.RUNPOD_MAX_BUDGET_USD || 10);
  if (!Number.isFinite(sceneSeconds) || sceneSeconds <= 0) {
    throw new Error("RUNPOD_ESTIMATED_SECONDS_PER_SCENE must be greater than zero");
  }
  if (!Number.isFinite(startupSeconds) || startupSeconds < 0) {
    throw new Error("RUNPOD_STARTUP_ESTIMATE_SECONDS must be non-negative");
  }
  if (!Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0) {
    throw new Error("RUNPOD_GPU_RATE_USD must be greater than zero");
  }
  const budget = getBudget(maxBudgetUsd, getCosts());
  const pendingScenes = production.scenes.filter((scene) => scene.status !== "completed").length;
  const estimatedRenderSeconds = pendingScenes * sceneSeconds * RETRY_RESERVE_FACTOR;
  const estimatedGpuSeconds = startupSeconds + estimatedRenderSeconds;
  const guardedSeconds = estimatedGpuSeconds + AUTO_STOP_GUARD_SECONDS;
  const estimatedCostUsd = guardedSeconds / 3600 * hourlyRateUsd;
  if (estimatedCostUsd > budget.remainingUsd) {
    throw new Error(
      `Estimated cost US$${estimatedCostUsd.toFixed(2)} exceeds the remaining budget of US$${budget.remainingUsd.toFixed(2)}`
    );
  }
  return {
    sceneCount: production.scenes.length,
    estimatedRenderSceneCount: pendingScenes,
    secondsPerScene: sceneSeconds,
    startupSeconds,
    timingBasis: completedScenes.length
      ? `P90 of ${completedScenes.length} measured scene renders`
      : `observed initial render baseline (${fallbackSceneSeconds}s/scene)`,
    retryReserveFactor: RETRY_RESERVE_FACTOR,
    estimatedRenderSeconds,
    estimatedGpuSeconds,
    estimatedCostUsd,
    hourlyRateUsd,
    budgetLimitUsd: budget.maxBudgetUsd,
    spentUsd: budget.spentUsd,
    remainingUsd: budget.remainingUsd
  };
}

async function waitForComfyAndModels() {
  const timeoutMs = Number(process.env.COMFY_STARTUP_TIMEOUT_MS || 300000);
  const intervalMs = Number(process.env.COMFY_POLL_INTERVAL_MS || 4000);
  const deadline = Date.now() + timeoutMs;
  let lastError = "ComfyUI has not become ready";

  while (Date.now() < deadline) {
    try {
      await getComfyStatus();
      const models = await inspectComfyModels();
      if (models.missing.length || models.missingNodes.length || !models.models) {
        const missing = [...models.missing, ...models.missingNodes.map((node) => `node:${node}`)];
        throw new Error(
          `ComfyUI is missing required persistent models or nodes: ${missing.join(", ")}. ` +
          "No model download was attempted; install or link the existing files under /workspace/psm-models."
        );
      }
      return models;
    } catch (error) {
      lastError = error.message;
      if (/missing required persistent models or nodes/.test(lastError)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
  }

  throw new Error(`ComfyUI did not become ready within ${Math.ceil(timeoutMs / 1000)} seconds: ${lastError}`);
}

function extractVideo(entry) {
  const outputs = entry.outputs || {};
  const files = Object.values(outputs).flatMap((node) => node.videos || node.gifs || node.images || []);
  return files.find((file) => /\.mp4$/i.test(file.filename));
}

function comfyError(entry) {
  if (entry.status?.status_str !== "error") return null;
  const message = entry.status.messages?.find((item) => item?.[0] === "execution_error")?.[1]?.exception_message;
  return message || entry.status.messages?.[0]?.[1]?.message || "ComfyUI scene generation failed";
}

async function waitForScene(production, scene) {
  const intervalMs = Number(process.env.COMFY_POLL_INTERVAL_MS || 4000);
  while (true) {
    const session = getRunpodSession();
    if (!session) throw new Error("RunPod billing session ended during video generation");
    if (Date.now() >= Date.parse(session.stopAt)) throw new Error("RunPod budget deadline reached during video generation");

    const history = await getHistory(scene.promptId);
    const entry = history[scene.promptId];
    if (entry) {
      const error = comfyError(entry);
      if (error) throw new Error(error);
      const video = extractVideo(entry);
      if (video) return video;
      scene.status = "running";
      scene.progressMessage = "ComfyUI is rendering this scene";
      persist(production);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function renderScene(production, scene, referenceImage, models) {
  const resultFile = dataPath("results", `${production.id}-scene-${String(scene.index).padStart(3, "0")}.mp4`);
  let lastError;

  for (let attempt = scene.attempts || 0; attempt < MAX_SCENE_ATTEMPTS; attempt += 1) {
    const renderStartedAt = Date.now();
    scene.attempts = attempt + 1;
    scene.status = "queued";
    scene.error = undefined;
    scene.progressMessage = `Attempt ${scene.attempts} of ${MAX_SCENE_ATTEMPTS}`;
    persist(production);
    try {
      if (!scene.promptId) {
        const workflow = createWanWorkflow({
          prompt: scene.prompt,
          referenceImage,
          seed: production.seedBase + scene.index,
          filenamePrefix: `please-see-me/${production.id}/scene_${String(scene.index).padStart(3, "0")}`,
          ...models.models
        });
        validateGraphInputs(workflow, models.nodeInfo);
        const submitted = await submitPrompt(workflow);
        scene.promptId = submitted.prompt_id;
        scene.status = "running";
        scene.startedAt = new Date().toISOString();
        persist(production);
      }

      const video = await waitForScene(production, scene);
      const data = await fetchComfyFile(video.filename, video.subfolder || "", video.type || "output");
      await fs.writeFile(resultFile, data);
      const validation = await validateVideo(resultFile, {
        minDuration: SCENE_SECONDS - 0.3,
        width: 832,
        height: 480
      });
      if (validation.duration > SCENE_SECONDS + 0.5) {
        throw new Error(`Scene ${scene.index} is longer than the validated 5.04-second workflow`);
      }
      const lastFrameFile = `${production.id}-scene-${String(scene.index).padStart(3, "0")}-last.png`;
      await extractLastFrame(resultFile, dataPath("uploads", lastFrameFile));
      scene.status = "completed";
      scene.outputFile = path.basename(resultFile);
      scene.lastFrameFile = lastFrameFile;
      scene.validation = validation;
      scene.renderSeconds = (Date.now() - renderStartedAt) / 1000;
      scene.completedAt = new Date().toISOString();
      scene.progressMessage = "Scene rendered and validated";
      scene.promptId = null;
      production.completedScenes = production.scenes.filter((item) => item.status === "completed").length;
      persist(production);
      return resultFile;
    } catch (error) {
      lastError = error;
      scene.error = error.message;
      scene.promptId = null;
      scene.status = attempt + 1 < MAX_SCENE_ATTEMPTS ? "retrying" : "failed";
      persist(production);
      if (attempt + 1 < MAX_SCENE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 3000)));
      }
    }
  }

  throw new Error(`Scene ${scene.index} failed after ${MAX_SCENE_ATTEMPTS} attempts: ${lastError?.message || "unknown error"}`);
}

async function bootstrapPod(podId) {
  const script = await readFile(new URL("../scripts/bootstrap-comfy.py", import.meta.url), "utf8");
  const env = {
    PSM_MODELS_DIR: process.env.PSM_MODELS_DIR || "/workspace/psm-models",
    COMFYUI_ROOT: process.env.COMFYUI_ROOT || "/opt/comfyui-baked",
    COMFYUI_PYTHON: process.env.COMFYUI_PYTHON || "python3",
    COMFYUI_START_ARGS: process.env.COMFYUI_START_ARGS ||
      JSON.stringify(["main.py", "--listen", "0.0.0.0", "--port", process.env.COMFYUI_PORT || "8188"]),
    COMFYUI_PORT: process.env.COMFYUI_PORT || "8188",
    COMFYUI_BOOTSTRAP_LOG: process.env.COMFYUI_BOOTSTRAP_LOG || "/workspace/comfyui-bootstrap.log"
  };
  const deadline = Date.now() + Number(process.env.COMFY_STARTUP_TIMEOUT_MS || 300000);
  while (Date.now() < deadline) {
    try {
      await executePodCommand(podId, ["python3", "-c", script], env);
      return;
    } catch (error) {
      if (![409, 502, 503].includes(error.status)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(5000, deadline - Date.now())));
    }
  }
  throw new Error("Runpod Pod did not become available for authenticated ComfyUI bootstrap");
}

async function runProduction(id) {
  if (activeProductions.has(id)) return;
  activeProductions.add(id);
  let production = getProduction(id);

  try {
    if (!production || PRODUCTION_TERMINAL_STATES.has(production.status)) return;
    const session = getRunpodSession();
    if (!session || session.productionId !== id) {
      throw new Error("The approved RunPod billing session for this production is missing");
    }
    if (Date.now() >= Date.parse(session.stopAt)) {
      throw new Error("The approved RunPod budget deadline passed before production recovery could resume");
    }

    updateProduction(id, { status: "starting", phase: "starting-pod", error: null });
    const startupStartedAt = Date.now();
    await resumePod(session.podId);
    await bootstrapPod(session.podId);
    const models = await waitForComfyAndModels();
    production = getProduction(id);
    updateProduction(id, {
      status: "running",
      phase: "rendering",
      modelsReady: true,
      startupSeconds: (Date.now() - startupStartedAt) / 1000
    });
    const sceneFiles = [];
    let referencePath = dataPath("uploads", production.referenceFile);
    for (const scene of production.scenes) {
      if (scene.status === "completed" && scene.outputFile) {
        const outputPath = dataPath("results", scene.outputFile);
        if (!scene.lastFrameFile) {
          scene.lastFrameFile = `${production.id}-scene-${String(scene.index).padStart(3, "0")}-last.png`;
          await extractLastFrame(outputPath, dataPath("uploads", scene.lastFrameFile));
          persist(production);
        }
        sceneFiles.push(outputPath);
        referencePath = dataPath("uploads", scene.lastFrameFile);
        continue;
      }
      const referenceImage = await uploadComfyImage(
        `${production.id}-scene-${String(scene.index).padStart(3, "0")}-reference${path.extname(referencePath)}`,
        await fs.readFile(referencePath),
        "image/png"
      );
      const sceneFile = await renderScene(production, scene, referenceImage, models);
      sceneFiles.push(sceneFile);
      referencePath = dataPath("uploads", scene.lastFrameFile);
    }

    production = getProduction(id);
    updateProduction(id, { status: "assembling", phase: "assembling", progressMessage: "Assembling final video and synchronized subtitles" });
    const isPilot = production.mode === "pilot";
    const outputFile = `${production.id}-${isPilot ? "pilot" : "final"}.mp4`;
    const outputPath = dataPath("results", outputFile);
    const subtitles = await assembleProduction({
      inputs: sceneFiles,
      audio: dataPath("uploads", production.songFile),
      output: outputPath,
      lyricsEnglish: production.lyricsEnglish,
      lyricsSpanish: production.lyricsSpanish,
      duration: production.duration,
      lyricTimings: production.lyricTimings
    });
    const validation = await validateVideo(outputPath, {
      minDuration: Math.max(0.9, production.duration - 0.1),
      width: 1920,
      height: 1080
    });
    if (!validation.hasAudio) throw new Error("Final MP4 is missing its song audio track");

    const output = `/api/results/${encodeURIComponent(outputFile)}`;
    updateProduction(id, {
      ...(isPilot
        ? {
            pilotOutputFile: outputFile,
            pilotOutput: output,
            pilotValidation: validation,
            pilotSubtitlesEnglish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesEnglish))}`,
            pilotSubtitlesSpanish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesSpanish))}`
          }
        : {
            outputFile,
            output,
            subtitlesEnglish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesEnglish))}`,
            subtitlesSpanish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesSpanish))}`,
            validation
          }),
      phase: "stopping-pod",
      progressMessage: isPilot
        ? "Pilot preview is ready; stopping the GPU Pod"
        : "Final video is saved; stopping the GPU Pod"
    });
  } catch (error) {
    production = getProduction(id);
    if (production && !PRODUCTION_TERMINAL_STATES.has(production.status)) {
      updateProduction(id, {
        status: "failed",
        phase: "failed",
        error: error.message,
        progressMessage: "Production stopped after an error; see details"
      });
    }
    console.error(`Production ${id} failed: ${error.message}`);
  } finally {
    try {
      const stop = await finishRunpodSession();
      production = getProduction(id);
      if (production && production.phase === "stopping-pod" && stop.stopped && production.mode === "pilot") {
        updateProduction(id, {
          status: "quality-review",
          phase: "quality-review",
          stoppedAt: new Date().toISOString(),
          costUsd: stop.costUsd,
          progressMessage: "Pilot preview is ready for visual quality review"
        });
      } else if (production && production.phase === "stopping-pod" && stop.stopped) {
        updateProduction(id, {
          status: "completed",
          phase: "completed",
          stoppedAt: new Date().toISOString(),
          costUsd: stop.costUsd,
          progressMessage: "Video exported, validated, and GPU Pod stopped"
        });
      } else if (production && production.phase === "stopping-pod" && !stop.stopped) {
        updateProduction(id, {
          status: "failed",
          phase: "failed",
          error: "Final video was saved, but there was no active RunPod session to verify GPU shutdown",
          progressMessage: "GPU shutdown could not be verified"
        });
      }
    } catch (error) {
      production = getProduction(id);
      if (production) {
        updateProduction(id, {
          status: "failed",
          phase: "shutdown-error",
          error: `RunPod shutdown failed: ${error.message}`,
          progressMessage: "GPU shutdown failed; the independent watchdog will retry"
        });
      }
      console.error(`RunPod shutdown failed for production ${id}: ${error.message}`);
    } finally {
      activeProductions.delete(id);
    }
  }
}

function launchProduction(id) {
  setImmediate(() => {
    void runProduction(id);
  });
}

export function approvePilotQuality(id) {
  const production = getProduction(id);
  if (!production || production.status !== "quality-review" || production.mode !== "pilot") {
    throw new Error("A completed pilot must be reviewed before full production");
  }
  const full = createStoryboard({
    id,
    duration: production.songDuration,
    concept: production.concept,
    characterDescription: production.characterDescription,
    lyricsEnglish: production.lyricsEnglish.join("\n"),
    lyricsSpanish: production.lyricsSpanish.join("\n")
  });
  const approvedScenes = new Map(
    production.scenes
      .filter((scene) => scene.status === "completed" && scene.outputFile)
      .map((scene) => [scene.fullSceneIndex, scene])
  );
  production.scenes = full.scenes.map((scene) => {
    const pilot = approvedScenes.get(scene.index);
    if (!pilot) return { ...scene, status: "pending", attempts: 0, promptId: null };
    return {
      ...scene,
      status: "completed",
      attempts: pilot.attempts,
      promptId: null,
      outputFile: pilot.outputFile,
      lastFrameFile: pilot.lastFrameFile,
      renderSeconds: pilot.renderSeconds,
      validation: pilot.validation,
      completedAt: pilot.completedAt,
      progressMessage: "Reused from quality-approved pilot"
    };
  });
  production.mode = "full";
  production.duration = production.songDuration;
  production.totalScenes = full.scenes.length;
  production.completedScenes = production.scenes.filter((scene) => scene.status === "completed").length;
  production.qualityApprovedAt = new Date().toISOString();
  production.status = "prepared";
  production.phase = "prepared";
  production.error = null;
  production.estimate = null;
  production.progressMessage = "Pilot quality approved; review the measured full-production estimate";
  persist(production);
  let estimate = null;
  let estimateError = null;
  try {
    estimate = estimateProduction(production);
    production.estimate = estimate;
    persist(production);
  } catch (error) {
    estimateError = error.message;
  }
  return { production, estimate, estimateError };
}

export async function beginProduction(id) {
  const production = getProduction(id);
  if (!production) throw new Error("Production was not found");
  if (production.status !== "prepared") throw new Error("Production is not ready to start");
  if (process.env.RUNPOD_BILLING_APPROVED !== "true") {
    throw new Error("Paid start is blocked; set RUNPOD_BILLING_APPROVED=true only after explicit approval");
  }
  if (!process.env.RUNPOD_API_KEY) throw new Error("RUNPOD_API_KEY is not configured");
  const podId = process.env.RUNPOD_POD_ID;
  if (!podId) throw new Error("RUNPOD_POD_ID is not configured");
  if (getRunpodSession()) throw new Error("A RunPod billing session is already active");

  const estimate = estimateProduction(production);
  const startedAt = new Date().toISOString();
  const budget = getBudget(Number(process.env.RUNPOD_MAX_BUDGET_USD || 10), getCosts());
  const budgetStopAt = getStopAt(startedAt, budget.remainingUsd, estimate.hourlyRateUsd);
  const stopAt = budgetStopAt;
  const session = {
    podId,
    productionId: id,
    startedAt,
    stopAt,
    hourlyRateUsd: estimate.hourlyRateUsd,
    budgetLimitUsd: estimate.budgetLimitUsd,
    estimatedCostUsd: estimate.estimatedCostUsd
  };
  await scheduleWatchdogSession(session);
  saveRunpodSession(session);
  updateProduction(id, {
    status: "starting",
    phase: "starting-pod",
    approvedAt: startedAt,
    estimate,
    stopAt,
    progressMessage: "Approved; starting the existing Pod and checking ComfyUI"
  });
  launchProduction(id);
  return getProduction(id);
}

export function resumeActiveProductions() {
  const session = getRunpodSession();
  for (const production of getProductions()) {
    if (session?.productionId === production.id) {
      launchProduction(production.id);
    } else if (PRODUCTION_TERMINAL_STATES.has(production.status) || production.status === "prepared") {
      continue;
    } else if (production.phase === "stopping-pod" && production.mode === "pilot" &&
        production.pilotOutputFile && production.pilotValidation) {
      updateProduction(production.id, {
        status: "quality-review",
        phase: "quality-review",
        progressMessage: "Pilot exported and verified stopped before the backend restarted"
      });
    } else if (production.phase === "stopping-pod" && production.outputFile && production.validation) {
      updateProduction(production.id, {
        status: "completed",
        phase: "completed",
        progressMessage: "Video exported and verified stopped before the backend restarted"
      });
    } else {
      updateProduction(production.id, {
        status: "failed",
        phase: "recovery-error",
        error: "The persisted RunPod billing session is missing; start a new approved production to continue",
        progressMessage: "Recovery stopped safely because the billing session could not be verified"
      });
    }
  }
}
