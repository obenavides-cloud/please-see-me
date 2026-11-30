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
    if (req.body?.approved !== true) return res.status(400).json({ error: "Explicit approval is required" });
    const podId = process.env.RUNPOD_POD_ID;
    if (!podId) return res.status(400).json({ error: "RUNPOD_POD_ID is required" });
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
    const podId = process.env.RUNPOD_POD_ID;
    if (!podId) return res.status(400).json({ error: "RUNPOD_POD_ID is required" });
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
    const tempSong = dataPath("uploads", `${id}-song.upload`);
    const tempReference = dataPath("uploads", `${id}-reference.upload`);
    try {
      await fs.mkdir(dataPath("uploads", "."), { recursive: true });
      await fs.writeFile(tempSong, song.buffer);
      const probe = await probeVideo(tempSong);
      const duration = Number(probe.format?.duration || 0);
      if (!probe.streams?.some((stream) => stream.codec_type === "audio")) {
        throw new Error("Uploaded song does not contain an audio stream");
      }
      if (!Number.isFinite(duration) || duration < 1 || duration > 900) {
        throw new Error("Song duration must be between 1 second and 15 minutes");
      }

      const storyboard = createPilotStoryboard({
        id,
        duration,
        concept: req.body?.concept,
        characterDescription: req.body?.characterDescription,
        lyricsEnglish: req.body?.lyricsEnglish,
        lyricsSpanish: req.body?.lyricsSpanish
      });
      const lyricsEnglish = String(req.body.lyricsEnglish).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const lyricsSpanish = String(req.body.lyricsSpanish).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const lyricTimings = await alignBilingualLyrics({
        audio: tempSong,
        english: lyricsEnglish,
        spanish: lyricsSpanish,
        duration
      });
      await fs.writeFile(tempReference, reference.buffer);
      await validateImage(tempReference);
      await fs.rename(tempSong, dataPath("uploads", songFile));
      await fs.rename(tempReference, dataPath("uploads", referenceFile));

      const production = {
        id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "prepared",
        phase: "prepared",
        duration,
        concept: String(req.body.concept).trim(),
        characterDescription: String(req.body.characterDescription || "").trim(),
        mode: "pilot",
        songDuration: duration,
        duration: Math.min(duration, SCENE_SECONDS * 4),
        lyricsEnglish,
        lyricsSpanish,
        lyricTimings,
        songFile,
        songMimeType: song.mimetype,
        referenceFile,
        referenceMimeType: reference.mimetype,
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
      };
      saveProduction(production);
      let estimate = null;
      let estimateError = null;
      try {
        estimate = estimateProduction(production);
      } catch (error) {
        estimateError = error.message;
      }
      res.status(201).json({ production: publicProduction(production), estimate, estimateError });
    } catch (error) {
      await Promise.all([
        fs.unlink(tempSong).catch(() => {}),
        fs.unlink(tempReference).catch(() => {}),
        fs.unlink(dataPath("uploads", songFile)).catch(() => {}),
        fs.unlink(dataPath("uploads", referenceFile)).catch(() => {})
      ]);
      res.status(422).json({ error: error.message });
    }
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
      const production = await beginProduction(req.params.id);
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
    res.status(201).json(addCost({ seconds, costUsd, podId: process.env.RUNPOD_POD_ID || null }));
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
