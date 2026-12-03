import crypto from "node:crypto";
import express from "express";
import helmet from "helmet";
import multer from "multer";
import path from "node:path";
import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { publicConfig } from "./config.js";
import { getPods, resumePod, stopPod } from "./runpod.js";
import { getComfyStatus, submitPrompt, getHistory, fetchComfyFile } from "./comfy.js";
import {
  getJobs,
  saveJobs,
  getCosts,
  addCost,
  getActivePodId,
  getRunpodSession,
  saveRunpodSession,
  getProductions,
  getProduction,
  saveProduction
} from "./store.js";
import { probeVideo, concatVideos, normalizeVideo, validateImage, validateVideo } from "./video.js";
import { DEFAULT_MAX_BUDGET_USD, getBudget, getStopAt } from "./budget.js";
import { createPilotStoryboard, SCENE_SECONDS } from "./production.js";
import { approvePilotQuality, beginProduction, estimateProduction, resumeActiveProductions } from "./production-runner.js";
import { estimateRecoveryCandidate } from "./runpod-recovery.js";
import { finishRunpodSession, stopRunpodSessionIfDue } from "./runpod-session.js";
import { scheduleWatchdogSession } from "./watchdog-client.js";
import { alignBilingualLyrics } from "./lyrics.js";

const port = Number(process.env.PORT || 3000);
const audioTypes = new Map([
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/aac", "aac"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/flac", "flac"],
  ["audio/ogg", "ogg"],
  ["audio/webm", "webm"]
]);
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 2 }
});

function dataPath(directory, filename) {
  return path.resolve(process.env.DATA_DIR || "data", directory, filename);
}

function publicProduction(production) {
  if (!production) return null;
  const {
    songFile: _songFile,
    referenceFile: _referenceFile,
    referenceMimeType: _referenceMimeType,
    seedBase: _seedBase,
    lyricTimings: _lyricTimings,
    ...publicData
  } = production;
  return publicData;
}

const preparationTasks = new Set();

function updatePreparation(id, updates) {
  const production = getProduction(id);
  if (!production || production.status !== "preparing") return production;
  return saveProduction({
    ...production,
    ...updates,
    updatedAt: new Date().toISOString()
  });
}

async function prepareProduction(id) {
  try {
    let production = getProduction(id);
    if (!production || production.status !== "preparing") return;

    updatePreparation(id, {
      phase: "validating",
      progressMessage: "Checking the uploaded song and reference image..."
    });
    const songPath = dataPath("uploads", production.songFile);
    const referencePath = dataPath("uploads", production.referenceFile);
    const probe = await probeVideo(songPath);
    const duration = Number(probe.format?.duration || 0);
    if (!probe.streams?.some((stream) => stream.codec_type === "audio")) {
      throw new Error("Uploaded song does not contain an audio stream");
    }
    if (!Number.isFinite(duration) || duration < 1 || duration > 900) {
      throw new Error("Song duration must be between 1 second and 15 minutes");
    }
    await validateImage(referencePath);

    const storyboard = createPilotStoryboard({
      id,
      duration,
      concept: production.concept,
      characterDescription: production.characterDescription,
      lyricsEnglish: production.lyricsEnglish,
      lyricsSpanish: production.lyricsSpanish
    });
    updatePreparation(id, {
      phase: "aligning-lyrics",
      songDuration: duration,
      progressMessage: "Aligning bilingual lyrics with local WhisperX; this may take several minutes..."
    });
    const lyricTimings = await alignBilingualLyrics({
      audio: songPath,
      english: production.lyricsEnglish,
      spanish: production.lyricsSpanish,
      duration
    });

    production = getProduction(id);
    if (!production || production.status !== "preparing") return;
    saveProduction({
      ...production,
      status: "prepared",
      phase: "prepared",
      updatedAt: new Date().toISOString(),
      duration: Math.min(duration, SCENE_SECONDS * 4),
      songDuration: duration,
      lyricTimings,
      seedBase: storyboard.seedBase,
      scenes: storyboard.scenes.map((scene) => ({
        ...scene,
        status: "pending",
        attempts: 0,
        promptId: null
      })),
      completedScenes: 0,
      totalScenes: storyboard.scenes.length,
      progressMessage: "Four-scene quality pilot prepared; review the cost estimate before starting"
    });
    console.info(`Production preparation ${id} completed`);
  } catch (error) {
    const current = getProduction(id);
    if (current?.status === "preparing") {
      saveProduction({
        ...current,
        status: "failed",
        phase: "preparation-failed",
        error: error.message,
        progressMessage: error.message,
        updatedAt: new Date().toISOString()
      });
    }
    console.error(`Production preparation ${id} failed: ${error.message}`);
  }
}

