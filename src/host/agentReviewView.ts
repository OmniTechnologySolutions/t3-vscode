import { unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import * as vscode from "vscode";
import { acceptPaths, editedSinceAgent, pendingChanges, rejectPaths, reviewedContents, type PendingFile } from "./agentReview.js";
import type { AgentReviewTracker, TrackedReview } from "./agentReviewTracker.js";
import { execGit, nodeIo } from "./checkpointRestore.js";

/** What the review view needs from the rest of the extension. */
export interface AgentReviewHost {
  checkoutBusy(cwd: string): boolean;
  latestCheckpointRef(threadId: string, cwd: string): Promise<string | null>;
}

const SCHEME = "t3-reviewed";
type ThreadNode = { kind: "thread"; review: TrackedReview; files: ReadonlyArray<PendingFile> };
type FileNode = { kind: "file"; review: TrackedReview; file: PendingFile };
type Node = ThreadNode | FileNode;

const io = { ...nodeIo, remove: async (path: string) => { await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); } };
const fileUri = (review: TrackedReview, path: string) => vscode.Uri.file(join(review.cwd, path));
const reviewedUri = (review: TrackedReview, path: string, version: number) =>
  vscode.Uri.from({ scheme: SCHEME, path: `/${path}`, query: new URLSearchParams({ thread: review.threadId, cwd: review.cwd, v: String(version) }).toString() });

/**
 * The "Agent Changes" view: for each local conversation with unreviewed agent changes, its files,
 * with Accept, Reject and a diff of the reviewed copy against the real file.
 */
