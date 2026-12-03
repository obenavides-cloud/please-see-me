import { getBudget, getSessionCost, getStopAt } from "./budget.js";
import {
  createPodV2,
  getGlobalVolumeV2,
  getPodV2,
  listGpuCatalogV2,
  listPodsV2,
  resumePod,
  stopPodV2
} from "./runpod.js";
import { getCosts, getProductions, saveActivePodId, saveRunpodSession } from "./store.js";
import { scheduleWatchdogSession } from "./watchdog-client.js";

const MIN_VRAM_GB = 24;
const MAX_HOURLY_RATE_USD = 0.75;
export const MAX_PILOT_BUDGET_USD = 2;
const PREFERRED_RATE_MIN_USD = 0.30;
const PREFERRED_RATE_MAX_USD = 0.50;
const MIN_CUDA_VERSION = "12.8";
const RETRY_RESERVE_FACTOR = 1.25;
const AUTO_STOP_GUARD_SECONDS = 120;
const DEFAULT_SCENE_SECONDS = 660;
const DEFAULT_STARTUP_SECONDS = 300;

function versionAtLeast(version, minimum) {
  const [major, minor] = String(version).split(".").map(Number);
  const [minimumMajor, minimumMinor] = minimum.split(".").map(Number);
  return Number.isInteger(major) && Number.isInteger(minor) &&
    (major > minimumMajor || (major === minimumMajor && minor >= minimumMinor));
}

export function verifyRecoveryPlacement(pod, selection) {
  if (
    pod.gpu?.id !== selection.gpuId ||
    pod.dataCenterId !== selection.dataCenterId ||
    !versionAtLeast(pod.cudaVersion, MIN_CUDA_VERSION) ||
    !hasExpectedVolume(pod, {
      volumeId: selection.globalVolumeId,
      path: selection.globalMountPath
    })
  ) {
    throw new Error(
      "The recovery Pod did not verify the selected GPU, data center, CUDA 12.8+ host, or original global-volume mount"
    );
  }
  const rate = Number(pod.cost);
  if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_HOURLY_RATE_USD ||
      (Number.isFinite(selection.hourlyRateUsd) && rate > selection.hourlyRateUsd)) {
    throw new Error("The recovery Pod's verified hourly price is unknown or exceeds its approved limit");
  }
}

export async function assertNoRecoveryPodDuplicates({ productionId, existingPodId }) {
  let pods;
  try {
    pods = await listPodsV2();
  } catch (error) {
    throw requiredScopeError(error, "checking for duplicate recovery Pods", "pods:read");
  }
  const prefix = `psm-${productionId}-`;
  const duplicates = pods.filter((pod) =>
    pod.id !== existingPodId && pod.name?.startsWith(prefix) && pod.status !== "TERMINATED"
  );
  if (duplicates.length) {
    throw new Error("A previous recovery Pod for this pilot still exists; no additional Pod will be started");
  }
}

function percentile90(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1];
}

function observedTiming(productions, gpuId, field, fallback, predicate) {
  const values = productions
    .filter((production) => production.gpuTypeId === gpuId && predicate(production))
    .map((production) => Number(production[field]))
    .filter((value) => Number.isFinite(value) && value > 0);
  return values.length ? { seconds: percentile90(values), basis: `P90 of ${values.length} measured ${field}` } :
    { seconds: fallback, basis: "configured conservative estimate; no GPU-specific timing is available" };
}