function schedulePreparation(id) {
  if (preparationTasks.has(id)) return;
  preparationTasks.add(id);
  setImmediate(() => {
    prepareProduction(id)
      .catch((error) => console.error(`Production preparation ${id} could not be recorded: ${error.message}`))
      .finally(() => preparationTasks.delete(id));
  });
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json({ limit: "5mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, ...publicConfig() });
  });

  app.get("/api/runpod/pods", async (_req, res) => {
    try {
      res.json(await getPods());
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  app.post("/api/runpod/start", async (req, res) => {
    if (process.env.RUNPOD_BILLING_APPROVED !== "true") {
      return res.status(403).json({ error: "Paid start blocked: set RUNPOD_BILLING_APPROVED=true only after explicit approval" });
    }
    if (process.env.RUNPOD_APPROVAL_SCOPE === "pilot") {
      return res.status(403).json({ error: "Manual Pod starts are disabled; billing approval is limited to the four-scene pilot" });
    }
    if (req.body?.approved !== true) return res.status(400).json({ error: "Explicit approval is required" });
    const podId = getActivePodId();
    if (!podId) return res.status(400).json({ error: "No active RunPod Pod ID is configured" });
    if (getRunpodSession()) return res.status(409).json({ error: "A RunPod billing session is already active" });

    const hourlyRateUsd = Number(process.env.RUNPOD_GPU_RATE_USD || 0);
    const startedAt = new Date().toISOString();
    let budget;
    let stopAt;
    try {
      budget = getBudget(Number(process.env.RUNPOD_MAX_BUDGET_USD || DEFAULT_MAX_BUDGET_USD), getCosts());
      stopAt = getStopAt(startedAt, budget.remainingUsd, hourlyRateUsd);
    } catch (error) {
      return res.status(403).json({ error: error.message });
    }

    const session = {
      podId,
      productionId: `manual-${crypto.randomUUID()}`,
      startedAt,
      stopAt,
      hourlyRateUsd,
      budgetLimitUsd: budget.maxBudgetUsd
    };
    try {
      await scheduleWatchdogSession(session);
      saveRunpodSession(session);
      const pod = await resumePod(podId);
      res.json({ ...pod, autoStopAt: stopAt, budgetLimitUsd: budget.maxBudgetUsd });
    } catch (error) {
      if (getRunpodSession()) {
        saveRunpodSession({ ...session, stopAt: new Date().toISOString(), lastStartError: error.message });
        try {
          await finishRunpodSession();
        } catch (stopError) {
          console.error(`Runpod cleanup after failed start also failed: ${stopError.message}`);
        }
      }
      res.status(502).json({ error: error.message, autoStopRetryScheduled: Boolean(getRunpodSession()) });
    }
  });

  app.post("/api/runpod/stop", async (req, res) => {
    const podId = getActivePodId();
    if (!podId) return res.status(400).json({ error: "No active RunPod Pod ID is configured" });
    if (req.body?.podId && req.body.podId !== podId) {
      return res.status(400).json({ error: "Only the configured RunPod Pod can be stopped" });
    }
    try {
      const session = getRunpodSession();
      if (session && session.podId === podId) {
        return res.json(await finishRunpodSession());
      }
      res.json(await stopPod(podId));
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  app.get("/api/comfy/status", async (_req, res) => {
    try {
      res.json(await getComfyStatus());
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  app.get("/api/jobs", (_req, res) => res.json(getJobs()));

  app.post("/api/jobs", async (req, res) => {
    const { name, prompt, workflow } = req.body || {};
    if (!name || !prompt || typeof workflow !== "object") {
      return res.status(400).json({ error: "name, prompt, and workflow are required" });
    }
    try {
      const result = await submitPrompt(workflow);
      const job = {
        id: crypto.randomUUID(),
        promptId: result.prompt_id,
        name,
        prompt,
        status: "queued",
        createdAt: new Date().toISOString(),
        costUsd: 0
      };
      const jobs = getJobs();
      jobs.unshift(job);
      saveJobs(jobs);
      res.status(202).json(job);
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  app.post("/api/jobs/:id/poll", async (req, res) => {
    const jobs = getJobs();
    const job = jobs.find((item) => item.id === req.params.id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    try {
      const history = await getHistory(job.promptId);
      const entry = history[job.promptId];
      if (!entry) return res.json(job);
      const outputs = entry.outputs || {};
      const outputFiles = Object.values(outputs).flatMap((node) => [
        ...(node.images || []),
        ...(node.videos || []),
        ...(node.gifs || [])
      ]);
      const videos = outputFiles.filter((file) => /\.(mp4|mov|webm)$/i.test(file.filename));
      if (videos.length) {
        const video = videos[0];
        const data = await fetchComfyFile(video.filename, video.subfolder || "", video.type || "output");
        const fileName = `${job.id}.mp4`;
        const filePath = dataPath("results", fileName);
        const nativePath = dataPath("results", `${job.id}-native${path.extname(video.filename)}`);
        await fs.writeFile(nativePath, data);
        let validation;
        try {
          validation = await normalizeVideo(nativePath, filePath);
        } finally {
          await fs.unlink(nativePath).catch(() => {});
        }
        job.status = "completed";
        job.output = `/api/results/${encodeURIComponent(fileName)}`;
        job.validation = validation;
        job.completedAt = new Date().toISOString();
      } else {
        job.status = entry.status?.status_str === "error" || entry.status?.completed ? "failed" : "running";
        job.error = entry.status?.messages?.find((message) => message[0] === "execution_error")?.[1]?.exception_message ||
          (job.status === "failed" ? "No video output returned by workflow" : undefined);
      }
      saveJobs(jobs);
      res.json(job);
    } catch (error) {
      job.status = "failed";
      job.error = error.message;
      saveJobs(jobs);
      res.status(422).json(job);
    }
  });

  app.post("/api/production/prepare", upload.fields([
    { name: "song", maxCount: 1 },
    { name: "reference", maxCount: 1 }
  ]), async (req, res) => {
    const song = req.files?.song?.[0];
    const reference = req.files?.reference?.[0];
    if (!song || !reference) return res.status(400).json({ error: "Upload both a song and a reference image" });
    const songExtension = audioTypes.get(song.mimetype);
    if (!songExtension) return res.status(415).json({ error: "Song must be MP3, M4A, AAC, WAV, FLAC, OGG, or WebM audio" });
    if (!imageTypes.has(reference.mimetype)) {
      return res.status(415).json({ error: "Reference image must be JPEG, PNG, or WebP" });
    }
    if (reference.size > 15 * 1024 * 1024) {
      return res.status(413).json({ error: "Reference image must be 15 MB or smaller" });
    }

    const id = crypto.randomUUID();
    const songFile = `${id}-song.${songExtension}`;
    const referenceExtension = reference.mimetype === "image/jpeg" ? "jpg" : reference.mimetype.slice("image/".length);
    const referenceFile = `${id}-reference.${referenceExtension}`;
    try {
      await fs.mkdir(dataPath("uploads", "."), { recursive: true });
      await Promise.all([
        fs.writeFile(dataPath("uploads", songFile), song.buffer),
        fs.writeFile(dataPath("uploads", referenceFile), reference.buffer)
      ]);
      const production = {
        id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "preparing",
        phase: "upload-saved",
        duration: 0,
        songDuration: 0,
        concept: String(req.body?.concept || "").trim(),
        characterDescription: String(req.body?.characterDescription || "").trim(),
        mode: "pilot",
        lyricsEnglish: String(req.body?.lyricsEnglish || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        lyricsSpanish: String(req.body?.lyricsSpanish || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        songFile,
        songMimeType: song.mimetype,
        referenceFile,
        referenceMimeType: reference.mimetype,
        scenes: [],
        completedScenes: 0,
        totalScenes: 0,
        progressMessage: "Upload saved; checking the audio and reference image..."
      };
      saveProduction(production);
      console.info(`Production preparation ${id} accepted`);
      res.status(202).json({ preparationId: id, status: "preparing" });
      schedulePreparation(id);
    } catch (error) {
      res.status(422).json({ error: error.message });
    }
  });

  app.get("/api/production/preparation/:id", (req, res) => {
    const production = getProduction(req.params.id);
    if (!production) return res.status(404).json({ error: "Production preparation not found" });
    if (production.status === "preparing" && !preparationTasks.has(production.id)) {
      schedulePreparation(production.id);
    }
    let estimate = null;
    let estimateError = null;
    if (production.status === "prepared") {
      try {
        estimate = estimateProduction(production);
      } catch (error) {
        estimateError = error.message;
      }
    }
    res.json({
      status: production.status,
      phase: production.phase,
      message: production.progressMessage,
      error: production.error,
      production: production.status === "prepared" ? publicProduction(production) : undefined,
      estimate,
      estimateError
    });
  });

  app.get("/api/productions", (_req, res) => {
    res.json(getProductions().map(publicProduction));
  });

  app.get("/api/production/:id", (req, res) => {
    const production = getProduction(req.params.id);
    if (!production) return res.status(404).json({ error: "Production not found" });
    let estimate = production.estimate || null;
    let estimateError = null;
    if (!estimate && production.status === "prepared") {
      try {
        estimate = estimateProduction(production);
      } catch (error) {
        estimateError = error.message;
      }
    }
    res.json({ production: publicProduction(production), estimate, estimateError });
  });

  app.get("/api/production/:id/recovery-estimate", async (req, res) => {
    const production = getProduction(req.params.id);
    if (!production) return res.status(404).json({ error: "Production not found" });
    const retryableCapacityFailure = production.status === "failed" &&
      production.scenes?.length === 4 &&
      production.scenes.every((scene) => scene.status === "pending") &&
      /not enough free gpu|insufficient.*gpu|no available.*gpu|host machine/i.test(production.error || "");
    const retryableStartupFailure = production.status === "failed" &&
      production.phase === "startup-failed";
    if (
      production.mode !== "pilot" ||
      production.scenes?.length !== 4 ||
      (production.status !== "prepared" && !retryableStartupFailure && !retryableCapacityFailure)
    ) {
      return res.status(409).json({ error: "Only a prepared or startup-failed four-scene pilot can be estimated for retry" });
    }
    if (getRunpodSession()) {
      return res.status(409).json({ error: "A RunPod billing session is already active" });
    }
    const podId = getActivePodId();
    if (!podId) return res.status(409).json({ error: "No active RunPod Pod ID is configured" });
    try {
      const result = await estimateRecoveryCandidate({ production, existingPodId: podId });
      res.json(result);
    } catch (error) {
      res.status(409).json({ error: error.message });
    }
  });

  app.post("/api/production/:id/approve-quality", (req, res) => {
    if (req.body?.qualityApproved !== true) {
      return res.status(400).json({ error: "Explicit pilot quality approval is required" });
    }
    try {
      const result = approvePilotQuality(req.params.id);
      res.json({
        production: publicProduction(result.production),
        estimate: result.estimate,
        estimateError: result.estimateError
      });
    } catch (error) {
      res.status(409).json({ error: error.message });
    }
  });

  app.post("/api/production/:id/start", async (req, res) => {
    if (req.body?.approved !== true) {
      return res.status(400).json({ error: "Explicit budget approval is required" });
    }
    try {
      const production = await beginProduction(req.params.id, req.body.selection);
      res.status(202).json({ production: publicProduction(production) });
    } catch (error) {
      res.status(409).json({ error: error.message });
    }
  });

  app.post("/api/production/merge", async (req, res) => {
    const ids = Array.isArray(req.body?.jobIds) ? req.body.jobIds : [];
    const jobs = getJobs();
    const selected = ids.map((id) => jobs.find((job) => job.id === id)).filter(Boolean);
    if (
      new Set(ids).size !== 4 ||
      selected.length !== 4 ||
      !selected[0]?.batchId ||
      selected.some((job, index) => job.batchId !== selected[0].batchId || job.name !== `Escena ${index + 1}`)
    ) {
      return res.status(400).json({ error: "Exactly four completed scene clips from the same batch are required" });
    }
    const files = [];
    try {
      for (const job of selected) {
        if (job.status !== "completed" || !job.output) throw new Error(`Scene ${job.name} is not completed`);
        const fileName = path.basename(job.output);
        const file = dataPath("results", fileName);
        const validation = await validateVideo(file, { minDuration: 4.8, width: 1920, height: 1080 });
        if (validation.duration > 5.5) throw new Error(`Scene ${job.name} exceeds 5.5 seconds`);
        files.push(file);
      }
      const outputName = `please-see-me-pilot-${Date.now()}.mp4`;
      const output = dataPath("results", outputName);
      await concatVideos(files, output);
      const validation = await validateVideo(output, { minDuration: 19.8, width: 1920, height: 1080 });
      res.status(201).json({ output: `/api/results/${outputName}`, validation });
    } catch (error) {
      res.status(422).json({ error: error.message });
    }
  });

  app.get("/api/results/:fileName", async (req, res) => {
    const fileName = path.basename(req.params.fileName);
    const file = dataPath("results", fileName);
    try {
      await fs.access(file);
      res.download(file);
    } catch (error) {
      if (error.code === "ENOENT") return res.status(404).json({ error: "File not found" });
      res.status(500).json({ error: `Could not read the requested result: ${error.message}` });
    }
  });

  app.get("/api/costs", (_req, res) => {
    res.json(getCosts());
  });

  app.post("/api/costs", (req, res) => {
    const seconds = Number(req.body?.seconds);
    if (!Number.isFinite(seconds) || seconds < 0) return res.status(400).json({ error: "seconds must be non-negative" });
    const costUsd = seconds / 3600 * Number(process.env.RUNPOD_GPU_RATE_USD || 0);
    res.status(201).json(addCost({ seconds, costUsd, podId: getActivePodId() }));
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found" }));
  app.use(express.static(path.resolve("public")));
  app.get("*splat", (_req, res) => res.sendFile(path.resolve("public/index.html")));
  app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({ error: error.message });
    }
    console.error(`Unhandled request error: ${error.message}`);
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}

export function startServer() {
  const app = createApp();
  for (const production of getProductions()) {
    if (production.status === "preparing") schedulePreparation(production.id);
  }
  const server = app.listen(port, () => {
    console.log(`Please See Me Studio listening on http://localhost:${port}`);
  });
  const watchdog = setInterval(() => {
    stopRunpodSessionIfDue().catch((error) => {
      console.error(`RunPod auto-stop check failed: ${error.message}`);
    });
  }, 15000);
  watchdog.unref();
  resumeActiveProductions();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer();
}