export class AgentReviewView implements vscode.TreeDataProvider<Node>, vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly contentChanged = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.contentChanged.event;
  private readonly status = vscode.window.createStatusBarItem("t3-vscode.agentReview", vscode.StatusBarAlignment.Left, 50);
  private readonly disposables: vscode.Disposable[] = [];
  private pending = new Map<string, ReadonlyArray<PendingFile>>();
  private version = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly tracker: AgentReviewTracker;
  private readonly host: AgentReviewHost;

  constructor(tracker: AgentReviewTracker, host: AgentReviewHost) {
    this.tracker = tracker; this.host = host;
    this.status.name = "Omni for T3 Code: agent changes";
    this.status.command = "t3-vscode.agentReview.focus";
    this.disposables.push(this.status, this.changed, this.contentChanged,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      vscode.window.registerTreeDataProvider("t3.agentChanges", this),
      vscode.workspace.onDidSaveTextDocument(() => this.scheduleRefresh()),
      vscode.workspace.onDidCreateFiles(() => this.scheduleRefresh()),
      vscode.workspace.onDidDeleteFiles(() => this.scheduleRefresh()),
      vscode.workspace.onDidRenameFiles(() => this.scheduleRefresh()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateEditorContext()),
      vscode.commands.registerCommand("t3-vscode.agentReview.focus", () => vscode.commands.executeCommand("t3.agentChanges.focus")),
      vscode.commands.registerCommand("t3-vscode.agentReview.refresh", () => this.refresh()),
      vscode.commands.registerCommand("t3-vscode.agentReview.openDiff", (node?: Node) => this.run(() => this.openDiff(node))),
      vscode.commands.registerCommand("t3-vscode.agentReview.accept", (node?: Node | vscode.Uri) => this.run(() => this.accept(node))),
      vscode.commands.registerCommand("t3-vscode.agentReview.reject", (node?: Node | vscode.Uri) => this.run(() => this.reject(node))),
      vscode.commands.registerCommand("t3-vscode.agentReview.acceptAll", (node?: Node) => this.run(() => this.accept(node ?? "all"))),
      vscode.commands.registerCommand("t3-vscode.agentReview.rejectAll", (node?: Node) => this.run(() => this.reject(node ?? "all"))));
    void this.refresh();
  }

  dispose(): void { clearTimeout(this.refreshTimer); for (const disposable of this.disposables) disposable.dispose(); }

  /** Called when the tracker records a turn or finds or forgets a review. */
  async trackerChanged(recordedThreadId?: string): Promise<void> {
    await this.refresh();
    if (!recordedThreadId || !vscode.workspace.getConfiguration("t3-vscode").get<boolean>("agentReview.openDiffOnTurnEnd", false)) return;
    const review = this.tracker.review(recordedThreadId), file = this.pending.get(recordedThreadId)?.[0];
    if (review && file) await this.run(() => this.openDiff({ kind: "file", review, file }));
  }

  scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { void this.refresh(); }, 300);
  }

  async refresh(): Promise<void> {
    const next = new Map<string, ReadonlyArray<PendingFile>>();
    for (const review of this.tracker.reviews()) {
      try { const files = await pendingChanges(execGit, review.cwd, review.threadId); if (files.length) next.set(review.threadId, files); }
      catch { /* a checkout that moved or was deleted simply has nothing to review */ }
    }
    this.pending = next;
    const count = [...next.values()].reduce((sum, files) => sum + files.length, 0);
    void vscode.commands.executeCommand("setContext", "t3.agentReview.hasChanges", count > 0);
    if (count) {
      this.status.text = `$(diff) Agent changes: ${count} ${count === 1 ? "file" : "files"}`;
      this.status.tooltip = "Review what the agent changed: accept or reject each file.";
      this.status.show();
    } else this.status.hide();
    this.version += 1;
    this.changed.fire(undefined);
    this.updateEditorContext();
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "thread") {
      const item = new vscode.TreeItem(node.review.title || "Untitled session", vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${node.files.length} ${node.files.length === 1 ? "file" : "files"}`;
      item.contextValue = "agentReviewThread";
      item.iconPath = new vscode.ThemeIcon("comment-discussion");
      item.tooltip = node.review.cwd;
      return item;
    }
    const { file } = node;
    const item = new vscode.TreeItem(fileUri(node.review, file.path), vscode.TreeItemCollapsibleState.None);
    item.label = basename(file.path);
    const folder = dirname(file.path);
    const counts = file.binary ? "binary" : `+${file.additions} −${file.deletions}`;
    item.description = `${folder === "." ? "" : `${folder} · `}${file.status === "added" ? "new · " : file.status === "deleted" ? "deleted · " : ""}${counts}`;
    item.contextValue = file.binary ? "agentReviewFileBinary" : "agentReviewFile";
    item.command = { command: "t3-vscode.agentReview.openDiff", title: "Open diff", arguments: [node] };
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.tracker.reviews().flatMap((review) => { const files = this.pending.get(review.threadId); return files ? [{ kind: "thread" as const, review, files }] : []; });
    return node.kind === "thread" ? node.files.map((file) => ({ kind: "file" as const, review: node.review, file })) : [];
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const query = new URLSearchParams(uri.query);
    const bytes = await reviewedContents(execGit, query.get("cwd") ?? "", query.get("thread") ?? "", uri.path.slice(1));
    return bytes?.toString("utf8") ?? "";
  }

  /** The tree node for a file shown in the active editor, so diff-title buttons can act on it. */
  private nodeForUri(uri: vscode.Uri | undefined): FileNode | undefined {
    if (!uri) return undefined;
    for (const review of this.tracker.reviews()) for (const file of this.pending.get(review.threadId) ?? []) {
      if (uri.scheme === "file" && fileUri(review, file.path).fsPath === uri.fsPath) return { kind: "file", review, file };
      if (uri.scheme === SCHEME && uri.path.slice(1) === file.path && new URLSearchParams(uri.query).get("thread") === review.threadId) return { kind: "file", review, file };
    }
    return undefined;
  }

  private updateEditorContext(): void {
    void vscode.commands.executeCommand("setContext", "t3.agentReview.activeFilePending", !!this.nodeForUri(vscode.window.activeTextEditor?.document.uri));
  }

  private resolveFile(node: Node | vscode.Uri | undefined): FileNode | undefined {
    if (node instanceof vscode.Uri) return this.nodeForUri(node);
    if (node?.kind === "file") return node;
    return node ? undefined : this.nodeForUri(vscode.window.activeTextEditor?.document.uri);
  }

  /** The files an action applies to, grouped by conversation. */
  private targets(node: Node | vscode.Uri | "all" | undefined): Array<{ review: TrackedReview; files: PendingFile[] }> {
    if (node === "all") return this.tracker.reviews().flatMap((review) => { const files = this.pending.get(review.threadId); return files?.length ? [{ review, files: [...files] }] : []; });
    if (node && !(node instanceof vscode.Uri) && node.kind === "thread") return [{ review: node.review, files: [...(this.pending.get(node.review.threadId) ?? [])] }];
    const file = this.resolveFile(node);
    return file ? [{ review: file.review, files: [file.file] }] : [];
  }

  private async openDiff(node: Node | undefined): Promise<void> {
    const target = node?.kind === "file" ? node : node?.kind === "thread" ? { kind: "file" as const, review: node.review, file: node.files[0]! } : this.resolveFile(undefined);
    if (!target?.file) return;
    if (target.file.binary) { await vscode.window.showInformationMessage(`${target.file.path} is a binary file. Accept or reject it as a whole.`); return; }
    const right = target.file.status === "deleted" ? reviewedUri(target.review, target.file.path, -1).with({ path: "/dev/null" }) : fileUri(target.review, target.file.path);
    await vscode.commands.executeCommand("vscode.diff", reviewedUri(target.review, target.file.path, this.version), right,
      `${target.file.path} · reviewed ↔ now (${target.review.title || "agent changes"})`, { preview: true });
  }

  private async unsaved(files: ReadonlyArray<{ review: TrackedReview; files: PendingFile[] }>): Promise<string[]> {
    const paths = new Set(files.flatMap(({ review, files }) => files.map((file) => fileUri(review, file.path).fsPath)));
    return vscode.workspace.textDocuments.filter((document) => document.isDirty && document.uri.scheme === "file" && paths.has(document.uri.fsPath)).map((document) => vscode.workspace.asRelativePath(document.uri));
  }

  private async accept(node: Node | vscode.Uri | "all" | undefined): Promise<void> {
    const targets = this.targets(node);
    if (!targets.length) return;
    const dirty = await this.unsaved(targets);
    if (dirty.length) { await vscode.window.showWarningMessage(`Save ${dirty.join(", ")} first, so what you accept is what is on disk.`); return; }
    for (const { review, files } of targets) await acceptPaths(execGit, review.cwd, review.threadId, files.map((file) => file.path));
    await this.closeDiffs(targets);
    await this.refresh();
  }

  private async reject(node: Node | vscode.Uri | "all" | undefined): Promise<void> {
    const targets = this.targets(node);
    if (!targets.length) return;
    const busy = targets.find(({ review }) => this.host.checkoutBusy(review.cwd));
    if (busy) { await vscode.window.showWarningMessage(`Wait for "${busy.review.title || "the conversation"}" to finish responding before rejecting its changes.`); return; }
    const dirty = await this.unsaved(targets);
    if (dirty.length) { await vscode.window.showWarningMessage(`Save or revert ${dirty.join(", ")} before rejecting it.`); return; }
    const total = targets.reduce((sum, { files }) => sum + files.length, 0);
    const edited: Array<{ review: TrackedReview; paths: string[] }> = [];
    for (const { review, files } of targets) {
      const latest = await this.host.latestCheckpointRef(review.threadId, review.cwd);
      const paths = latest ? await editedSinceAgent(execGit, review.cwd, latest, files.map((file) => file.path)) : [];
      if (paths.length) edited.push({ review, paths });
    }
    const editedPaths = edited.flatMap(({ paths }) => paths);
    let keepYours = false;
    if (editedPaths.length) {
      const keep = "Reject, keep mine as .yours", discard = "Reject and discard mine";
      const choice = await vscode.window.showWarningMessage(`You also edited ${editedPaths.join(", ")} after the agent. Rejecting puts the reviewed version back.`, { modal: true }, keep, discard);
      if (!choice) return;
      keepYours = choice === keep;
    } else if (total > 1) {
      const choice = await vscode.window.showWarningMessage(`Reject the agent's changes to ${total} files? They go back to the reviewed version.`, { modal: true }, "Reject");
      if (choice !== "Reject") return;
    }
    const kept: string[] = [];
    for (const { review, files } of targets) {
      const keep = keepYours ? edited.find((entry) => entry.review.threadId === review.threadId)?.paths ?? [] : [];
      const results = await rejectPaths(execGit, io, { cwd: review.cwd, threadId: review.threadId, paths: files.map((file) => file.path), keepYours: keep });
      kept.push(...results.flatMap((result) => result.yoursPath ? [result.yoursPath] : []));
    }
    await this.closeDiffs(targets);
    await this.refresh();
    if (kept.length) void vscode.window.showInformationMessage(`Your versions are saved beside the files: ${kept.join(", ")}.`);
  }

  /** A reviewed file's open diff would compare against an out-of-date copy, so it closes. */
  private async closeDiffs(targets: ReadonlyArray<{ review: TrackedReview; files: PendingFile[] }>): Promise<void> {
    const done = new Set(targets.flatMap(({ review, files }) => files.map((file) => `${review.threadId}\0${file.path}`)));
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => {
      if (!(tab.input instanceof vscode.TabInputTextDiff) || tab.input.original.scheme !== SCHEME) return false;
      return done.has(`${new URLSearchParams(tab.input.original.query).get("thread")}\0${tab.input.original.path.slice(1)}`);
    });
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  }

  private async run(action: () => Promise<void>): Promise<void> {
    try { await action(); }
    catch (cause) { await vscode.window.showErrorMessage(`Agent changes: ${cause instanceof Error ? cause.message : String(cause)}`); }
  }
}