function candidateEstimate(production, gpu, dataCenter, hourlyRateUsd, productions, remainingUsd) {
  const measuredScenes = productions
    .flatMap((item) => item.scenes || [])
    .filter((scene) => scene.gpuTypeId === gpu.id && scene.status === "completed")
    .map((scene) => Number(scene.renderSeconds))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
  const fallbackSceneSeconds = Number(process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE || DEFAULT_SCENE_SECONDS);
  const sceneTiming = measuredScenes.length
    ? { seconds: percentile90(measuredScenes), basis: `P90 of ${measuredScenes.length} measured scene renders on this GPU` }
    : { seconds: fallbackSceneSeconds, basis: "configured conservative estimate; no GPU-specific timing is available" };
  const startupTiming = observedTiming(
    productions,
    gpu.id,
    "startupSeconds",
    Number(process.env.RUNPOD_STARTUP_ESTIMATE_SECONDS || DEFAULT_STARTUP_SECONDS),
    (item) => Number.isFinite(Number(item.startupSeconds))
  );
  const pendingScenes = (production.scenes || []).filter((scene) => scene.status !== "completed").length;
  const estimatedGpuSeconds = startupTiming.seconds +
    pendingScenes * sceneTiming.seconds * RETRY_RESERVE_FACTOR;
  const estimatedCostUsd = (estimatedGpuSeconds + AUTO_STOP_GUARD_SECONDS) / 3600 * hourlyRateUsd;

  if (!Number.isFinite(sceneTiming.seconds) || sceneTiming.seconds <= 0 ||
      !Number.isFinite(startupTiming.seconds) || startupTiming.seconds < 0) return null;
  if (estimatedCostUsd > remainingUsd) return null;

  return {
    gpuId: gpu.id,
    gpuName: gpu.name,
    vramGb: Number(gpu.memory),
    hourlyRateUsd,
    dataCenterId: dataCenter.id,
    availability: dataCenter.availability,
    gpuAvailability: gpu.availability,
    secondsPerScene: sceneTiming.seconds,
    startupSeconds: startupTiming.seconds,
    performanceBasis: sceneTiming.basis,
    estimatedGpuSeconds,
    estimatedProductionCostUsd: estimatedCostUsd
  };
}

export function rankCompatibleGpuCandidates({
  gpus,
  production,
  productions = [],
  remainingUsd,
  minVramGb = MIN_VRAM_GB,
  maxHourlyRateUsd = MAX_HOURLY_RATE_USD
}) {
  const candidates = [];
  for (const gpu of gpus || []) {
    const memoryGb = Number(gpu.memory);
    const hourlyRateUsd = Number(gpu.price?.secure);
    if (
      gpu.manufacturer !== "NVIDIA" ||
      !Number.isFinite(memoryGb) ||
      memoryGb < minVramGb ||
      gpu.secure !== true ||
      !Number.isFinite(hourlyRateUsd) ||
      hourlyRateUsd <= 0 ||
      hourlyRateUsd > maxHourlyRateUsd ||
      !["LOW", "MEDIUM", "HIGH"].includes(gpu.availability) ||
      !Array.isArray(gpu.cudaVersions) ||
      !gpu.cudaVersions.some((item) => item.available && versionAtLeast(item.version, MIN_CUDA_VERSION))
    ) continue;

    for (const dataCenter of gpu.dataCenters || []) {
      if (!dataCenter.id || !["LOW", "MEDIUM", "HIGH"].includes(dataCenter.availability)) continue;
      const estimate = candidateEstimate(
        production,
        gpu,
        dataCenter,
        hourlyRateUsd,
        productions,
        remainingUsd
      );
      if (estimate) candidates.push(estimate);
    }
  }

  return candidates.sort((a, b) =>
    a.estimatedProductionCostUsd - b.estimatedProductionCostUsd ||
    Number(!/RTX A5000/i.test(a.gpuName) || Math.abs(a.hourlyRateUsd - 0.27) >= 0.005) -
      Number(!/RTX A5000/i.test(b.gpuName) || Math.abs(b.hourlyRateUsd - 0.27) >= 0.005) ||
    Number(!(a.hourlyRateUsd >= PREFERRED_RATE_MIN_USD && a.hourlyRateUsd <= PREFERRED_RATE_MAX_USD)) -
      Number(!(b.hourlyRateUsd >= PREFERRED_RATE_MIN_USD && b.hourlyRateUsd <= PREFERRED_RATE_MAX_USD)) ||
    b.hourlyRateUsd - a.hourlyRateUsd ||
    a.dataCenterId.localeCompare(b.dataCenterId)
  );
}

function pilotBudget() {
  const configuredBudget = Number(process.env.RUNPOD_MAX_BUDGET_USD || MAX_PILOT_BUDGET_USD);
  return getBudget(Math.min(configuredBudget, MAX_PILOT_BUDGET_USD), getCosts());
}

