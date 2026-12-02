import {
  addCost,
  getProduction,
  getRunpodSession,
  saveProduction,
  saveRunpodSession
} from "./store.js";
import { getSessionCost } from "./budget.js";
import { stopPodV2 } from "./runpod.js";

let stoppingSession;

export async function finishRunpodSession() {
  if (stoppingSession) return stoppingSession;
  const session = getRunpodSession();
  if (!session) return { stopped: false, reason: "no-active-billing-session" };

  stoppingSession = (async () => {
    try {
      const result = await stopPodV2(session.podId);
      const stoppedAt = new Date();
      const cost = getSessionCost(session, stoppedAt);
      addCost({
        ...cost,
        podId: session.podId,
        ...(session.rateSegments ? { rateSegments: session.rateSegments } : {}),
        startedAt: session.startedAt,
        stoppedAt: stoppedAt.toISOString()
      });
      saveRunpodSession(null);
      const production = session.productionId && getProduction(session.productionId);
      if (production?.phase === "shutdown-error" && production.outputFile && production.validation) {
        production.status = "completed";
        production.phase = "completed";
        production.stoppedAt = stoppedAt.toISOString();
        production.costUsd = cost.costUsd;
        production.error = null;
        production.progressMessage = "Video exported, validated, and GPU Pod stopped";
        production.updatedAt = stoppedAt.toISOString();
        saveProduction(production);
      }
      return { ...result, stopped: true, costUsd: cost.costUsd };
    } catch (error) {
      saveRunpodSession({
        ...session,
        stopAt: new Date().toISOString(),
        lastStopError: error.message
      });
      throw error;
    }
  })();

  try {
    return await stoppingSession;
  } finally {
    stoppingSession = undefined;
  }
}

export async function stopRunpodSessionIfDue(now = Date.now()) {
  const session = getRunpodSession();
  if (!session) return { stopped: false, reason: "no-active-billing-session" };
  if (now < Date.parse(session.stopAt)) {
    return { stopped: false, autoStopAt: session.stopAt };
  }
  return finishRunpodSession();
}
