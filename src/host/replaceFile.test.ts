import assert from "node:assert/strict";
import test from "node:test";
import { replaceFile } from "./replaceFile.js";

const failing = (codes: string[]) => { const calls: string[] = []; return { calls, rename: (async (from: string, to: string) => {
  calls.push(`${from}->${to}`); const code = codes.shift(); if (code) throw Object.assign(new Error(code), { code });
}) as never }; };

test("On Windows a briefly locked target is retried until the rename succeeds", async () => {
  const fake = failing(["EPERM", "EBUSY", "EACCES"]);
  await replaceFile("a.tmp", "a", { platform: "win32", rename: fake.rename, delayMs: 0 });
  assert.equal(fake.calls.length, 4);
});

test("Retries stop after the limit, and other errors and other platforms fail at once", async () => {
  const locked = failing(["EPERM", "EPERM", "EPERM"]);
  await assert.rejects(replaceFile("a.tmp", "a", { platform: "win32", rename: locked.rename, attempts: 2, delayMs: 0 }), /EPERM/);
  assert.equal(locked.calls.length, 2);
  const missing = failing(["ENOENT"]);
  await assert.rejects(replaceFile("a.tmp", "a", { platform: "win32", rename: missing.rename, delayMs: 0 }), /ENOENT/);
  assert.equal(missing.calls.length, 1);
  const posix = failing(["EPERM"]);
  await assert.rejects(replaceFile("a.tmp", "a", { platform: "linux", rename: posix.rename, delayMs: 0 }), /EPERM/);
  assert.equal(posix.calls.length, 1);
});
