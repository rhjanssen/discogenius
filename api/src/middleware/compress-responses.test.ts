import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { compressResponses } from "./compress-responses.js";

test("a large answer is compressed, an event stream arrives at once", async (t) => {
  const app = express();
  app.use(compressResponses);
  app.get("/page", (_req, res) => { res.json({ rows: Array(1000).fill("Symphonie nr. 7") }); });
  app.get("/events", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: hello\n\n");
  });
  const server = app.listen(0);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const page = await fetch(`${base}/page`, { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(page.headers.get("content-encoding"), "gzip");
  assert.equal(((await page.json()) as { rows: string[] }).rows.length, 1000);

  const events = await fetch(`${base}/events`, { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(events.headers.get("content-encoding"), null);
  const first = await events.body!.getReader().read();
  assert.equal(new TextDecoder().decode(first.value), "data: hello\n\n");
});
