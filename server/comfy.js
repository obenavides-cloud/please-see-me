import { selectWanModels } from "./wan.js";
import { getActivePodId } from "./store.js";

export function comfyUrl(pathname, podId = getActivePodId()) {
  const configuredPodId = process.env.RUNPOD_POD_ID;
  const configuredBase = podId === configuredPodId ? process.env.COMFYUI_URL : null;
  const base = configuredBase ||
    (podId ? `https://${podId}-8188.proxy.runpod.net` : "http://127.0.0.1:8188");
  return new URL(pathname, `${base.replace(/\/$/, "")}/`).toString();
}

async function comfyFetch(pathname, options = {}, podId) {
  const response = await fetch(comfyUrl(pathname, podId), {
    ...options,
    headers: comfyHeaders(options.headers || {}),
    signal: options.signal || AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message || `ComfyUI HTTP ${response.status}`);
  }
  return response;
}

function comfyHeaders(extra = {}) {
  const headers = { ...extra };
  if (process.env.COMFYUI_API_KEY) {
    headers.Authorization = `Bearer ${process.env.COMFYUI_API_KEY}`;
  }
  return headers;
}

export async function getComfyStatus(podId) {
  const response = await comfyFetch("system_stats", {}, podId);
  return response.json();
}

export async function submitPrompt(prompt, podId) {
  const response = await comfyFetch("prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt })
  }, podId);
  const body = await response.json();
  if (!body.prompt_id) throw new Error(body.error?.message || "ComfyUI did not return a prompt ID");
  return body;
}

export async function getHistory(promptId, podId) {
  const response = await comfyFetch(`history/${encodeURIComponent(promptId)}`, {}, podId);
  return response.json();
}

export async function fetchComfyFile(filename, subfolder = "", type = "output", podId) {
  const url = new URL(comfyUrl("view", podId));
  url.searchParams.set("filename", filename);
  url.searchParams.set("subfolder", subfolder);
  url.searchParams.set("type", type);
  const response = await comfyFetch(url.toString(), {
    signal: AbortSignal.timeout(Number(process.env.COMFY_DOWNLOAD_TIMEOUT_MS || 120000))
  }, podId);
  return Buffer.from(await response.arrayBuffer());
}

export async function uploadComfyImage(filename, data, mimeType, podId) {
  const form = new FormData();
  form.append("image", new Blob([data], { type: mimeType }), filename);
  form.append("overwrite", "1");
  form.append("type", "input");
  const response = await comfyFetch("upload/image", { method: "POST", body: form }, podId);
  const body = await response.json();
  if (!body.name) throw new Error("ComfyUI did not return the uploaded image name");
  return body.name;
}

export async function getNodeInfo(podId) {
  const response = await comfyFetch("object_info", { signal: AbortSignal.timeout(30000) }, podId);
  return response.json();
}

export async function inspectComfyModels(podId) {
  const objectInfo = await getNodeInfo(podId);
  const requirements = [
    ["UNETLoader", "unet_name", "wan2.2_ti2v_5B_fp16.safetensors"],
    ["CLIPLoader", "clip_name", "umt5_xxl_fp8_e4m3fn_scaled.safetensors"],
    ["VAELoader", "vae_name", "wan2.2_vae.safetensors"]
  ];
  const available = {};
  const missing = [];

  for (const [node, input, filename] of requirements) {
    const choices = objectInfo[node]?.input?.required?.[input]?.[0];
    available[filename] = Array.isArray(choices) ? choices : [];
    if (!available[filename].includes(filename)) missing.push(filename);
  }

  const requiredNodes = [
    "LoadImage",
    "CLIPTextEncode",
    "Wan22ImageToVideoLatent",
    "ModelSamplingSD3",
    "KSampler",
    "VAEDecode",
    "CreateVideo",
    "SaveVideo"
  ];
  const missingNodes = requiredNodes.filter((node) => !objectInfo[node]);
  let models = null;
  try {
    models = selectWanModels(objectInfo);
  } catch {
    // The exact missing filenames below provide the actionable diagnostic.
  }
  return {
    ready: missing.length === 0 && missingNodes.length === 0 && models !== null,
    missing,
    missingNodes,
    available,
    models,
    nodeInfo: objectInfo
  };
}
