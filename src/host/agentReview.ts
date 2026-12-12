import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitRunner, RestoreIo } from "./checkpointRestore.js";

/**
 * Review of agent changes for one conversation's local checkout.
 *
 * The reviewed state is a Git tree under `refs/t3/vscode/reviewed/<hash>`; the paths agent turns
 * touched since then are a JSON blob under `refs/t3/vscode/reviewed-paths/<hash>`. Pending changes
 * compare the reviewed tree with the working tree, for those paths only, so the user's edits to
 * other files never show up. Nothing here touches the user's index, branch or HEAD.
 */
const key = (threadId: string) => createHash("sha256").update(threadId).digest("hex");
export const reviewedRef = (threadId: string) => `refs/t3/vscode/reviewed/${key(threadId)}`;
export const reviewedPathsRef = (threadId: string) => `refs/t3/vscode/reviewed-paths/${key(threadId)}`;

export interface PendingFile {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted";
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

const text = (buffer: Buffer) => buffer.toString("utf8").trim();
async function resolveTree(git: GitRunner, cwd: string, ref: string): Promise<string | null> {
  try { return text(await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`])) || null; } catch { return null; }
}
async function readPaths(git: GitRunner, cwd: string, threadId: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse((await git(cwd, ["cat-file", "blob", reviewedPathsRef(threadId)])).toString("utf8"));
    return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === "string") : [];
  } catch { return []; }
}
async function writePaths(git: GitRunner, cwd: string, threadId: string, paths: ReadonlyArray<string>): Promise<void> {
  const unique = [...new Set(paths)].sort();
  if (!unique.length) { await git(cwd, ["update-ref", "-d", reviewedPathsRef(threadId)]).catch(() => undefined); return; }
  const blob = text(await git(cwd, ["hash-object", "-w", "--stdin"], { input: Buffer.from(JSON.stringify(unique), "utf8") }));
  await git(cwd, ["update-ref", reviewedPathsRef(threadId), blob]);
}
const nul = (paths: ReadonlyArray<string>) => Buffer.from(paths.map((path) => `${path}\0`).join(""), "utf8");

/** A tree equal to `base` except that `paths` take their current working-tree content (absent files are removed). */
async function snapshot(git: GitRunner, cwd: string, base: string, paths: ReadonlyArray<string>): Promise<string> {
  if (!paths.length) return base;
  const directory = await mkdtemp(join(tmpdir(), "t3-agent-review-"));
  try {
    const env = { GIT_INDEX_FILE: join(directory, "index") };
    await git(cwd, ["read-tree", base], { env });
    await git(cwd, ["update-index", "--add", "--remove", "-z", "--stdin"], { env, input: nul(paths) });
    return text(await git(cwd, ["write-tree"], { env }));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Whether this conversation has a review in progress. */
export async function hasReview(git: GitRunner, cwd: string, threadId: string): Promise<boolean> {
  return (await resolveTree(git, cwd, reviewedRef(threadId))) !== null;
}

/**
 * Records a finished turn's changed paths. The first recorded turn starts the review from
 * `baseRef`, the turn's start snapshot, so earlier history never shows as pending.
 */
export async function recordTurn(git: GitRunner, input: { readonly cwd: string; readonly threadId: string; readonly baseRef: string; readonly paths: ReadonlyArray<string> }): Promise<void> {
  if (!input.paths.length) return;
  if (!(await hasReview(git, input.cwd, input.threadId))) {
    const base = await resolveTree(git, input.cwd, input.baseRef);
    if (!base) throw new Error("This turn's start snapshot is unavailable.");
    await git(input.cwd, ["update-ref", reviewedRef(input.threadId), base]);
  }
  await writePaths(git, input.cwd, input.threadId, [...(await readPaths(git, input.cwd, input.threadId)), ...input.paths]);
}

function parseStatus(raw: Buffer): Map<string, PendingFile["status"]> {
  const fields = raw.toString("utf8").split("\0"), result = new Map<string, PendingFile["status"]>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const code = fields[index]!, path = fields[index + 1]!;
    if (path) result.set(path, code === "A" ? "added" : code === "D" ? "deleted" : "modified");
  }
  return result;
}
function parseNumstat(raw: Buffer): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const result = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const record of raw.toString("utf8").split("\0").filter(Boolean)) {
    const first = record.indexOf("\t"), second = record.indexOf("\t", first + 1);
    const added = record.slice(0, first), deleted = record.slice(first + 1, second);
    result.set(record.slice(second + 1), { additions: Number(added) || 0, deletions: Number(deleted) || 0, binary: added === "-" });
  }
  return result;
}

/** Files the agent changed that are not reviewed yet. Paths that now match the reviewed state are dropped. */
export async function pendingChanges(git: GitRunner, cwd: string, threadId: string): Promise<PendingFile[]> {
  const reviewed = await resolveTree(git, cwd, reviewedRef(threadId));
  if (!reviewed) return [];
  const paths = await readPaths(git, cwd, threadId);
  if (!paths.length) return [];
  const current = await snapshot(git, cwd, reviewed, paths);
  const diff = (format: string) => git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", format, reviewed, current, "--"]);
  const [statusRaw, numstatRaw] = await Promise.all([diff("--name-status"), diff("--numstat")]);
  const statuses = parseStatus(statusRaw), counts = parseNumstat(numstatRaw);
  const pending = [...statuses].map(([path, status]) => ({ path, status, ...(counts.get(path) ?? { additions: 0, deletions: 0, binary: false }) }));
  const still = new Set(pending.map((file) => file.path));
  if (paths.some((path) => !still.has(path))) await writePaths(git, cwd, threadId, paths.filter((path) => still.has(path)));
  return pending.sort((a, b) => a.path.localeCompare(b.path));
}

/** The reviewed copy of a file, or `null` when the file did not exist at the reviewed state. */
export async function reviewedContents(git: GitRunner, cwd: string, threadId: string, path: string): Promise<Buffer | null> {
  const reviewed = await resolveTree(git, cwd, reviewedRef(threadId));
  if (!reviewed) return null;
  try { return await git(cwd, ["cat-file", "blob", `${reviewed}:${path}`]); } catch { return null; }
}

/** Marks files reviewed by moving the reviewed state to their current content. Never touches the files. */
export async function acceptPaths(git: GitRunner, cwd: string, threadId: string, paths: ReadonlyArray<string>): Promise<void> {
  const reviewed = await resolveTree(git, cwd, reviewedRef(threadId));
  if (!reviewed || !paths.length) return;
  await git(cwd, ["update-ref", reviewedRef(threadId), await snapshot(git, cwd, reviewed, paths)]);
  const accepted = new Set(paths);
  await writePaths(git, cwd, threadId, (await readPaths(git, cwd, threadId)).filter((path) => !accepted.has(path)));
}

/** Paths whose working-tree content differs from `latestRef`, the agent's last checkpoint: the user edited them after the agent. */
export async function editedSinceAgent(git: GitRunner, cwd: string, latestRef: string, paths: ReadonlyArray<string>): Promise<string[]> {
  const latest = await resolveTree(git, cwd, latestRef);
  if (!latest || !paths.length) return [];
  const current = await snapshot(git, cwd, latest, paths);
  return (await git(cwd, ["diff", "--no-renames", "--name-only", "-z", latest, current, "--"])).toString("utf8").split("\0").filter(Boolean);
}

export interface RejectResult { readonly path: string; readonly yoursPath?: string }
/**
 * Puts files back to their reviewed content; a file the agent created is deleted. Files in
 * `keepYours` are first copied to `<path>.yours`.
 */
export async function rejectPaths(git: GitRunner, io: RestoreIo & { readonly remove: (path: string) => Promise<void> }, input: {
  readonly cwd: string; readonly threadId: string; readonly paths: ReadonlyArray<string>; readonly keepYours?: ReadonlyArray<string>;
}): Promise<RejectResult[]> {
  const reviewed = await resolveTree(git, input.cwd, reviewedRef(input.threadId));
  if (!reviewed) throw new Error("This conversation has no changes to review.");
  const keep = new Set(input.keepYours ?? []), results: RejectResult[] = [];
  for (const path of input.paths) {
    let yoursPath: string | undefined;
    if (keep.has(path)) {
      try { const bytes = await io.readFile(join(input.cwd, path)); yoursPath = `${path}.yours`; await io.writeFile(join(input.cwd, yoursPath), bytes); }
      catch { yoursPath = undefined; }
    }
    const inReviewed = text(await git(input.cwd, ["ls-tree", "-z", "--name-only", reviewed, "--", path])).length > 0;
    if (inReviewed) await git(input.cwd, ["restore", `--source=${reviewed}`, "--worktree", "--", path]);
    else await io.remove(join(input.cwd, path));
    results.push(yoursPath ? { path, yoursPath } : { path });
  }
  const rejected = new Set(input.paths);
  await writePaths(git, input.cwd, input.threadId, (await readPaths(git, input.cwd, input.threadId)).filter((path) => !rejected.has(path)));
  return results;
}

/** Ends the review, for example after "Restore files to this point" rewrote the checkout. */
export async function clearReview(git: GitRunner, cwd: string, threadId: string): Promise<void> {
  await git(cwd, ["update-ref", "-d", reviewedRef(threadId)]).catch(() => undefined);
  await git(cwd, ["update-ref", "-d", reviewedPathsRef(threadId)]).catch(() => undefined);
}
