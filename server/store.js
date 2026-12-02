import fs from "node:fs";
import path from "node:path";

function dataDir() {
  const directory = path.resolve(process.env.DATA_DIR || "data");
  fs.mkdirSync(path.join(directory, "results"), { recursive: true });
  fs.mkdirSync(path.join(directory, "uploads"), { recursive: true });
  return directory;
}

function readJson(name, fallback) {
  const file = path.join(dataDir(), name);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(name, value) {
  const file = path.join(dataDir(), name);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

export function getJobs() {
  return readJson("jobs.json", []);
}

export function saveJobs(jobs) {
  writeJson("jobs.json", jobs);
}

export function getProductions() {
  return readJson("productions.json", []);
}

export function getProduction(id) {
  return getProductions().find((production) => production.id === id);
}

export function saveProduction(production) {
  const productions = getProductions();
  const index = productions.findIndex((item) => item.id === production.id);
  if (index === -1) productions.unshift(production);
  else productions[index] = production;
  writeJson("productions.json", productions);
  return production;
}

export function getCosts() {
  return readJson("costs.json", []);
}

export function addCost(entry) {
  const costs = getCosts();
  costs.push({ ...entry, timestamp: new Date().toISOString() });
  writeJson("costs.json", costs);
  return costs;
}

export function getRunpodSession() {
  return readJson("runpod-session.json", null);
}

export function saveRunpodSession(session) {
  const file = path.join(dataDir(), "runpod-session.json");
  if (session === null) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  writeJson("runpod-session.json", session);
}

export function getActivePodId() {
  return readJson("active-pod.json", null)?.podId || process.env.RUNPOD_POD_ID || null;
}

export function saveActivePodId(podId) {
  if (typeof podId !== "string" || !podId) {
    throw new Error("An active RunPod Pod ID is required");
  }
  writeJson("active-pod.json", { podId, updatedAt: new Date().toISOString() });
}
