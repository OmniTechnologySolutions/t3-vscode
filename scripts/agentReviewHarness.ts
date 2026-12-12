/**
 * Extension entry for `verify-agent-review.mjs`: runs the real Agent Changes view and commands in
 * real VS Code against a prepared Git repository, without a T3 server or provider. Two synthetic
 * turns are observed, so the second is recorded exactly as a finished turn is in the extension.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { AgentReviewTracker } from "../src/host/agentReviewTracker.js";
import { AgentReviewView } from "../src/host/agentReviewView.js";
import { execGit } from "../src/host/checkpointRestore.js";
import { turnFixture } from "../src/host/testing/turnFixture.js";

export async function activate(context: vscode.ExtensionContext) {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!cwd) throw new Error("Open the prepared repository as the workspace.");
  const patch = await readFile(join(cwd, ".git", "agent-review-turn.patch"), "utf8");
  const tracker = new AgentReviewTracker({
    findTurnBaseline: async () => "refs/t3/test/start",
    getSavedTurnDiff: async () => patch,
  }, execGit, (threadId) => { void view.trackerChanged(threadId); }, (error) => { void vscode.window.showErrorMessage(String(error)); });
  const view = new AgentReviewView(tracker, { checkoutBusy: () => false, latestCheckpointRef: async () => "refs/t3/test/latest" });
  context.subscriptions.push(view);
  const at = (turn: number): OrchestrationV2ThreadProjection => {
    const projection = turnFixture("review", turn);
    return { ...projection, thread: { ...projection.thread, title: "Fix the greeting" },
      checkpointScopes: projection.checkpointScopes.map((scope) => ({ ...scope, cwd: cwd as typeof scope.cwd })) };
  };
  tracker.observe(at(1));
  tracker.observe(at(2));
  await tracker.idle();
}

export function deactivate() {}
