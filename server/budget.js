export const DEFAULT_MAX_BUDGET_USD = 10;

export function getBudget(maxBudgetUsd, costs) {
  if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
    throw new Error("RUNPOD_MAX_BUDGET_USD must be greater than zero");
  }
  const spentUsd = costs.reduce((total, entry) => total + Number(entry.costUsd || 0), 0);
  return {
    maxBudgetUsd,
    spentUsd,
    remainingUsd: Math.max(0, maxBudgetUsd - spentUsd)
  };
}

export function getStopAt(startedAt, remainingUsd, hourlyRateUsd, guardSeconds = 120) {
  if (!Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0) {
    throw new Error("RUNPOD_GPU_RATE_USD must be greater than zero");
  }
  const remainingSeconds = remainingUsd / hourlyRateUsd * 3600 - guardSeconds;
  if (remainingSeconds <= 0) {
    throw new Error("Remaining budget is insufficient for the auto-stop safety margin");
  }
  return new Date(new Date(startedAt).getTime() + remainingSeconds * 1000).toISOString();
}

export function getSessionCost(session, stoppedAt = new Date()) {
  if (Array.isArray(session.rateSegments) && session.rateSegments.length) {
    return session.rateSegments.reduce((total, segment) => {
      const start = new Date(segment.startedAt).getTime();
      const stop = new Date(segment.stoppedAt || stoppedAt).getTime();
      const seconds = Math.max(0, (stop - start) / 1000);
      const hourlyRateUsd = Number(segment.hourlyRateUsd);
      if (!Number.isFinite(start) || !Number.isFinite(stop) ||
          !Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0) {
        throw new Error("RunPod billing session contains an invalid rate segment");
      }
      return {
        seconds: total.seconds + seconds,
        costUsd: total.costUsd + seconds / 3600 * hourlyRateUsd
      };
    }, { seconds: 0, costUsd: 0 });
  }
  const seconds = Math.max(0, (new Date(stoppedAt).getTime() - new Date(session.startedAt).getTime()) / 1000);
  return {
    seconds,
    costUsd: seconds / 3600 * session.hourlyRateUsd
  };
}
