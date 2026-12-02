function watchdogUrl(pathname) {
  const base = process.env.RUNPOD_WATCHDOG_URL;
  if (!base) throw new Error("RUNPOD_WATCHDOG_URL is required; paid production is blocked without an independent watchdog");
  return new URL(pathname, `${base.replace(/\/$/, "")}/`).toString();
}

function watchdogHeaders() {
  const token = process.env.RUNPOD_WATCHDOG_TOKEN;
  if (!token) throw new Error("RUNPOD_WATCHDOG_TOKEN is not configured");
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function watchdogRequest(pathname, options = {}) {
  const response = await fetch(watchdogUrl(pathname), {
    ...options,
    headers: { ...watchdogHeaders(), ...(options.headers || {}) },
    signal: AbortSignal.timeout(10000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `Independent watchdog HTTP ${response.status}`);
  return body;
}

export async function verifyIndependentWatchdog() {
  const appBase = process.env.PUBLIC_BASE_URL;
  const watcherBase = process.env.RUNPOD_WATCHDOG_URL;
  if (!appBase || !watcherBase) {
    throw new Error("PUBLIC_BASE_URL and RUNPOD_WATCHDOG_URL must be configured before paid production");
  }
  const appUrl = new URL(appBase);
  const watcherUrl = new URL(watcherBase);
  if (appUrl.hostname === watcherUrl.hostname) {
    throw new Error("The shutdown watchdog must use a different host from the production backend");
  }
  if (watcherUrl.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(watcherUrl.hostname)) {
    throw new Error("RUNPOD_WATCHDOG_URL must use HTTPS outside local offline tests");
  }
  const health = await watchdogRequest("/health");
  if (!health.ready || !health.directRunpodStop || !health.persistentSessions || !health.instanceId) {
    throw new Error("Independent shutdown watchdog is not healthy or cannot persist and stop Runpod sessions");
  }
  return health;
}

export async function scheduleWatchdogSession(session) {
  await verifyIndependentWatchdog();
  const result = await watchdogRequest("/sessions", {
    method: "POST",
    body: JSON.stringify({
      sessionId: session.productionId,
      podId: session.podId,
      stopAt: session.stopAt
    })
  });
  const legacyConfiguredTarget = session.podId === process.env.RUNPOD_POD_ID && result?.podId === undefined;
  if (
    !result?.scheduled ||
    result.sessionId !== session.productionId ||
    (result.podId !== session.podId && !legacyConfiguredTarget)
  ) {
    throw new Error("Independent watchdog did not confirm the shutdown schedule");
  }
  return result;
}
