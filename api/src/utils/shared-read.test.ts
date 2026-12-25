import assert from "node:assert/strict";
import { test } from "node:test";
import { SharedRead } from "./shared-read.js";

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("changes during a slow read cause one more read, not one for each change", async () => {
  const finish: Array<(value: string) => void> = [];
  const shared = new SharedRead<string>(60_000, () => new Promise((resolve) => { finish.push(resolve); }));

  const first = shared.get();
  const polls: Array<Promise<string>> = [];
  for (let change = 0; change < 5; change += 1) {
    shared.clear();
    polls.push(shared.get());
  }
  await settled();
  assert.equal(finish.length, 1, "the running read is not joined by others");

  finish[0]("before the changes");
  assert.equal(await first, "before the changes");
  await settled();
  assert.equal(finish.length, 2);
  finish[1]("after the changes");
  assert.deepEqual(new Set(await Promise.all(polls)), new Set(["after the changes"]));
  assert.equal(await shared.get(), "after the changes");
  assert.equal(finish.length, 2);
});

test("the latest answer does not wait for a new one", async () => {
  const finish: Array<(value: string) => void> = [];
  const shared = new SharedRead<string>(0, () => new Promise((resolve) => { finish.push(resolve); }));
  const first = shared.latest();
  finish[0]("old");
  assert.equal(await first, "old");
  await settled();

  assert.equal(await shared.latest(), "old");
  await settled();
  assert.equal(finish.length, 2, "a new read has started");
  finish[1]("new");
  await settled();
  assert.equal(await shared.latest(), "new");
});

test("a read that fails is tried again by the next caller", async () => {
  let reads = 0;
  const shared = new SharedRead(60_000, async () => {
    reads += 1;
    if (reads === 1) throw new Error("busy");
    return reads;
  });
  await assert.rejects(shared.get(), /busy/);
  await settled();
  assert.equal(await shared.get(), 2);
});
