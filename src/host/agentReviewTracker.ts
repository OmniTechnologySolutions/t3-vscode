import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import type { GitRunner } from "./checkpointRestore.js";
import { hasReview, recordTurn } from "./agentReview.js";
import { turnCheckpointRange, turnDiffFiles } from "./turnDiff.js";

export interface AgentReviewPort {
  findTurnBaseline(cwd: string, threadId: string, messageId: string): Promise<string | null>;
  getSavedTurnDiff(input: { cwd: string; baseRef: string; headRef: string }): Promise<string>;
}
export interface TrackedReview { readonly threadId: string; readonly cwd: string; readonly title: string }

/**
 * Records each local turn that finishes while a conversation is open, so its changed files join that
 * conversation's review. Turns that finished before the conversation was first seen are never
 * back-filled; an existing review (from an earlier VS Code session) is picked up again.
 */
export class AgentReviewTracker {
  private readonly seen = new Set<string>();
  private readonly seeded = new Set<string>();
  private readonly tracked = new Map<string, TrackedReview>();
  private queue: Promise<void> = Promise.resolve();

  private readonly port: AgentReviewPort;
  private readonly git: GitRunner;
  private readonly onChange: (recordedThreadId?: string) => void;
  private readonly onError: (error: unknown) => void;
  constructor(port: AgentReviewPort, git: GitRunner, onChange: (recordedThreadId?: string) => void, onError: (error: unknown) => void = () => undefined) {
    this.port = port; this.git = git; this.onChange = onChange; this.onError = onError;
  }

  reviews(): ReadonlyArray<TrackedReview> { return [...this.tracked.values()]; }
  review(threadId: string): TrackedReview | undefined { return this.tracked.get(threadId); }
  forget(threadId: string): void { if (this.tracked.delete(threadId)) this.onChange(); }

  /** Waits for recording work already queued; used by tests and before acting on a review. */
  idle(): Promise<void> { return this.queue; }

  observe(projection: OrchestrationV2ThreadProjection): void {
    const threadId = projection.thread.id as string;
    const finished = projection.checkpoints.filter((checkpoint) => checkpoint.status === "ready" && checkpoint.appRunOrdinal !== null
      && projection.runs.some((run) => run.id === checkpoint.runId && run.status === "completed"));
    if (!this.seeded.has(threadId)) {
      this.seeded.add(threadId);
      for (const checkpoint of finished) this.seen.add(checkpoint.id as string);
      const cwds = [...new Set(projection.checkpointScopes.map((scope) => scope.cwd as string))];
      this.enqueue(async () => {
        for (const cwd of cwds) if (await hasReview(this.git, cwd, threadId)) { this.tracked.set(threadId, { threadId, cwd, title: projection.thread.title }); this.onChange(); return; }
      });
      return;
    }
    for (const checkpoint of finished) {
      if (this.seen.has(checkpoint.id as string)) continue;
      this.seen.add(checkpoint.id as string);
      this.enqueue(() => this.record(projection, checkpoint.id as string));
    }
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error: unknown) => this.onError(error));
  }

  private async record(projection: OrchestrationV2ThreadProjection, checkpointId: string): Promise<void> {
    const threadId = projection.thread.id as string;
    let range: ReturnType<typeof turnCheckpointRange>;
    try { range = turnCheckpointRange(projection, checkpointId); } catch { return; }
    const checkpoint = projection.checkpoints.find((entry) => entry.id === checkpointId);
    const run = projection.runs.find((entry) => entry.id === checkpoint?.runId);
    // Like saved turn diffs, only a turn-start snapshot separates the agent's changes from the user's saved edits.
    // Queued, steered and externally started turns have none and are skipped rather than blamed on the agent.
    const baseRef = run?.userMessageId ? await this.port.findTurnBaseline(range.cwd, threadId, run.userMessageId as string).catch(() => null) : null;
    if (!baseRef) return;
    const files = turnDiffFiles(await this.port.getSavedTurnDiff({ cwd: range.cwd, baseRef, headRef: range.headRef }));
    const paths = [...new Set(files.flatMap((file) => file.oldPath !== file.newPath ? [file.oldPath, file.newPath] : [file.newPath]))].filter((path) => path && path !== "/dev/null");
    if (!paths.length) return;
    await recordTurn(this.git, { cwd: range.cwd, threadId, baseRef, paths });
    this.tracked.set(threadId, { threadId, cwd: range.cwd, title: projection.thread.title });
    this.onChange(threadId);
  }
}
