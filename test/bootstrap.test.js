import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

const exec = promisify(execFile);
const modelNames = [
  "wan2.2_ti2v_5B_fp16.safetensors",
  "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
  "wan2.2_vae.safetensors"
];

test("cold Pod bootstrap links persistent models and starts ComfyUI idempotently", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "psm-bootstrap-"));
  const modelRoot = path.join(temp, "psm-models");
  const comfyRoot = path.join(temp, "comfyui");
  const log = path.join(temp, "bootstrap.log");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let startedPid;
  try {
    await mkdir(modelRoot, { recursive: true });
    await mkdir(comfyRoot, { recursive: true });
    for (const name of modelNames) await writeFile(path.join(modelRoot, name), "existing persistent model");
    const fakeComfy = [
      "import json",
      "import sys",
      "from http.server import BaseHTTPRequestHandler, HTTPServer",
      "class Handler(BaseHTTPRequestHandler):",
      " def do_GET(self):",
      "  self.send_response(200)",
      "  self.send_header('Content-Type', 'application/json')",
      "  self.end_headers()",
      "  body = {'system': {'device_name': 'cold-start-mock'}}",
      "  if self.path == '/object_info':",
      "   body = {",
      "    'UNETLoader': {'input': {'required': {'unet_name': [['wan2.2_ti2v_5B_fp16.safetensors']]}}},",
      "    'CLIPLoader': {'input': {'required': {'clip_name': [['umt5_xxl_fp8_e4m3fn_scaled.safetensors']]}}},",
      "    'VAELoader': {'input': {'required': {'vae_name': [['wan2.2_vae.safetensors']]}}}",
      "   }",
      "  self.wfile.write(json.dumps(body).encode())",
      " def log_message(self, *args): pass",
      `HTTPServer(('127.0.0.1', ${port}), Handler).serve_forever()`
    ].join("\n");
    await writeFile(path.join(comfyRoot, "main.py"), fakeComfy);
    const script = await readFile(path.resolve("scripts/bootstrap-comfy.py"), "utf8");
    const env = {
      ...process.env,
      PSM_MODELS_DIR: modelRoot,
      COMFYUI_ROOT: comfyRoot,
      COMFYUI_PYTHON: "python3",
      COMFYUI_START_ARGS: JSON.stringify(["main.py"]),
      COMFYUI_PORT: String(port),
      COMFYUI_BOOTSTRAP_LOG: log
    };
    const first = JSON.parse((await exec("python3", ["-c", script], { env })).stdout);
    startedPid = first.pid;
    assert.equal(first.started, true);
    for (const [name, folder] of [
      [modelNames[0], "diffusion_models"],
      [modelNames[1], "text_encoders"],
      [modelNames[1], "clip"],
      [modelNames[2], "vae"]
    ]) {
      const link = path.join(comfyRoot, "models", folder, name);
      assert.equal(await readFile(link, "utf8"), "existing persistent model");
    }

    let response;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        response = await fetch(`http://127.0.0.1:${port}/system_stats`);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.ok(response?.ok, "bootstrap should start a previously unavailable ComfyUI process");
    assert.equal((await response.json()).system.device_name, "cold-start-mock");
    const second = JSON.parse((await exec("python3", ["-c", script], { env })).stdout);
    assert.equal(second.started, false);
  } finally {
    if (startedPid) {
      try { process.kill(startedPid, "SIGTERM"); } catch {}
    }
    await rm(temp, { recursive: true, force: true });
  }
});