function sameApprovedSelection(selection, candidate) {
  return selection?.gpuId === candidate.gpuId &&
    selection?.dataCenterId === candidate.dataCenterId &&
    selection?.gpuName === candidate.gpuName &&
    Number(selection?.vramGb) === candidate.vramGb &&
    selection?.gpuAvailability === candidate.gpuAvailability &&
    selection?.availability === candidate.availability &&
    selection?.performanceBasis === candidate.performanceBasis &&
    selection?.globalVolumeId === candidate.globalVolumeId &&
    selection?.globalMountPath === candidate.globalMountPath &&
    JSON.stringify(selection?.availableCudaVersions) === JSON.stringify(candidate.availableCudaVersions) &&
    Math.abs(Number(selection.secondsPerScene) - candidate.secondsPerScene) < 1e-9 &&
    Math.abs(Number(selection.startupSeconds) - candidate.startupSeconds) < 1e-9 &&
    Math.abs(Number(selection.estimatedGpuSeconds) - candidate.estimatedGpuSeconds) < 1e-9 &&
    Math.abs(Number(selection.hourlyRateUsd) - candidate.hourlyRateUsd) < 1e-9 &&
    Math.abs(Number(selection.estimatedProductionCostUsd) - candidate.estimatedProductionCostUsd) < 1e-9;
}

export async function estimateRecoveryCandidate({ production, existingPodId }) {
  let sourcePod;
  try {
    sourcePod = await getPodV2(existingPodId);
  } catch (error) {
    throw requiredScopeError(error, "reading the existing Pod", "pods:read");
  }
  if (!["EXITED", "STOPPED"].includes(sourcePod.status)) {
    throw new Error("The configured Pod must be stopped before a pilot GPU estimate can be approved");
  }

  const mount = globalMount(sourcePod);
  try {
    const volume = await getGlobalVolumeV2(mount.volumeId);
    if (volume?.id !== mount.volumeId) throw new Error("RunPod returned a different global volume");
  } catch (error) {
    throw requiredScopeError(error, "verifying the existing global volume", "volumes:read");
  }
  await assertNoRecoveryPodDuplicates({ productionId: production.id, existingPodId });

  let gpus;
  try {
    gpus = await listGpuCatalogV2();
  } catch (error) {
    throw requiredScopeError(error, "reading GPU prices, compatibility, and live stock", "catalog:read");
  }

  const budget = pilotBudget();
  const candidates = rankCompatibleGpuCandidates({
    gpus,
    production,
    productions: getProductions(),
    remainingUsd: budget.remainingUsd
  });
  const candidate = candidates[0];
  if (!candidate) {
    throw new Error(
      `No compatible GPU with at least ${MIN_VRAM_GB} GB VRAM, CUDA ${MIN_CUDA_VERSION}+, live stock, and a rate at or below US$${MAX_HOURLY_RATE_USD.toFixed(2)}/hour is available within the remaining pilot budget.`
    );
  }
  const gpu = gpus.find((item) => item.id === candidate.gpuId);
  const availableCudaVersions = gpu.cudaVersions
    .filter((item) => item.available && versionAtLeast(item.version, MIN_CUDA_VERSION))
    .map((item) => item.version)
    .sort();
  const pendingScenes = production.scenes.filter((scene) => scene.status !== "completed").length;
  const selection = {
    gpuId: candidate.gpuId,
    dataCenterId: candidate.dataCenterId,
    hourlyRateUsd: candidate.hourlyRateUsd,
    estimatedProductionCostUsd: candidate.estimatedProductionCostUsd,
    gpuName: candidate.gpuName,
    vramGb: candidate.vramGb,
    gpuAvailability: candidate.gpuAvailability,
    availability: candidate.availability,
    availableCudaVersions,
    secondsPerScene: candidate.secondsPerScene,
    startupSeconds: candidate.startupSeconds,
    estimatedGpuSeconds: candidate.estimatedGpuSeconds,
    performanceBasis: candidate.performanceBasis,
    globalVolumeId: mount.volumeId,
    globalMountPath: mount.path,
    budgetLimitUsd: budget.maxBudgetUsd,
    spentUsd: budget.spentUsd,
    remainingUsd: budget.remainingUsd
  };

  return {
    selection,
    estimate: {
      sceneCount: production.scenes.length,
      estimatedRenderSceneCount: pendingScenes,
      secondsPerScene: candidate.secondsPerScene,
      startupSeconds: candidate.startupSeconds,
      timingBasis: candidate.performanceBasis,
      retryReserveFactor: RETRY_RESERVE_FACTOR,
      estimatedRenderSeconds: pendingScenes * candidate.secondsPerScene * RETRY_RESERVE_FACTOR,
      estimatedGpuSeconds: candidate.estimatedGpuSeconds,
      estimatedCostUsd: candidate.estimatedProductionCostUsd,
      hourlyRateUsd: candidate.hourlyRateUsd,
      budgetLimitUsd: budget.maxBudgetUsd,
      spentUsd: budget.spentUsd,
      remainingUsd: budget.remainingUsd,
      gpuName: candidate.gpuName,
      gpuId: candidate.gpuId,
      vramGb: candidate.vramGb,
      gpuAvailability: candidate.gpuAvailability,
      availableCudaVersions,
      availability: candidate.availability,
      dataCenterId: candidate.dataCenterId,
      globalVolumeId: mount.volumeId,
      globalMountPath: mount.path
    }
  };
}

