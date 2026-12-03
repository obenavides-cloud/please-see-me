import fs, { readFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import {
  getProduction,
  getProductions,
  getActivePodId,
  getRunpodSession,
  getCosts,
  saveProduction,
  saveRunpodSession
} from "./store.js";
import { getBudget, getStopAt } from "./budget.js";
import { executePodCommand, getPodV2, resumePod, stopPodV2 } from "./runpod.js";
import {
  assertNoRecoveryPodDuplicates,
  estimateRecoveryCandidate,
  isGpuCapacityError,
  MAX_PILOT_BUDGET_USD,
  recoverUnavailablePod,
  verifyRecoveryPlacement
} from "./runpod-recovery.js";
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
const productionStartRequests = new Set();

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

async function waitForComfyAndModels(podId) {
  const timeoutMs = Number(process.env.COMFY_STARTUP_TIMEOUT_MS || 300000);
  const intervalMs = Number(process.env.COMFY_POLL_INTERVAL_MS || 4000);
  const deadline = Date.now() + timeoutMs;
  let lastError = "ComfyUI has not become ready";

  while (Date.now() < deadline) {
    try {
      await getComfyStatus(podId);
      const models = await inspectComfyModels(podId);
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

async function waitForScene(production, scene, podId) {
  const intervalMs = Number(process.env.COMFY_POLL_INTERVAL_MS || 4000);
  while (true) {
    const session = getRunpodSession();
    if (!session) throw new Error("RunPod billing session ended during video generation");
    if (Date.now() >= Date.parse(session.stopAt)) throw new Error("RunPod budget deadline reached during video generation");

    const history = await getHistory(scene.promptId, podId);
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

async function renderScene(production, scene, referenceImage, models, podId) {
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
        const submitted = await submitPrompt(workflow, podId);
        scene.promptId = submitted.prompt_id;
        scene.status = "running";
        scene.startedAt = new Date().toISOString();
        persist(production);
      }

      const video = await waitForScene(production, scene, podId);
      const data = await fetchComfyFile(video.filename, video.subfolder || "", video.type || "output", podId);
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
      scene.gpuTypeId = getRunpodSession()?.gpuTypeId || production.gpuTypeId;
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
  const compressedScript = deflateSync(Buffer.from(script)).toString("base64");
  const commandScript =
    `import base64,zlib;exec(zlib.decompress(base64.b64decode("${compressedScript}")))`;
  if (commandScript.length > 4096) {
    throw new Error("ComfyUI bootstrap script exceeds Runpod's 4096-character command-argument limit");
  }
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
      await executePodCommand(podId, ["python3", "-c", commandScript], env);
      return;
    } catch (error) {
      if (![409, 502, 503].includes(error.status)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(5000, deadline - Date.now())));
    }
  }
  throw new Error("Runpod Pod did not become available for authenticated ComfyUI bootstrap");
}

function startupRetryDelays() {
  const configured = process.env.RUNPOD_STARTUP_RETRY_DELAYS_MS;
  if (!configured) return [2000, 5000];
  const delays = configured.split(",").map(Number);
  if (delays.some((delay) => !Number.isInteger(delay) || delay < 0 || delay > 60000)) {
    throw new Error("RUNPOD_STARTUP_RETRY_DELAYS_MS must be comma-separated delays from 0 to 60000ms");
  }
  return delays.slice(0, 3);
}

async function startPodWithRecovery(production, session) {
  const delays = startupRetryDelays();
  let capacityError;
  const configuredPod = await getPodV2(session.podId);
  const configuredPodRate = Number(configuredPod.cost);
  if (!Number.isFinite(configuredPodRate) || configuredPodRate <= 0 || configuredPodRate > 0.75) {
    throw new Error("The existing Pod's actual price is unknown or exceeds the US$0.75/hour limit");
  }
  const approvedSelection = production.recoverySelection;
  if (approvedSelection) {
    const configuredPodStopped = ["EXITED", "STOPPED"].includes(configuredPod.status);
    if (configuredPodStopped) {
      const refreshedPlan = await estimateRecoveryCandidate({
        production,
        existingPodId: session.podId
      });
      if (!sameApprovedSelection(approvedSelection, refreshedPlan.selection)) {
        throw new Error(
          "Live GPU prices or availability changed after approval; refresh the estimate and approve again before startup"
        );
      }
    } else {
      await assertNoRecoveryPodDuplicates({
        productionId: production.id,
        existingPodId: session.podId
      });
    }
    const matchesSelection = configuredPod.gpu?.id === approvedSelection.gpuId &&
      configuredPod.dataCenterId === approvedSelection.dataCenterId &&
      configuredPodRate <= approvedSelection.hourlyRateUsd &&
      (configuredPod.mounts?.global || []).some((mount) =>
        mount.volumeId === approvedSelection.globalVolumeId &&
        mount.path === approvedSelection.globalMountPath
      );
    if (!matchesSelection) {
        if (!configuredPodStopped) {
          throw new Error("The active Pod does not match the approved GPU selection; refusing to replace it during recovery");
        }
      const recovered = await recoverUnavailablePod({
        production,
        session,
        existingPodId: session.podId,
        approvedSelection
      });
      saveProduction(recovered.production);
      return {
        podId: recovered.pod.id,
        session: recovered.session,
        production: recovered.production
      };
    }
    await assertNoRecoveryPodDuplicates({
      productionId: production.id,
      existingPodId: session.podId
    });
  }
  if (configuredPod.gpu?.id && configuredPod.gpu.id !== session.gpuTypeId) {
    session = { ...session, gpuTypeId: configuredPod.gpu.id };
    saveRunpodSession(session);
  }
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (Date.now() >= Date.parse(session.stopAt)) {
      throw new Error("The approved pilot budget deadline passed during bounded Pod startup retries");
    }
    try {
      await resumePod(session.podId);
      const pod = await getPodV2(session.podId);
      const hourlyRateUsd = Number(pod.cost);
      if (!Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0 || hourlyRateUsd > 0.75) {
        await stopPodV2(session.podId);
        throw new Error("The existing Pod's actual price is unknown or exceeds the US$0.75/hour limit");
      }
      if (pod.gpu?.id && pod.gpu.id !== session.gpuTypeId) {
        session = { ...session, gpuTypeId: pod.gpu.id };
        saveRunpodSession(session);
      }
      return { podId: session.podId, session };
    } catch (error) {
      if (!isGpuCapacityError(error)) throw error;
      capacityError = error;
      const current = await getPodV2(session.podId);
      if (current.status === "RUNNING") return { podId: session.podId, session };
      if (attempt < delays.length) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
    if (configuredPod.status === "RUNNING") return { podId: session.podId, session };
  }

  if (Date.now() >= Date.parse(session.stopAt)) {
    throw new Error("The approved pilot budget deadline passed before alternate GPU recovery could begin");
  }
  const recovered = await recoverUnavailablePod({
    production,
    session,
    existingPodId: session.podId,
    approvedSelection
  });
  saveProduction(recovered.production);
  return {
    podId: recovered.pod.id,
    session: recovered.session,
    production: recovered.production,
    capacityError
  };
}

async function waitForRecoveryPlacement(podId, selection) {
  const timeoutMs = Number(process.env.RUNPOD_RECOVERY_PLACEMENT_TIMEOUT_MS || 60000);
  const intervalMs = Number(process.env.RUNPOD_POLL_INTERVAL_MS || 5000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pod = await getPodV2(podId);
    if (["ERROR", "EXITED", "TERMINATED"].includes(pod.status)) {
      throw new Error(`Recovery Pod entered ${pod.status} before its GPU placement could be verified`);
    }
    if (pod.gpu?.id && pod.gpu.id !== selection.gpuId) {
      throw new Error("RunPod assigned a different GPU than the budget-approved recovery selection");
    }
    if (pod.dataCenterId && pod.dataCenterId !== selection.dataCenterId) {
      throw new Error("RunPod assigned a different data center than the verified global-volume selection");
    }
    if (pod.cudaVersion) {
      verifyRecoveryPlacement(pod, selection);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
  }
  throw new Error(
    `Recovery Pod did not verify its GPU, CUDA version, data center, price and global-volume mount within ${Math.ceil(timeoutMs / 1000)} seconds`
  );
}

async function runProduction(id) {
  if (activeProductions.has(id)) return;
  activeProductions.add(id);
  let production = getProduction(id);
  let startupFailure = false;

  try {
    if (!production || (
      PRODUCTION_TERMINAL_STATES.has(production.status) &&
      !(production.status === "failed" && production.phase === "startup-failed")
    )) return;
    let session = getRunpodSession();
    const scenesDownloaded = production.scenes.length > 0 &&
      production.scenes.every((scene) => scene.status === "completed" && scene.outputFile);
    const recoveringAssembly = scenesDownloaded && ["stopping-pod", "assembling"].includes(production.phase);
    let sceneFiles = [];

    if (recoveringAssembly) {
      if (session && session.productionId !== id) {
        throw new Error("A different production owns the active RunPod billing session");
      }
      const podId = session?.podId || getActivePodId();
      if (!podId) throw new Error("No active RunPod Pod ID is available to verify shutdown during assembly recovery");
      const stop = session
        ? await finishRunpodSession()
        : { ...await stopPodV2(podId), stopped: true };
      if (!stop.stopped || !stop.verified) {
        throw new Error("RunPod shutdown could not be verified before recovering CPU-only video assembly");
      }
      sceneFiles = production.scenes.map((scene) => dataPath("results", scene.outputFile));
      await Promise.all(sceneFiles.map((file) => fs.access(file)));
      production = getProduction(id);
      updateProduction(id, {
        status: "assembling",
        phase: "assembling",
        stoppedAt: new Date().toISOString(),
        ...(stop.costUsd === undefined ? {} : { costUsd: stop.costUsd }),
        progressMessage: "GPU Pod is verified stopped; resuming CPU-only video assembly"
      });
    } else {
      if (!session || session.productionId !== id) {
        throw new Error("The approved RunPod billing session for this production is missing");
      }
      if (Date.now() >= Date.parse(session.stopAt)) {
        throw new Error("The approved RunPod budget deadline passed before production recovery could resume");
      }

      updateProduction(id, { status: "starting", phase: "starting-pod", error: null });
      const startupStartedAt = Date.now();
      startupFailure = true;
      const selectedPod = await startPodWithRecovery(production, session);
      session = selectedPod.session;
      if (selectedPod.production) production = selectedPod.production;
      const activePod = await getPodV2(selectedPod.podId);
      if (!session.gpuTypeId && activePod.gpu?.id) {
        session = { ...session, gpuTypeId: activePod.gpu.id };
        saveRunpodSession(session);
      }
      if (production.recoverySelection) {
        await waitForRecoveryPlacement(selectedPod.podId, production.recoverySelection);
      }
      await bootstrapPod(selectedPod.podId);
      const models = await waitForComfyAndModels(selectedPod.podId);
      startupFailure = false;
      production = getProduction(id);
      updateProduction(id, {
        status: "running",
        phase: "rendering",
        modelsReady: true,
        startupSeconds: (Date.now() - startupStartedAt) / 1000,
        ...(session.gpuTypeId ? { gpuTypeId: session.gpuTypeId } : {})
      });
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
          "image/png",
          selectedPod.podId
        );
        const sceneFile = await renderScene(production, scene, referenceImage, models, selectedPod.podId);
        sceneFiles.push(sceneFile);
        referencePath = dataPath("uploads", scene.lastFrameFile);
      }

      production = getProduction(id);
      updateProduction(id, {
        status: "stopping",
        phase: "stopping-pod",
        progressMessage: "All generated scenes are saved; stopping the GPU Pod before CPU assembly"
      });
      const stop = await finishRunpodSession();
      if (!stop.stopped || !stop.verified) {
        throw new Error("RunPod shutdown could not be verified before CPU-only video assembly");
      }

      production = getProduction(id);
      updateProduction(id, {
        status: "assembling",
        phase: "assembling",
        stoppedAt: new Date().toISOString(),
        costUsd: stop.costUsd,
        progressMessage: "GPU Pod is verified stopped; assembling final video and synchronized subtitles"
      });
    }
    production = getProduction(id);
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
            status: "quality-review",
            pilotOutputFile: outputFile,
            pilotOutput: output,
            pilotValidation: validation,
            pilotSubtitlesEnglish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesEnglish))}`,
            pilotSubtitlesSpanish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesSpanish))}`
          }
        : {
            status: "completed",
            outputFile,
            output,
            subtitlesEnglish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesEnglish))}`,
            subtitlesSpanish: `/api/results/${encodeURIComponent(path.basename(subtitles.subtitlesSpanish))}`,
            validation
          }),
      phase: isPilot ? "quality-review" : "completed",
      progressMessage: isPilot
        ? "Pilot preview is ready for visual quality review"
        : "Video exported, validated, and GPU Pod stopped"
    });
  } catch (error) {
    production = getProduction(id);
    if (production && !PRODUCTION_TERMINAL_STATES.has(production.status)) {
      updateProduction(id, {
        status: "failed",
        phase: startupFailure ? "startup-failed" : "failed",
        error: error.message,
        progressMessage: startupFailure
          ? "GPU startup failed safely; the existing uploads and four-scene pilot are preserved for retry"
          : "Production stopped after an error; see details"
      });
    }
    console.error(`Production ${id} failed: ${error.message}`);
  } finally {
    try {
      if (getRunpodSession()?.productionId === id) await finishRunpodSession();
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

function sameApprovedSelection(approved, current) {
  return approved?.gpuId === current.gpuId &&
    approved?.dataCenterId === current.dataCenterId &&
    approved?.gpuName === current.gpuName &&
    Number(approved?.vramGb) === current.vramGb &&
    approved?.gpuAvailability === current.gpuAvailability &&
    approved?.availability === current.availability &&
    approved?.performanceBasis === current.performanceBasis &&
    approved?.globalVolumeId === current.globalVolumeId &&
    approved?.globalMountPath === current.globalMountPath &&
    JSON.stringify(approved?.availableCudaVersions) === JSON.stringify(current.availableCudaVersions) &&
    Math.abs(Number(approved.secondsPerScene) - current.secondsPerScene) < 1e-9 &&
    Math.abs(Number(approved.startupSeconds) - current.startupSeconds) < 1e-9 &&
    Math.abs(Number(approved.estimatedGpuSeconds) - current.estimatedGpuSeconds) < 1e-9 &&
    Number.isFinite(Number(approved.hourlyRateUsd)) &&
    Number.isFinite(Number(approved.estimatedProductionCostUsd)) &&
    Number(approved.budgetLimitUsd) === current.budgetLimitUsd &&
    Math.abs(Number(approved.spentUsd) - current.spentUsd) < 1e-9 &&
    Math.abs(Number(approved.remainingUsd) - current.remainingUsd) < 1e-9 &&
    Math.abs(Number(approved.hourlyRateUsd) - current.hourlyRateUsd) < 1e-9 &&
    Math.abs(Number(approved.estimatedProductionCostUsd) - current.estimatedProductionCostUsd) < 1e-9;
}

export async function beginProduction(id, approvedSelection) {
  if (productionStartRequests.has(id)) {
    throw new Error("A production start request is already being verified");
  }
  productionStartRequests.add(id);
  try {
    return await beginProductionOnce(id, approvedSelection);
  } finally {
    productionStartRequests.delete(id);
  }
}

async function beginProductionOnce(id, approvedSelection) {
  const production = getProduction(id);
  if (!production) throw new Error("Production was not found");
  const retryableCapacityFailure = production.status === "failed" &&
    production.scenes?.length === 4 &&
    production.scenes.every((scene) => scene.status === "pending") &&
    /not enough free gpu|insufficient.*gpu|no available.*gpu|host machine/i.test(production.error || "");
  const retryableStartupFailure = production.status === "failed" &&
    production.phase === "startup-failed";
  if (production.status !== "prepared" && !retryableStartupFailure && !retryableCapacityFailure) {
    throw new Error("Production is not ready to start; only a prepared pilot or startup-only failed pilot can be retried");
  }
  if (process.env.RUNPOD_APPROVAL_SCOPE === "pilot" && production.mode !== "pilot") {
    throw new Error("Billing approval is limited to the four-scene pilot");
  }
  if (process.env.RUNPOD_BILLING_APPROVED !== "true") {
    throw new Error("Paid start is blocked; set RUNPOD_BILLING_APPROVED=true only after explicit approval");
  }
  if (!process.env.RUNPOD_API_KEY) throw new Error("RUNPOD_API_KEY is not configured");
  const podId = getActivePodId();
  if (!podId) throw new Error("No active RunPod Pod ID is configured");
  if (getRunpodSession()) throw new Error("A RunPod billing session is already active");

  if (production.mode !== "pilot" || production.scenes?.length !== 4) {
    throw new Error("Only the saved four-scene pilot can use the live GPU approval flow");
  }
  const { selection, estimate } = await estimateRecoveryCandidate({
    production,
    existingPodId: podId
  });
  if (!sameApprovedSelection(approvedSelection, selection)) {
    throw new Error("Live GPU prices or availability changed; refresh the estimate and approve the current selection");
  }
  const startedAt = new Date().toISOString();
  const maxBudgetUsd = Math.min(
    Number(process.env.RUNPOD_MAX_BUDGET_USD || MAX_PILOT_BUDGET_USD),
    MAX_PILOT_BUDGET_USD
  );
  const budget = getBudget(maxBudgetUsd, getCosts());
  if (estimate.estimatedCostUsd > budget.remainingUsd) {
    throw new Error("The current GPU estimate exceeds the remaining US$2 pilot budget");
  }
  const stopAt = getStopAt(startedAt, budget.remainingUsd, estimate.hourlyRateUsd);
  const session = {
    podId,
    productionId: id,
    startedAt,
    stopAt,
    gpuTypeId: selection.gpuId,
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
    recoverySelection: selection,
    stopAt,
    error: null,
    progressMessage: retryableStartupFailure || retryableCapacityFailure
      ? "Approved retry; starting the lowest-cost compatible GPU with live stock, then checking ComfyUI"
      : "Approved; starting the lowest-cost compatible GPU with live stock, then checking ComfyUI"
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
    } else if (["stopping-pod", "assembling"].includes(production.phase) &&
        production.scenes?.length > 0 &&
        production.scenes.every((scene) => scene.status === "completed" && scene.outputFile)) {
      launchProduction(production.id);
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
