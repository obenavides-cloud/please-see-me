import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { resumePod } from "../server/runpod.js";

test("recovery leaves an already-running Pod alone", async () => {
  const previous = {
    apiKey: process.env.RUNPOD_API_KEY,
    apiUrl: process.env.RUNPOD_API_URL
  };
  const operations = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    operations.push(JSON.parse(Buffer.concat(chunks).toString("utf8")).query);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      data: {
        myself: {
          pods: [{ id: "running-pod", name: "Running", desiredStatus: "RUNNING", runtime: { uptimeInSeconds: 30 } }]
        }
      }
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.RUNPOD_API_KEY = "mock-key";
  process.env.RUNPOD_API_URL = `http://127.0.0.1:${server.address().port}/graphql`;
  try {
    const pod = await resumePod("running-pod");
    assert.equal(pod.desiredStatus, "RUNNING");
    assert.equal(operations.length, 1);
    assert.match(operations[0], /query Pods/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous.apiKey === undefined) delete process.env.RUNPOD_API_KEY;
    else process.env.RUNPOD_API_KEY = previous.apiKey;
    if (previous.apiUrl === undefined) delete process.env.RUNPOD_API_URL;
    else process.env.RUNPOD_API_URL = previous.apiUrl;
  }
});