function retryDelays() {
  const configured = process.env.RUNPOD_RECOVERY_RETRY_DELAYS_MS;
  if (!configured) return [5000, 15000, 30000];
  const delays = configured.split(",").map(Number);
  if (delays.some((delay) => !Number.isInteger(delay) || delay < 0 || delay > 60000)) {
    throw new Error("RUNPOD_RECOVERY_RETRY_DELAYS_MS must be comma-separated delays from 0 to 60000ms");
  }
  return delays.slice(0, 4);
}

export function isGpuCapacityError(error) {
  return /not enough free gpu|insufficient.*gpu|no available.*gpu|capacity|host machine/i.test(error.message || "");
}

function isCandidatePlacementError(error) {
  return /global volume|volume.*(mount|data.?center|unsupported)|data.?center.*volume|cuda version/i.test(
    error.message || ""
  );
}

function requiredScopeError(error, operation, scope) {
  if (error.status === 403) {
    return new Error(
      `GPU recovery needs RunPod ${scope} permission for ${operation}; no Pod was selected or started`
    );
  }
  return error;
}

function globalMount(pod) {
  const mounts = pod?.mounts || {};
  if (mounts.persistent || (mounts.network || []).length) {
    throw new Error("Automatic recovery cannot preserve this Pod's non-global storage mounts; no fallback Pod was started");
  }
  const [mount] = mounts.global || [];
  if (!mount?.volumeId || !mount.path) {
    throw new Error("The existing Pod does not expose a global volume and mount path for safe recovery");
  }
  return mount;
}

function podName(productionId, gpuId) {
  const slug = gpuId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `psm-${productionId}-${slug}`;
}

function hasExpectedVolume(pod, mount) {
  return (pod?.mounts?.global || []).some((item) =>
    item.volumeId === mount.volumeId && item.path === mount.path
  );
}

function createConfiguration(sourcePod, mount, candidate, name) {
  const configuration = {
    name,
    cloud: "SECURE",
    dataCenterIds: [candidate.dataCenterId],
    gpu: { id: candidate.gpuId, count: 1, minCudaVersion: MIN_CUDA_VERSION },
    disk: sourcePod.disk,
    mounts: { global: [{ volumeId: mount.volumeId, path: mount.path }] },
    ports: sourcePod.ports,
    env: sourcePod.env,
    args: sourcePod.args,
    image: sourcePod.image,
    templateId: sourcePod.template || undefined,
    registry: sourcePod.registry || undefined
  };
  if (!configuration.templateId && !configuration.image) {
    throw new Error("The existing Pod's image/template configuration is unavailable; recovery stopped safely");
  }
  return configuration;
}

function verifyPodMountAndGpu(pod, candidate, mount) {
  if (pod.gpu?.id !== candidate.gpuId) {
    throw new Error(`RunPod created ${pod.gpu?.id || "an unknown GPU"} instead of the selected ${candidate.gpuId}`);
  }
  if (pod.dataCenterId && pod.dataCenterId !== candidate.dataCenterId) {
    throw new Error(
      `RunPod placed the recovery Pod in ${pod.dataCenterId || "an unknown data center"} instead of ${candidate.dataCenterId}`
    );
  }
  if (!hasExpectedVolume(pod, mount)) {
    throw new Error("RunPod did not attach the existing global volume at its original path");
  }
  const actualRate = Number(pod.cost);
  if (!Number.isFinite(actualRate) || actualRate <= 0 ||
      actualRate > MAX_HOURLY_RATE_USD || actualRate > candidate.hourlyRateUsd) {
    throw new Error("The created Pod's actual hourly price is unknown or exceeds the US$0.75 limit");
  }
  return actualRate;
}

