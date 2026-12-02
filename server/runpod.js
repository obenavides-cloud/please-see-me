async function graphql(query, variables = {}) {
  const apiKey = process.env.RUNPOD_API_KEY;
  if (!apiKey) throw new Error("RUNPOD_API_KEY is not configured");

  const response = await fetch(process.env.RUNPOD_API_URL || "https://api.runpod.io/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.errors) {
    throw new Error(body?.errors?.[0]?.message || `RunPod HTTP ${response.status}`);
  }
  if (!body?.data) throw new Error("RunPod returned an invalid GraphQL response");
  return body.data;
}

async function runpodRest(pathname, options = {}) {
  const apiKey = process.env.RUNPOD_API_KEY;
  if (!apiKey) throw new Error("RUNPOD_API_KEY is not configured");
  const base = (process.env.RUNPOD_REST_API_URL || "https://api.runpod.io/v2").replace(/\/$/, "");
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    },
    signal: options.signal || AbortSignal.timeout(25000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.detail || body?.error?.message || `Runpod REST HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

export async function listPodsV2() {
  const pods = [];
  let cursor;
  do {
    const query = new URLSearchParams({ limit: "1000" });
    if (cursor) query.set("cursor", cursor);
    const result = await runpodRest(`/pods?${query}`);
    if (!Array.isArray(result?.pods) || typeof result?.pagination?.hasNextPage !== "boolean") {
      throw new Error("RunPod returned an invalid Pod inventory response");
    }
    pods.push(...result.pods);
    cursor = result.pagination.hasNextPage ? result.pagination.nextCursor : null;
    if (result.pagination.hasNextPage && !cursor) {
      throw new Error("RunPod Pod inventory omitted its next-page cursor");
    }
  } while (cursor);
  return pods;
}

export async function createPodV2(configuration) {
  return runpodRest("/pods", {
    method: "POST",
    body: JSON.stringify(configuration)
  });
}

export async function getGlobalVolumeV2(volumeId) {
  return runpodRest(`/global-volumes/${encodeURIComponent(volumeId)}`);
}

export async function listGpuCatalogV2() {
  const query = new URLSearchParams({
    include: "AVAILABILITY",
    product: "POD",
    cloud: "SECURE",
    count: "1",
    minCudaVersion: "12.8"
  });
  const result = await runpodRest(`/catalog/gpus?${query}`);
  if (!Array.isArray(result?.gpus)) {
    throw new Error("RunPod returned an invalid GPU catalog response");
  }
  return result.gpus;
}

export async function executePodCommand(podId, command, env = {}) {
  const result = await runpodRest(`/pods/${encodeURIComponent(podId)}/exec`, {
    method: "POST",
    body: JSON.stringify({
      command,
      env,
      timeoutSeconds: 20,
      cwd: "/workspace"
    })
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(
      `Runpod Pod bootstrap failed${result.timedOut ? " (command timed out)" : ` (exit ${result.exitCode})`}: ` +
      String(result.stderr || result.stdout || "No command output").slice(0, 1000)
    );
  }
  return result;
}

export async function getPodV2(podId) {
  return runpodRest(`/pods/${encodeURIComponent(podId)}`);
}

export async function stopPodV2(podId) {
  const pod = await getPodV2(podId);
  if (["EXITED", "STOPPED"].includes(pod.status)) {
    return { id: pod.id, status: pod.status, verified: true };
  }
  await runpodRest(`/pods/${encodeURIComponent(podId)}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "stop" })
  });
  const timeoutMs = Number(process.env.RUNPOD_STOP_VERIFY_TIMEOUT_MS || 120000);
  const intervalMs = Number(process.env.RUNPOD_POLL_INTERVAL_MS || 5000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const current = await getPodV2(podId);
    if (["EXITED", "STOPPED"].includes(current.status)) {
      return { id: current.id, status: current.status, verified: true };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
  }
  throw new Error(`Runpod Pod ${podId} did not reach a verified stopped state`);
}

export async function getPods() {
  const data = await graphql(`
    query Pods {
      myself {
        pods {
          id
          name
          desiredStatus
          runtime { uptimeInSeconds }
        }
      }
    }
  `);
  return data.myself.pods;
}

export async function resumePod(podId) {
  const existing = (await getPods()).find((pod) => pod.id === podId);
  if (!existing) throw new Error(`Runpod Pod ${podId} was not found`);
  if (existing.desiredStatus === "RUNNING") return existing;
  const data = await graphql(`
    mutation Resume($podId: String!, $gpuCount: Int) {
      podResume(input: { podId: $podId, gpuCount: $gpuCount }) {
        id
        desiredStatus
      }
    }
  `, { podId, gpuCount: 1 });
  return data.podResume;
}

export async function stopPod(podId) {
  const data = await graphql(`
    mutation Stop($podId: String!) {
      podStop(input: { podId: $podId }) {
        id
        desiredStatus
      }
    }
  `, { podId });
  const stopResult = data.podStop;
  const timeoutMs = Number(process.env.RUNPOD_STOP_VERIFY_TIMEOUT_MS || 120000);
  const intervalMs = Number(process.env.RUNPOD_POLL_INTERVAL_MS || 5000);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const pod = (await getPods()).find((item) => item.id === podId);
    if (!pod) throw new Error(`RunPod Pod ${podId} was not found while verifying shutdown`);
    const stopped = ["EXITED", "STOPPED"].includes(pod.desiredStatus) && !pod.runtime;
    if (stopped) return { ...stopResult, desiredStatus: pod.desiredStatus, verified: true };
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
  }

  throw new Error(`RunPod Pod ${podId} did not reach a verified stopped state within ${Math.ceil(timeoutMs / 1000)} seconds`);
}
