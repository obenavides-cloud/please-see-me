import test from "node:test";
import assert from "node:assert/strict";
import { comfyUrl } from "../server/comfy.js";

test("derives the ComfyUI proxy URL from the configured RunPod Pod ID", () => {
  const previousUrl = process.env.COMFYUI_URL;
  const previousPodId = process.env.RUNPOD_POD_ID;
  process.env.COMFYUI_URL = "";
  process.env.RUNPOD_POD_ID = "pod-example";
  try {
    assert.equal(comfyUrl("system_stats"), "https://pod-example-8188.proxy.runpod.net/system_stats");
  } finally {
    if (previousUrl === undefined) delete process.env.COMFYUI_URL;
    else process.env.COMFYUI_URL = previousUrl;
    if (previousPodId === undefined) delete process.env.RUNPOD_POD_ID;
    else process.env.RUNPOD_POD_ID = previousPodId;
  }
});