function findExistingPod(name, pods) {
  return pods.find((pod) => pod.name === name && !["TERMINATED"].includes(pod.status));
}

async function stopCandidateAfterFailure(podId, session, reason) {
  const urgentSession = { ...session, podId, stopAt: new Date().toISOString() };
  saveRunpodSession(urgentSession);
  let watchdogError;
  try {
    await scheduleWatchdogSession(urgentSession);
  } catch (error) {
    watchdogError = error;
  }
  try {
    await stopPodV2(podId);
  } catch (stopError) {
    throw new Error(
      `${reason}; immediate shutdown could not be verified (${stopError.message})` +
      (watchdogError ? `; watchdog retarget also failed (${watchdogError.message})` : "")
    );
  }
  throw new Error(
    `${reason}; the recovery Pod was verified stopped` +
    (watchdogError ? `, but immediate watchdog retarget failed (${watchdogError.message})` : "")
  );
}

async function adoptCandidate(pod, candidate, mount, session, production, estimate) {
  const budget = pilotBudget();
  const switchedAt = new Date().toISOString();
  const completedSegments = session.rateSegments?.length
    ? session.rateSegments.map((segment, index) =>
        index === session.rateSegments.length - 1 && !segment.stoppedAt
          ? { ...segment, stoppedAt: switchedAt }
          : segment
      )
    : [{
        podId: session.podId,
        startedAt: session.startedAt,
        stoppedAt: switchedAt,
        hourlyRateUsd: session.hourlyRateUsd
      }];
  const priorSessionCost = getSessionCost({ rateSegments: completedSegments }, switchedAt);
  const remainingUsd = Math.max(0, budget.remainingUsd - priorSessionCost.costUsd);
  const estimatedProductionCostUsd =
    (candidate.estimatedGpuSeconds + AUTO_STOP_GUARD_SECONDS) / 3600 * candidate.hourlyRateUsd;
  const provisionalSession = {
    ...session,
    podId: pod.id,
    gpuTypeId: candidate.gpuId,
    hourlyRateUsd: candidate.hourlyRateUsd,
    rateSegments: [
      ...completedSegments,
      { podId: pod.id, startedAt: switchedAt, hourlyRateUsd: candidate.hourlyRateUsd }
    ],
    stopAt: new Date(Date.now() + 1000).toISOString()
  };
  if (estimatedProductionCostUsd > remainingUsd) {
    await stopCandidateAfterFailure(
      pod.id,
      provisionalSession,
      `Selected GPU would cost an estimated US$${estimatedProductionCostUsd.toFixed(2)}, above the remaining pilot budget of US$${remainingUsd.toFixed(2)}`
    );
  }
  provisionalSession.stopAt = getStopAt(switchedAt, remainingUsd, candidate.hourlyRateUsd);
  saveActivePodId(pod.id);
  saveRunpodSession(provisionalSession);
  try {
    await scheduleWatchdogSession(provisionalSession);
  } catch (error) {
    try {
      await stopPodV2(pod.id);
    } catch (stopError) {
      throw new Error(
        `Independent watchdog could not be updated (${error.message}) and the recovery Pod could not be stopped (${stopError.message})`
      );
    }
    throw new Error(`Independent watchdog could not be verified for the recovery Pod: ${error.message}`);
  }

  let fullPod;
  let actualRate;
  try {
    fullPod = await getPodV2(pod.id);
    actualRate = verifyPodMountAndGpu(fullPod, candidate, mount);
  } catch (error) {
    await stopCandidateAfterFailure(pod.id, provisionalSession, `Recovery Pod verification failed: ${error.message}`);
  }
  const actualEstimatedCostUsd =
    (candidate.estimatedGpuSeconds + AUTO_STOP_GUARD_SECONDS) / 3600 * actualRate;
  if (actualEstimatedCostUsd > remainingUsd) {
    await stopCandidateAfterFailure(
      fullPod.id,
      provisionalSession,
      `Selected GPU would cost an estimated US$${actualEstimatedCostUsd.toFixed(2)}, above the remaining pilot budget of US$${remainingUsd.toFixed(2)}`
    );
  }

  const actualRateSegments = provisionalSession.rateSegments.map((segment, index, segments) =>
    index === segments.length - 1 ? { ...segment, hourlyRateUsd: actualRate } : segment
  );
  const nextSession = {
    ...provisionalSession,
    gpuTypeId: candidate.gpuId,
    hourlyRateUsd: actualRate,
    rateSegments: actualRateSegments,
    stopAt: getStopAt(switchedAt, remainingUsd, actualRate),
    estimatedCostUsd: actualEstimatedCostUsd
  };
  saveRunpodSession(nextSession);
  if (nextSession.stopAt !== provisionalSession.stopAt) {
    try {
      await scheduleWatchdogSession(nextSession);
    } catch (error) {
      await stopCandidateAfterFailure(
        fullPod.id,
        provisionalSession,
        `Independent watchdog could not be updated for the actual Pod price: ${error.message}`
      );
    }
  }

  const productionRecord = {
    ...production,
    gpuTypeId: candidate.gpuId,
    recoverySelection: {
      ...production.recoverySelection,
      gpuName: candidate.gpuName,
      gpuId: candidate.gpuId,
      vramGb: candidate.vramGb,
      gpuAvailability: candidate.gpuAvailability,
      availability: candidate.availability,
      availableCudaVersions: candidate.availableCudaVersions,
      hourlyRateUsd: candidate.hourlyRateUsd,
      dataCenterId: candidate.dataCenterId,
      globalVolumeId: mount.volumeId,
      globalMountPath: mount.path,
      estimatedSecondsPerScene: candidate.secondsPerScene,
      performanceBasis: candidate.performanceBasis,
      secondsPerScene: candidate.secondsPerScene,
      startupSeconds: candidate.startupSeconds,
      estimatedGpuSeconds: candidate.estimatedGpuSeconds,
      estimatedProductionCostUsd: candidate.estimatedProductionCostUsd,
      verifiedHourlyRateUsd: actualRate
    },
    estimate: {
      ...estimate,
      estimatedRenderSceneCount: production.scenes.filter((scene) => scene.status !== "completed").length,
      secondsPerScene: candidate.secondsPerScene,
      startupSeconds: candidate.startupSeconds,
      timingBasis: candidate.performanceBasis,
      estimatedGpuSeconds: candidate.estimatedGpuSeconds,
      hourlyRateUsd: actualRate,
      estimatedCostUsd: actualEstimatedCostUsd
    },
    updatedAt: new Date().toISOString()
  };
  return { pod: fullPod, session: nextSession, production: productionRecord };
}

