import { useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, FolderIcon, GitForkIcon, GitPullRequestIcon, LaptopMinimalIcon, PlayIcon, PlusIcon, ServerIcon, TerminalIcon } from "lucide-react";
import type { HostStateSnapshot, ThreadSummary } from "../../shared/bridge";
import { conversationPullRequests } from "../../shared/pullRequests";
import { useActions } from "../actions";
import { bridge } from "../bridge-client";
import { WorktreePopover } from "./WorktreePopover";

function threadStatusLabel(thread: ThreadSummary): string {
  if (thread.pendingRuntimeRequest) return "Input needed";
  if (thread.activeRunId || thread.status === "running") return "Working";
  if (thread.archived) return "Archived";
  if (thread.settled) return "Settled";
  return "Idle";
}

/** Unified context card for the active session: machine/open actions, project scripts, PRs, and thread lineage. */
export function ThreadContextPopover({ state, anchor, onClose }: {
  readonly state: HostStateSnapshot;
  readonly anchor: HTMLButtonElement;
  readonly onClose: () => void;
}) {
  const run = useActions();
  const thread = state.threads.find((item) => item.id === state.activeThreadId);
  const projectId = thread?.projectId ?? state.draft.projectId;
  const project = state.projects.find((item) => item.id === projectId);
  const checkoutPath = thread?.worktreePath ?? (state.draft.workspace?.type === "existing" ? state.draft.workspace.path : undefined) ?? project?.workspaceRoot;
  const machineLabel = thread?.environmentLabel ?? state.environment?.label ?? state.environments?.local?.label ?? "This computer";
  const isRemote = Boolean(thread?.environmentId && state.environments?.local && thread.environmentLabel) || Boolean(state.remoteSession);

  const settings = state.worktrees?.settings.find((item) => item.projectId === projectId);
  const scripts = settings?.actions ?? [];
  const [addingScript, setAddingScript] = useState(false);
  const [scriptName, setScriptName] = useState("");
  const [scriptCommand, setScriptCommand] = useState("");
  const [savingScript, setSavingScript] = useState(false);

  const prs = thread ? conversationPullRequests(thread) : [];
  const [showAllPrs, setShowAllPrs] = useState(false);
  const visiblePrs = showAllPrs ? prs : prs.slice(0, 1);

  const parent = thread?.parentThreadId ? state.threads.find((item) => item.id === thread.parentThreadId) : undefined;
  const children = thread ? state.threads.filter((item) => item.parentThreadId === thread.id) : [];
  const lineage = [
    ...(parent ? [{ thread: parent, role: "Parent" }] : []),
    ...(thread ? [{ thread, role: "Current" }] : []),
    ...children.map((child) => ({ thread: child, role: child.relationshipToParent === "side-chat" ? "Side chat" : "Subagent" })),
  ];

  const canCheckoutActions = Boolean(projectId && checkoutPath && !isRemote && state.phase === "ready");

  const saveScript = async () => {
    if (!projectId || !settings || !scriptName.trim() || !scriptCommand.trim()) return;
    setSavingScript(true);
    try {
      const next = [...scripts, {
        id: `script-${Date.now().toString(36)}`,
        name: scriptName.trim(),
        command: scriptCommand.trim(),
        icon: "play",
        runOnWorktreeCreate: false,
      }];
      const ok = await run("saveWorktreeSettings", { projectId, settings: { ...settings, actions: next } });
      if (ok) {
        setScriptName("");
        setScriptCommand("");
        setAddingScript(false);
      }
    } finally {
      setSavingScript(false);
    }
  };

  return <WorktreePopover anchor={anchor} title="Session context" onClose={onClose}>
    <div className="thread-context-card">
      <div className="thread-context-section">
        <div className="thread-context-row">
          <span className="thread-context-lead">
            {isRemote ? <ServerIcon size={14} aria-hidden="true" /> : <LaptopMinimalIcon size={14} aria-hidden="true" />}
            <strong>{machineLabel}</strong>
          </span>
          {checkoutPath ? <button type="button" className="icon-button" title={`Open folder: ${checkoutPath}`} aria-label="Open folder in new window" disabled={!canCheckoutActions} onClick={() => { void run("worktreeAction", { projectId, path: checkoutPath, action: "open" }); onClose(); }}><FolderIcon size={14} /></button> : null}
        </div>
        {canCheckoutActions ? <div className="thread-context-actions">
          <button type="button" className="thread-context-action" onClick={() => { void run("worktreeAction", { projectId, path: checkoutPath, action: "terminal" }); onClose(); }}>
            <TerminalIcon size={14} aria-hidden="true" /><span>Open in Terminal</span>
          </button>
          <button type="button" className="thread-context-action" onClick={() => { void run("worktreeAction", { projectId, path: checkoutPath, action: "open" }); onClose(); }}>
            <FolderIcon size={14} aria-hidden="true" /><span>Open in New Window</span>
          </button>
        </div> : null}
        {scripts.map((script) => <button key={script.id} type="button" className="thread-context-action" disabled={!canCheckoutActions} title={script.command} onClick={() => { void run("worktreeAction", { projectId, path: checkoutPath, action: "runAction", actionId: script.id }); onClose(); }}>
          <PlayIcon size={13} aria-hidden="true" /><span>{script.name}</span>
        </button>)}
        {projectId && settings && !isRemote ? (addingScript ? <form className="thread-context-script-form" onSubmit={(event) => { event.preventDefault(); void saveScript(); }}>
          <input type="text" placeholder="Script name (e.g. Test)" aria-label="Script name" value={scriptName} onChange={(event) => setScriptName(event.target.value)} disabled={savingScript} />
          <input type="text" placeholder="Command (e.g. pnpm test)" aria-label="Script command" value={scriptCommand} onChange={(event) => setScriptCommand(event.target.value)} disabled={savingScript} />
          <div className="thread-context-script-buttons">
            <button type="button" className="btn" onClick={() => setAddingScript(false)} disabled={savingScript}>Cancel</button>
            <button type="submit" className="btn primary" disabled={savingScript || !scriptName.trim() || !scriptCommand.trim()}>{savingScript ? "Saving…" : "Add script"}</button>
          </div>
        </form> : <button type="button" className="thread-context-action" onClick={() => setAddingScript(true)}>
          <PlusIcon size={14} aria-hidden="true" /><span>Add project script</span>
        </button>) : null}
      </div>

      {prs.length ? <div className="thread-context-section">
        {visiblePrs.map((pr) => <button key={pr.url} type="button" className="thread-context-action thread-context-pr" title={pr.snapshot?.title ?? pr.url} onClick={() => { void bridge.request("openLink", { href: pr.url, threadId: thread?.id }); onClose(); }}>
          <GitPullRequestIcon size={14} aria-hidden="true" />
          <span className="thread-context-truncate">#{pr.number}: {pr.snapshot?.title ?? pr.url}</span>
        </button>)}
        {prs.length > 1 ? <button type="button" className="thread-context-action subtle" onClick={() => setShowAllPrs(!showAllPrs)}>
          {showAllPrs ? <ChevronUpIcon size={14} aria-hidden="true" /> : <ChevronDownIcon size={14} aria-hidden="true" />}
          <span>{showAllPrs ? "Show fewer" : `Show ${prs.length - 1} more`}</span>
        </button> : null}
      </div> : null}

      {lineage.length ? <div className="thread-context-section">
        <div className="thread-context-heading"><span>Lineage</span></div>
        {lineage.map(({ thread: entry, role }) => <button key={entry.id} type="button" className={`thread-context-action thread-context-lineage${entry.id === thread?.id ? " current" : ""}`} disabled={entry.id === thread?.id} onClick={() => { void run("openSessionTab", { threadId: entry.id, preview: false }); onClose(); }}>
          <GitForkIcon size={13} aria-hidden="true" />
          <span className="thread-context-truncate" title={`${entry.title || "Untitled"} (${role})`}>{entry.title || "Untitled"}</span>
          <small>{threadStatusLabel(entry)}</small>
        </button>)}
      </div> : null}
    </div>
  </WorktreePopover>;
}
