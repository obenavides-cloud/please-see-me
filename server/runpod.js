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
