import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

test("independent auto-stop script calls the monitor endpoint with its token", async () => {
  let received = false;
  const server = createServer((request, response) => {
    received = request.method === "POST"
      && request.url === "/api/runpod/auto-stop"
      && request.headers["x-auto-stop-token"] === "test-monitor-token";
    response.writeHead(received ? 200 : 403, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: received }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const script = path.resolve("scripts/auto-stop.sh");
  const child = spawn("bash", [script], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      RUNPOD_AUTO_STOP_TOKEN: "test-monitor-token"
    }
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "close");
  server.close();
  assert.equal(code, 0, stderr);
  assert.equal(received, true);
  assert.deepEqual(JSON.parse(stdout), { ok: true });
});