export async function recoverUnavailablePod({
  production,
  session,
  existingPodId,
  approvedSelection
}) {
  let sourcePod;
  try {
    sourcePod = await getPodV2(existingPodId);
  } catch (error) {
    throw requiredScopeError(error, "reading the existing Pod", "pods:read");
  }
  if (!["EXITED", "STOPPED"].includes(sourcePod.status)) {
    await stopPodV2(existingPodId);
  }

  const mount = globalMount(sourcePod);
  try {
    const volume = await getGlobalVolumeV2(mount.volumeId);
    if (volume?.id !== mount.volumeId) throw new Error("RunPod returned a different global volume");
  } catch (error) {
    throw requiredScopeError(error, "verifying the existing global volume", "volumes:read");
  }

  const delays = retryDelays();
  const maxRefreshes = delays.length + 1;
  const failures = [];

  for (let refresh = 0; refresh < maxRefreshes; refresh += 1) {
    let gpus;
    try {
      gpus = await listGpuCatalogV2();
    } catch (error) {
      throw requiredScopeError(error, "reading GPU prices, compatibility, and live stock", "catalog:read");
    }

    const budget = pilotBudget();
    const activeSessionCost = getSessionCost(session);
    const candidates = rankCompatibleGpuCandidates({
      gpus,
      production,
      productions: getProductions(),
      remainingUsd: Math.max(0, budget.remainingUsd - activeSessionCost.costUsd)
    }).map((candidate) => {
      const gpu = gpus.find((item) => item.id === candidate.gpuId);
      return {
        ...candidate,
        availableCudaVersions: gpu.cudaVersions
          .filter((item) => item.available && versionAtLeast(item.version, MIN_CUDA_VERSION))
          .map((item) => item.version)
          .sort()
      };
    });

    if (candidates.length) {
      const selectedGpu = gpus.find((item) => item.id === candidates[0].gpuId);
      const currentSelection = {
        ...candidates[0],
        availableCudaVersions: selectedGpu.cudaVersions
          .filter((item) => item.available && versionAtLeast(item.version, MIN_CUDA_VERSION))
          .map((item) => item.version)
          .sort(),
        globalVolumeId: mount.volumeId,
        globalMountPath: mount.path
      };
      if (approvedSelection && !sameApprovedSelection(approvedSelection, currentSelection)) {
        throw new Error(
          "Live GPU prices or availability changed after approval; refresh the estimate and approve again. No recovery Pod was started."
        );
      }
      let pods;
      try {
        pods = await listPodsV2();
      } catch (error) {
        throw requiredScopeError(error, "checking for duplicate recovery Pods", "pods:read");
      }

      const recoveryPrefix = `psm-${production.id}-`;
      const priorRecoveryPods = pods.filter((item) =>
        item.name?.startsWith(recoveryPrefix) && item.id !== existingPodId
      );
      const alreadyRunning = priorRecoveryPods.filter((item) =>
        !["EXITED", "STOPPED", "ERROR", "TERMINATED"].includes(item.status)
      );
      const bestExisting = alreadyRunning.find((item) =>
        item.name === podName(production.id, candidates[0].gpuId)
      );
      for (const duplicate of alreadyRunning) {
        if (duplicate.id !== bestExisting?.id) await stopPodV2(duplicate.id);
      }
      if (bestExisting) {
        return adoptCandidate(
          bestExisting,
          candidates[0],
          mount,
          session,
          production,
          production.estimate || {}
        );
      }

      for (const candidate of approvedSelection ? candidates.slice(0, 1) : candidates) {
        const name = podName(production.id, candidate.gpuId);
        let pod = await findExistingPod(name, pods);
        if (pod && !["EXITED", "STOPPED", "ERROR"].includes(pod.status)) {
          return adoptCandidate(pod, candidate, mount, session, production, production.estimate || {});
        }

        if (pod && ["EXITED", "STOPPED"].includes(pod.status)) {
          try {
            await resumePod(pod.id);
            return adoptCandidate(pod, candidate, mount, session, production, production.estimate || {});
          } catch (error) {
            if (!isGpuCapacityError(error)) throw error;
            const current = await getPodV2(pod.id);
            if (!["EXITED", "STOPPED"].includes(current.status)) {
              return adoptCandidate(
                current,
                candidate,
                mount,
                session,
                production,
                production.estimate || {}
              );
            }
            failures.push(`${candidate.gpuName} at ${candidate.dataCenterId}: ${error.message}`);
            continue;
          }
        }

        if (pod?.status === "ERROR") {
          failures.push(`${candidate.gpuName} at ${candidate.dataCenterId}: previous recovery Pod is in ERROR state`);
          continue;
        }

        try {
          const created = await createPodV2(createConfiguration(sourcePod, mount, candidate, name));
          if (!created?.id) throw new Error("RunPod did not return the new recovery Pod ID");
          pod = created;
          return adoptCandidate(pod, candidate, mount, session, production, production.estimate || {});
        } catch (error) {
          if (error.status === 403) {
            throw requiredScopeError(error, "creating a recovery Pod", "pods:write");
          }
          if (!error.status) {
            let afterUncertainCreate;
            try {
              afterUncertainCreate = await listPodsV2();
            } catch (listError) {
              throw new Error(
                `RunPod Pod creation had an uncertain result (${error.message}); duplicate prevention could not be verified (${listError.message})`
              );
            }
            const possiblyCreated = findExistingPod(name, afterUncertainCreate);
            if (possiblyCreated) {
              return adoptCandidate(
                possiblyCreated,
                candidate,
                mount,
                session,
                production,
                production.estimate || {}
              );
            }
          }
          if (!isGpuCapacityError(error) && !isCandidatePlacementError(error)) throw error;
          failures.push(`${candidate.gpuName} at ${candidate.dataCenterId}: ${error.message}`);
        }
      }
    }

    if (refresh < delays.length) {
      await new Promise((resolve) => setTimeout(resolve, delays[refresh]));
    }
  }

  const details = failures.length ? ` Last capacity errors: ${failures.join("; ")}` : "";
  throw new Error(
    `No compatible GPU with at least ${MIN_VRAM_GB} GB VRAM, CUDA ${MIN_CUDA_VERSION}+, live stock, and a rate at or below US$${MAX_HOURLY_RATE_USD.toFixed(2)}/hour is available within the remaining budget.${details}`
  );
}
