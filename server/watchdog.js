import crypto from "node:crypto";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPodV2, stopPodV2 } from "./runpod.js";

function dataFile() {
  return path.resolve(process.env.WATCHDOG_DATA_FILE || "watchdog-data/session.json");
}

function readSession() {
  try {
    return JSON.parse(fs.readFileSync(dataFile(), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function saveSession(session) {
  const file = dataFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (session === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(session)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function authorized(req) {
  const expected = process.env.RUNPOD_WATCHDOG_TOKEN || "";
  const actual = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return Boolean(expected) && expectedBytes.length === actualBytes.length &&
    crypto.timingSafeEqual(expectedBytes, actualBytes);
}

export async function checkWatchdogSession(now = Date.now()) {
  const session = readSession();
  if (!session) return { stopped: false, reason: "no-scheduled-session" };
  const pod = await getPodV2(session.podId);
  if (["EXITED", "STOPPED"].includes(pod.status)) {
    saveSession(null);
    return { stopped: true, reason: "already-stopped" };
  }
  if (now < Date.parse(session.stopAt)) {
    return { stopped: false, stopAt: session.stopAt };
  }
  const result = await stopPodV2(session.podId);
  saveSession(null);
  return { ...result, stopped: true };
}

export function createWatchdogApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));
  app.use((req, res, next) => {
    if (!authorized(req)) return res.status(403).json({ error: "Invalid watchdog token" });
    next();
  });
  app.get("/health", async (_req, res) => {
    const configured = Boolean(
      process.env.RUNPOD_API_KEY &&
      process.env.RUNPOD_POD_ID &&
      process.env.RUNPOD_WATCHDOG_TOKEN
    );
    try {
      if (!configured) throw new Error("Runpod credentials are not configured");
      fs.mkdirSync(path.dirname(dataFile()), { recursive: true });
      await getPodV2(process.env.RUNPOD_POD_ID);
      res.json({
        ready: true,
        directRunpodStop: true,
        persistentSessions: true,
        instanceId: process.env.WATCHDOG_INSTANCE_ID || osHostname()
      });
    } catch (error) {
      res.status(503).json({ ready: false, error: error.message });
    }
  });
  app.post("/sessions", (req, res) => {
    const { sessionId, podId, stopAt } = req.body || {};
    if (!sessionId || !podId || !Number.isFinite(Date.parse(stopAt))) {
      return res.status(400).json({ error: "sessionId, podId, and a valid stopAt are required" });
    }
    if (podId !== process.env.RUNPOD_POD_ID) {
      return res.status(403).json({ error: "Scheduled Pod does not match the watchdog's configured Pod" });
    }
    const previous = readSession();
    if (previous && previous.sessionId !== sessionId) {
      return res.status(409).json({ error: "Another Runpod shutdown schedule is active" });
    }
    saveSession({ sessionId, podId, stopAt });
    res.status(201).json({ scheduled: true, sessionId });
  });
  return app;
}

function osHostname() {
  return `${process.env.HOSTNAME || "watchdog"}-${process.pid}`;
}

export function startWatchdog() {
  const app = createWatchdogApp();
  const server = app.listen(Number(process.env.WATCHDOG_PORT || 3001), () => {
    console.log("Independent Runpod watchdog is listening");
  });
  let checking = false;
  const interval = setInterval(() => {
    if (checking) return;
    checking = true;
    checkWatchdogSession()
      .catch((error) => {
        console.error(`Independent Runpod watchdog check failed: ${error.message}`);
      })
      .finally(() => { checking = false; });
  }, Number(process.env.WATCHDOG_INTERVAL_MS || 5000));
  interval.unref();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startWatchdog();
}
