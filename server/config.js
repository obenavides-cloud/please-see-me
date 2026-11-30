import { DEFAULT_MAX_BUDGET_USD } from "./budget.js";

export function publicConfig() {
  const configuredBudgetUsd = Number(process.env.RUNPOD_MAX_BUDGET_USD || DEFAULT_MAX_BUDGET_USD);
  return {
    runpodConfigured: Boolean(process.env.RUNPOD_API_KEY),
    watchdogConfigured: Boolean(process.env.RUNPOD_WATCHDOG_URL && process.env.RUNPOD_WATCHDOG_TOKEN),
    podConfigured: Boolean(process.env.RUNPOD_POD_ID),
    billingApproved: process.env.RUNPOD_BILLING_APPROVED === "true",
    comfyConfigured: Boolean(process.env.COMFYUI_URL || process.env.RUNPOD_POD_ID),
    gpuRateUsd: Number(process.env.RUNPOD_GPU_RATE_USD || 0),
    estimatedSecondsPerScene: Number(process.env.RUNPOD_ESTIMATED_SECONDS_PER_SCENE || 660),
    startupEstimateSeconds: Number(process.env.RUNPOD_STARTUP_ESTIMATE_SECONDS || 300),
    maxBudgetUsd: Number.isFinite(configuredBudgetUsd) && configuredBudgetUsd > 0
      ? configuredBudgetUsd
      : DEFAULT_MAX_BUDGET_USD
  };
}
