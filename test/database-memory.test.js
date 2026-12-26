import test from "node:test";
import assert from "node:assert/strict";

import { MemoryDatabase } from "../src/database.js";

test("new state is invisible until a mutation commits and is discarded on failure", async () => {
  const database = new MemoryDatabase();
  let visible;
  await assert.rejects(database.mutateState("test", { count: 1 }, async () => {
    visible = await database.readState("test");
    throw new Error("cancelled");
  }), /cancelled/);
  assert.equal(visible, null);
  assert.equal(await database.readState("test"), null);
  const committed = await database.mutateState("test", { count: 2 }, () => ({}));
  assert.equal(committed.revision, 1);
  assert.deepEqual(committed.value, { count: 2 });
});

test("MemoryDatabase preserves MySQL-style revision conflicts across queued writes", async () => {
  const database = new MemoryDatabase();
  await database.createState("state", { count: 0 });
  let releaseMutation;
  let mutationStarted;
  const started = new Promise((resolve) => { mutationStarted = resolve; });
  const release = new Promise((resolve) => { releaseMutation = resolve; });
  const mutation = database.mutateState("state", { count: 0 }, async (value) => {
    mutationStarted();
    await release;
    return { value: { count: value.count + 1 } };
  });
  await started;
  const replacement = database.replaceState("state", 1, { count: 99 });
  releaseMutation();
  await mutation;
  await assert.rejects(
    () => replacement,
    (error) => error.code === "STATE_CONFLICT" && error.status === 409,
  );
  assert.deepEqual((await database.readState("state")).value, { count: 1 });
});

test("MemoryDatabase rejects a second deployment lock instead of queuing it", async () => {
  const database = new MemoryDatabase();
  let releaseLock;
  let firstEntered;
  const entered = new Promise((resolve) => { firstEntered = resolve; });
  const hold = new Promise((resolve) => { releaseLock = resolve; });
  const first = database.withLock("deployment", async () => {
    firstEntered();
    await hold;
  });
  await entered;
  await assert.rejects(
    () => database.withLock("deployment", async () => undefined),
    (error) => error.code === "DEPLOYMENT_LOCKED" && error.status === 409,
  );
  releaseLock();
  await first;
});

test("paired replacements publish both rows together and reject either stale revision", async () => {
  const database = new MemoryDatabase();
  const a = await database.createState("a", "old a");
  const b = await database.createState("b", "old b");
  const other = { key: "a", value: "new a", expectedRevision: 1 };
  for (const [primary, companion] of [[1, 2], [2, 1]]) {
    await assert.rejects(database.replaceState("b", primary, "new b", { ...other, expectedRevision: companion }),
      { code: "STATE_CONFLICT" });
    assert.deepEqual(await database.readState("a"), a);
    assert.deepEqual(await database.readState("b"), b);
  }
  await assert.rejects(database.replaceState("a", 1, "new a", other), /重复替换/);
  await assert.rejects(database.replaceState("b", 1, { forbidden: () => {} }, other), { name: "DataCloneError" });
  assert.deepEqual(await database.readState("a"), a);
  const result = await database.replaceState("b", 1, "new b", other);
  assert.deepEqual(result, { revision: 2, value: "new b" });
  assert.deepEqual(await database.readState("a"), { revision: 2, value: "new a" });
  assert.deepEqual(await database.readState("b"), result);
});

test("reversed CAS pairs do not deadlock and confirmation waits for a pending write", { timeout: 2000 }, async () => {
  const database = new MemoryDatabase();
  for (const key of ["a", "b"]) await database.createState(key, 0);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const held = database.mutateState("a", 0, async () => {
    entered.resolve();
    await release.promise;
    return { result: null };
  });
  await entered.promise;
  const commit = (key, other, value) => database.replaceState(key, 1, value, { key: other, value, expectedRevision: 1 });
  const first = commit("a", "b", 1);
  const second = commit("b", "a", 2);
  const confirmation = database.readState("a", { waitForWriter: true });
  assert.equal((await database.readState("a")).value, 0);
  release.resolve();
  await Promise.all([held, first, assert.rejects(second, { code: "STATE_CONFLICT" })]);
  assert.equal((await confirmation).value, 1);
  assert.equal((await database.readState("b")).value, 1);
});

test("confirmation of a later companion waits for the whole queued transaction, including an insert", async () => {
  const database = new MemoryDatabase();
  await database.createState("a", { version: 1 });
  const held = Promise.withResolvers();
  const pause = database.mutateState("a", null, async () => {
    await held.promise;
    return {};
  });
  const archive = { key: "z", expectedRevision: 0, value: { version: 1 } };
  const replacement = database.replaceState("a", 1, { version: 2 }, archive);
  const readArchive = database.readState("z", { waitForWriter: true });
  archive.value.version = 99;
  assert.equal(await database.readState("z"), null);
  held.resolve();
  await Promise.all([pause, replacement]);
  assert.deepEqual(await readArchive, { revision: 1, value: { version: 1 } });
  await assert.rejects(database.replaceState("a", 2, { version: 3 }, archive), { code: "STATE_CONFLICT" });
  assert.deepEqual(await database.readState("A"), { revision: 2, value: { version: 2 } });
});

test("concurrent mutation failure does not poison following writes or leak partial changes", async () => {
  const database = new MemoryDatabase();
  await database.createState("shared", { count: 0 });
  const operations = await Promise.allSettled(Array.from({ length: 200 }, (_, index) =>
    database.mutateState("shared", {}, async current => {
      current.count++;
      await Promise.resolve();
      if (index % 10 === 0) throw new Error("simulated cancellation");
      return { value: current };
    })));
  assert.equal(operations.filter(result => result.status === "rejected").length, 20);
  assert.deepEqual(await database.readState("shared"), { revision: 181, value: { count: 180 } });
});
