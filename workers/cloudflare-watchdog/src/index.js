const SESSION_KEY = "runpod-session";
const ACTIVE_POD_KEY = "active-pod-id";
const VERIFY_DELAY_MS = 5000;
const MAX_STOP_VERIFICATIONS = 3;
const INITIAL_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const STOPPED_STATES = new Set(["EXITED", "STOPPED"]);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

function safeEqual(expected, actual) {
  const expectedBytes = new TextEncoder().encode(expected);
  const actualBytes = new TextEncoder().encode(actual);
  let difference = expectedBytes.length ^ actualBytes.length;
  for (let index = 0; index < Math.max(expectedBytes.length, actualBytes.length); index += 1) {
    difference |= (expectedBytes[index] || 0) ^ (actualBytes[index] || 0);
  }
  return Boolean(expected) && difference === 0;
}

function isAuthorized(request, token) {
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return safeEqual(token || "", supplied);
}

function runpodUrl(env, pathname) {
  const base = (env.RUNPOD_REST_API_URL || "https://api.runpod.io/v2").replace(/\/+$/, "");
  return `${base}${pathname}`;
}

async function getPod(env, podId) {
  const response = await fetch(runpodUrl(env, `/pods/${encodeURIComponent(podId)}`), {
    headers: { Authorization: `Bearer ${env.RUNPOD_API_KEY}` },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`RunPod REST API returned HTTP ${response.status}`);
  const pod = await response.json().catch(() => null);
  if (!pod || typeof pod.status !== "string") {
    throw new Error("RunPod REST API returned an invalid Pod response");
  }
  return pod;
}

async function requestPodStop(env, podId) {
  const response = await fetch(runpodUrl(env, `/pods/${encodeURIComponent(podId)}/action`), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RUNPOD_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ action: "stop" }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`RunPod Pod stop returned HTTP ${response.status}`);
}

export class RunpodWatchdog {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") return this.health(request);
    if (pathname === "/sessions" && request.method === "POST") return this.scheduleSession(request);
    return jsonResponse({ error: "Not found" }, 404);
  }

  async health(request) {
    if (!this.env.RUNPOD_API_KEY || !this.env.RUNPOD_POD_ID) {
      return jsonResponse({ ready: false, error: "RunPod credentials are not configured" }, 503);
    }

    try {
      const session = await this.ctx.storage.get(SESSION_KEY);
      const activePodId = await this.ctx.storage.get(ACTIVE_POD_KEY) || this.env.RUNPOD_POD_ID;
      const alarm = await this.ctx.storage.getAlarm();
      if (session && alarm === null) {
        await this.ctx.storage.setAlarm(Math.max(Date.now(), Date.parse(session.stopAt)));
      }
      await getPod(this.env, activePodId);
      return jsonResponse({
        ready: true,
        directRunpodStop: true,
        persistentSessions: true,
        activePodId,
        instanceId: this.env.WATCHDOG_INSTANCE_ID || new URL(request.url).hostname
      });
    } catch (error) {
      return jsonResponse({ ready: false, error: error.message }, 503);
    }
  }

  async scheduleSession(request) {
    let session;
    try {
      session = await request.json();
    } catch {
      return jsonResponse({ error: "A valid JSON request body is required" }, 400);
    }

    if (
      typeof session?.sessionId !== "string" ||
      !session.sessionId ||
      typeof session.podId !== "string" ||
      !session.podId ||
      !Number.isFinite(Date.parse(session.stopAt))
    ) {
      return jsonResponse({ error: "sessionId, podId, and a valid stopAt are required" }, 400);
    }
    try {
      const previous = await this.ctx.storage.get(SESSION_KEY);
      if (previous && previous.sessionId !== session.sessionId) {
        return jsonResponse({ error: "Another RunPod shutdown schedule is active" }, 409);
      }
      await getPod(this.env, session.podId);

      const durableSession = {
        sessionId: session.sessionId,
        podId: session.podId,
        stopAt: session.stopAt,
        retryCount: 0
      };
      await this.ctx.storage.put(ACTIVE_POD_KEY, session.podId);
      await this.ctx.storage.put(SESSION_KEY, durableSession);
      await this.ctx.storage.setAlarm(Math.max(Date.now(), Date.parse(session.stopAt)));

      const saved = await this.ctx.storage.get(SESSION_KEY);
      const alarm = await this.ctx.storage.getAlarm();
      if (saved?.sessionId !== session.sessionId || alarm === null) {
        throw new Error("Durable shutdown schedule could not be verified");
      }
      return jsonResponse({ scheduled: true, sessionId: session.sessionId, podId: session.podId }, 201);
    } catch (error) {
      return jsonResponse({ error: `Could not persist shutdown schedule: ${error.message}` }, 503);
    }
  }

  async alarm() {
    const session = await this.ctx.storage.get(SESSION_KEY);
    if (!session) return;

    if (Date.now() < Date.parse(session.stopAt)) {
      await this.ctx.storage.setAlarm(Date.parse(session.stopAt));
      return;
    }

    try {
      const pod = await getPod(this.env, session.podId);
      if (STOPPED_STATES.has(pod.status)) {
        await this.ctx.storage.delete(SESSION_KEY);
        return;
      }

      if (session.stopRequested) {
        const verificationCount = (session.verificationCount || 0) + 1;
        if (verificationCount >= MAX_STOP_VERIFICATIONS) {
          await this.ctx.storage.put(SESSION_KEY, {
            ...session,
            stopRequested: false,
            verificationCount: 0,
            retryCount: (session.retryCount || 0) + 1
          });
          await this.ctx.storage.setAlarm(Date.now() + INITIAL_RETRY_DELAY_MS);
          return;
        }

        await this.ctx.storage.put(SESSION_KEY, { ...session, verificationCount });
        await this.ctx.storage.setAlarm(Date.now() + VERIFY_DELAY_MS);
        return;
      }

      await requestPodStop(this.env, session.podId);
      await this.ctx.storage.put(SESSION_KEY, {
        ...session,
        stopRequested: true,
        verificationCount: 0,
        retryCount: 0
      });
      await this.ctx.storage.setAlarm(Date.now() + VERIFY_DELAY_MS);
    } catch (error) {
      const retryCount = (session.retryCount || 0) + 1;
      const delay = Math.min(
        INITIAL_RETRY_DELAY_MS * (2 ** Math.min(retryCount - 1, 10)),
        MAX_RETRY_DELAY_MS
      );
      await this.ctx.storage.put(SESSION_KEY, { ...session, retryCount });
      await this.ctx.storage.setAlarm(Date.now() + delay);
      console.error(`RunPod watchdog retry ${retryCount} scheduled after ${delay}ms: ${error.message}`);
    }
  }
}

export default {
  async fetch(request, env) {
    if (!isAuthorized(request, env.RUNPOD_WATCHDOG_TOKEN || "")) {
      return jsonResponse({ error: "Invalid watchdog token" }, 403);
    }
    if (!env.RUNPOD_POD_ID || !env.WATCHDOGS) {
      return jsonResponse({ error: "Watchdog is not configured" }, 503);
    }

    const objectId = env.WATCHDOGS.idFromName(env.RUNPOD_POD_ID);
    return env.WATCHDOGS.get(objectId).fetch(request);
  }
};
