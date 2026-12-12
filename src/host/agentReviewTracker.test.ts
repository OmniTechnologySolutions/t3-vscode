import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { execGit } from "./checkpointRestore.js";
import { pendingChanges } from "./agentReview.js";
import { AgentReviewTracker } from "./agentReviewTracker.js";
import { turnFixture, turnPatch } from "./testing/turnFixture.js";

async function setup(t: { after: (fn: () => Promise<void>) => void }, baseline: string | null = "refs/t3/test/start") {
  const cwd = await mkdtemp(join(tmpdir(), "t3-review-tracker-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await execGit(cwd, ["init", "-q"]);
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src", "example.ts"), "before\n");
  await execGit(cwd, ["add", "-A"]);
  await execGit(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"]);
  await execGit(cwd, ["update-ref", "refs/t3/test/start", (await execGit(cwd, ["rev-parse", "HEAD^{tree}"])).toString().trim()]);
  const requests: Array<{ baseRef: string; headRef: string }> = [];
  let changes = 0;
  const tracker = new AgentReviewTracker({
    findTurnBaseline: async () => baseline,
    getSavedTurnDiff: async (input) => { requests.push(input); return turnPatch; },
  }, execGit, () => { changes += 1; }, (error) => { throw error; });
  const at = (turn: number): OrchestrationV2ThreadProjection => {
    const projection = turnFixture("first", turn);
    return { ...projection, checkpointScopes: projection.checkpointScopes.map((scope) => ({ ...scope, cwd: cwd as typeof scope.cwd })) };
  };
  return { cwd, tracker, at, requests, changes: () => changes };
}

test("turns finished before a conversation is first seen are never back-filled", async (t) => {
  const { tracker, at, requests } = await setup(t);
  tracker.observe(at(2));
  await tracker.idle();
  assert.deepEqual(tracker.reviews(), []);
  assert.equal(requests.length, 0);
});

test("a turn that finishes while open joins the review from its start snapshot", async (t) => {
  const { cwd, tracker, at, requests, changes } = await setup(t);
  tracker.observe(at(1));
  await writeFile(join(cwd, "src", "example.ts"), "after\n");
  tracker.observe(at(2));
  tracker.observe(at(2));
  await tracker.idle();
  assert.deepEqual(requests, [{ cwd, baseRef: "refs/t3/test/start", headRef: "refs/t3/checkpoints/first/2" }], "each turn is recorded once");
  assert.deepEqual(tracker.reviews().map((review) => review.threadId), ["first"]);
  assert.ok(changes() > 0);
  assert.deepEqual((await pendingChanges(execGit, cwd, "first")).map((file) => file.path), ["src/example.ts"]);
});

test("an existing review is picked up again when the conversation is reopened", async (t) => {
  const { cwd, tracker, at } = await setup(t);
  tracker.observe(at(1));
  await writeFile(join(cwd, "src", "example.ts"), "after\n");
  tracker.observe(at(2));
  await tracker.idle();
  const reopened = new AgentReviewTracker({ findTurnBaseline: async () => null, getSavedTurnDiff: async () => "" }, execGit, () => undefined);
  reopened.observe(at(2));
  await reopened.idle();
  assert.deepEqual(reopened.reviews().map((review) => review.cwd), [cwd]);
});

test("a turn without a start snapshot is skipped rather than blamed on the agent", async (t) => {
  const { tracker, at, requests } = await setup(t, null);
  tracker.observe(at(1));
  tracker.observe(at(2));
  await tracker.idle();
  assert.equal(requests.length, 0);
  assert.deepEqual(tracker.reviews(), []);
});
