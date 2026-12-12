import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execGit, nodeIo } from "./checkpointRestore.js";
import { acceptPaths, clearReview, editedSinceAgent, hasReview, pendingChanges, recordTurn, rejectPaths, reviewedContents } from "./agentReview.js";

const io = { ...nodeIo, remove: (path: string) => unlink(path) };
const T = "thread-1";

/** A repository with `a.txt` and `b.txt` committed, plus a turn-start snapshot ref. */
async function repo(t: { after: (fn: () => Promise<void>) => void }) {
  const cwd = await mkdtemp(join(tmpdir(), "t3-agent-review-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execGit(cwd, args);
  await git("init", "-q");
  await git("config", "core.autocrlf", "false");
  await writeFile(join(cwd, "a.txt"), "one\ntwo\n");
  await writeFile(join(cwd, "b.txt"), "bee\n");
  await git("add", "-A");
  await git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  const tree = (await git("rev-parse", "HEAD^{tree}")).toString().trim();
  await git("update-ref", "refs/t3/test/start", tree);
  const snapshot = async (name: string) => {
    // Like a T3 checkpoint: the whole working tree, written without touching the real index.
    const env = { GIT_INDEX_FILE: join(cwd, ".git", `index-${name}`) };
    await execGit(cwd, ["read-tree", "HEAD"], { env });
    await execGit(cwd, ["add", "-A"], { env });
    const id = (await execGit(cwd, ["write-tree"], { env })).toString().trim();
    await git("update-ref", `refs/t3/test/${name}`, id);
    return `refs/t3/test/${name}`;
  };
  return { cwd, write: (path: string, data: string) => writeFile(join(cwd, path), data), read: (path: string) => readFile(join(cwd, path), "utf8"), snapshot };
}

test("nothing is pending before a turn is recorded", async (t) => {
  const { cwd, write } = await repo(t);
  await write("a.txt", "changed\n");
  assert.equal(await hasReview(execGit, cwd, T), false);
  assert.deepEqual(await pendingChanges(execGit, cwd, T), []);
});

test("agent changes across turns add up, and the user's edits to other files are excluded", async (t) => {
  const { cwd, write } = await repo(t);
  await write("a.txt", "one\ntwo\nthree\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt"] });
  await write("new.txt", "fresh\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["new.txt"] });
  await write("b.txt", "user edit\n");
  assert.deepEqual(await pendingChanges(execGit, cwd, T), [
    { path: "a.txt", status: "modified", additions: 1, deletions: 0, binary: false },
    { path: "new.txt", status: "added", additions: 1, deletions: 0, binary: false },
  ]);
});

test("a file put back by hand drops out of the review", async (t) => {
  const { cwd, write } = await repo(t);
  await write("a.txt", "agent\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt"] });
  await write("a.txt", "one\ntwo\n");
  assert.deepEqual(await pendingChanges(execGit, cwd, T), []);
  await write("a.txt", "again\n");
  assert.deepEqual(await pendingChanges(execGit, cwd, T), [], "a dropped path is no longer tracked");
});

test("accept marks a file reviewed without touching it", async (t) => {
  const { cwd, write, read } = await repo(t);
  await write("a.txt", "agent a\n");
  await write("b.txt", "agent b\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt", "b.txt"] });
  await acceptPaths(execGit, cwd, T, ["a.txt"]);
  assert.equal(await read("a.txt"), "agent a\n");
  assert.deepEqual((await pendingChanges(execGit, cwd, T)).map((file) => file.path), ["b.txt"]);
  assert.equal((await reviewedContents(execGit, cwd, T, "a.txt"))?.toString(), "agent a\n");
  await write("a.txt", "agent a, next turn\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt"] });
  const a = (await pendingChanges(execGit, cwd, T)).find((file) => file.path === "a.txt");
  assert.deepEqual(a && [a.additions, a.deletions], [1, 1], "the next turn is compared with the accepted content");
});

test("reject restores modified and deleted files and removes created ones", async (t) => {
  const { cwd, write, read } = await repo(t);
  await write("a.txt", "agent\n");
  await unlink(join(cwd, "b.txt"));
  await write("new.txt", "fresh\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt", "b.txt", "new.txt"] });
  assert.deepEqual((await pendingChanges(execGit, cwd, T)).map((file) => [file.path, file.status]), [["a.txt", "modified"], ["b.txt", "deleted"], ["new.txt", "added"]]);
  await rejectPaths(execGit, io, { cwd, threadId: T, paths: ["a.txt", "b.txt", "new.txt"] });
  assert.equal(await read("a.txt"), "one\ntwo\n");
  assert.equal(await read("b.txt"), "bee\n");
  await assert.rejects(read("new.txt"));
  assert.deepEqual(await pendingChanges(execGit, cwd, T), []);
});

test("edits made after the agent are detected, and reject can keep them as .yours", async (t) => {
  const { cwd, write, read, snapshot } = await repo(t);
  await write("a.txt", "agent\n");
  await write("b.txt", "agent b\n");
  const latest = await snapshot("latest");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt", "b.txt"] });
  await write("a.txt", "agent plus mine\n");
  assert.deepEqual(await editedSinceAgent(execGit, cwd, latest, ["a.txt", "b.txt"]), ["a.txt"]);
  const results = await rejectPaths(execGit, io, { cwd, threadId: T, paths: ["a.txt"], keepYours: ["a.txt"] });
  assert.deepEqual(results, [{ path: "a.txt", yoursPath: "a.txt.yours" }]);
  assert.equal(await read("a.txt"), "one\ntwo\n");
  assert.equal(await read("a.txt.yours"), "agent plus mine\n");
});

test("binary files are reported as binary", async (t) => {
  const { cwd } = await repo(t);
  await writeFile(join(cwd, "image.bin"), Buffer.from([0, 1, 2, 0, 255]));
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["image.bin"] });
  assert.deepEqual(await pendingChanges(execGit, cwd, T), [{ path: "image.bin", status: "added", additions: 0, deletions: 0, binary: true }]);
});

test("paths in folders and with spaces work", async (t) => {
  const { cwd, write } = await repo(t);
  await execGit(cwd, ["-c", "core.quotepath=false", "status"]);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(cwd, "src", "deep dir"), { recursive: true });
  await write("src/deep dir/file name.ts", "x\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["src/deep dir/file name.ts"] });
  assert.deepEqual((await pendingChanges(execGit, cwd, T)).map((file) => file.path), ["src/deep dir/file name.ts"]);
  await rejectPaths(execGit, io, { cwd, threadId: T, paths: ["src/deep dir/file name.ts"] });
  assert.deepEqual(await pendingChanges(execGit, cwd, T), []);
});

test("clearing ends the review", async (t) => {
  const { cwd, write } = await repo(t);
  await write("a.txt", "agent\n");
  await recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/start", paths: ["a.txt"] });
  await clearReview(execGit, cwd, T);
  assert.equal(await hasReview(execGit, cwd, T), false);
  assert.deepEqual(await pendingChanges(execGit, cwd, T), []);
});

test("a missing start snapshot is an error", async (t) => {
  const { cwd } = await repo(t);
  await assert.rejects(recordTurn(execGit, { cwd, threadId: T, baseRef: "refs/t3/test/missing", paths: ["a.txt"] }), /start snapshot/);
});
