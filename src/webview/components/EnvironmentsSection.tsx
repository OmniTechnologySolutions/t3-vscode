import { mergeMachines, type MachineRow } from "../machines";
import { AddMachineForm, MachineCapabilities, peerHealthLabel } from "./PeerLinksSection";
import { MachineActionsButton } from "./MachineRemoveMenu";
import { MachineCloneStatus, MachineProject } from "./MachineProject";
import { useEffect, useState, type ReactNode } from "react";
import { InfoIcon, LaptopMinimalIcon, PlusIcon, ServerIcon } from "lucide-react";
import type { HostStateSnapshot } from "../../shared/bridge";
import type { EnvironmentRow } from "../../shared/environmentStatus";
import { environmentRowActions, type EnvironmentActionName } from "../../shared/environmentActions";
import { useActions } from "../actions";

const MACHINES_HELP = "Conversations: the machine's conversations appear in VS Code and new chats can run there. Agents: agents on this computer can launch and drive threads there.";
const meta = (...parts: ReadonlyArray<string | undefined>) => parts.filter(Boolean).join(" · ");

function Dot({ tone, label }: { readonly tone: "ok" | "warn" | "error" | "off"; readonly label?: string }) {
  return <i className={`env-dot ${tone}`} {...(label ? { role: "img", "aria-label": label, title: label } : { "aria-hidden": true })} />;
}

/** The light on a machine's icon: its conversation connection, or for agent-only machines the link's health. */
function machineStatus(machine: MachineRow): { tone: "ok" | "warn" | "error" | "off"; label: string } {
  if (machine.local) return { tone: "ok", label: "Connected" };
  const status = machine.conversation?.status;
  if (status) return { connected: { tone: "ok", label: "Connected" }, connecting: { tone: "warn", label: "Connecting…" }, reconnecting: { tone: "warn", label: "Reconnecting…" },
    expiring: { tone: "warn", label: machine.conversation?.detail ?? "Expiring soon" }, expired: { tone: "error", label: "Pairing expired" }, disabled: { tone: "off", label: "Disabled" } }[status] as { tone: "ok" | "warn" | "error" | "off"; label: string };
  const health = machine.agents?.status;
  return health === "reachable" ? { tone: "ok", label: "Reachable" } : health === "expired" ? { tone: "error", label: "Agent access expired" } : { tone: "error", label: peerHealthLabel(health ?? "unreachable") };
}
export function EnvironmentsSection({ state, active }: { readonly state: HostStateSnapshot; readonly active: boolean }) {
  const run = useActions();
  const [adding, setAdding] = useState<MachineRow | true | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  useEffect(() => { if (active && state.peerLinks && !state.peerLinks.denial) void run("refreshPeerLinks"); }, [active, state.peerLinks?.environmentId, state.peerLinks?.denial, run]);
  const environments = state.environments;
  if (!environments) return null;
  const act = (action: EnvironmentActionName, environmentId?: string) => { void run("environmentAction", { action, environmentId }); };
  // A linked machine pairs through its link in one click; without a link, or if that fails, ask for a code.
  const pairConversations = async (machine: MachineRow) => {
    if (!machine.agents || state.peerLinks?.denial || pairing) { setAdding(machine); return; }
    setPairing(machine.environmentId);
    try { if (!await run("environmentAction", { action: "pairLinked", environmentId: machine.environmentId })) setAdding(machine); }
    finally { setPairing(null); }
  };
  const machines = mergeMachines(environments, state.peerLinks);
  const actionItems = (row: EnvironmentRow) => {
    const { text, icons } = environmentRowActions(row);
    const labels: Partial<Record<EnvironmentActionName, string>> = {
      pairAgain: "Pair again", enable: "Enable", ignore: "Ignore", unignore: "Unignore", reconnect: "Reconnect", disable: "Disable",
    };
    return [...text, ...icons]
      .filter((action): action is Exclude<EnvironmentActionName, "remove" | "add"> => action !== "remove")
      .map((action) => ({ action, label: labels[action] ?? action, run: () => act(action, row.environmentId) }));
  };
  /** Only an unhealthy state is written out; a healthy machine is just its green light. */
  const statusTextOf = (row: EnvironmentRow): ReactNode => ({
    connected: null, connecting: <span className="env-status">Connecting…</span>, reconnecting: <span className="env-status env-warn" title={row.detail}>Reconnecting…</span>,
    expiring: <span className="env-status env-warn">{row.detail ?? "Expiring soon"}</span>, expired: <span className="env-status env-error" title={row.detail}>Expired</span>, disabled: <span className="env-status">Disabled</span>,
  })[row.status];
  const local = environments.local;
  return <div className="environments environments-panel">
    <div className="machines-panel-header">
      <span className="machines-panel-title"><strong>MACHINES</strong><span className="env-info" title={MACHINES_HELP} aria-label={MACHINES_HELP}><InfoIcon size={11} /></span></span>
      {!adding ? <button type="button" className="text-button env-add" onClick={() => setAdding(true)}><PlusIcon size={13} />Add machine…</button> : null}
    </div>
    <div className="environments-body">
      {machines.every((machine) => machine.local) ? <p className="env-hint">{MACHINES_HELP}</p> : null}
      {state.peerLinks?.denial && <p className="env-hint">{state.peerLinks.denial}</p>}
      {state.peerLinks?.error && <p role="alert">{state.peerLinks.error}</p>}
      {adding ? <AddMachineForm key={adding === true ? "new" : adding.environmentId} peers={state.peerLinks} machine={adding === true ? undefined : adding} close={() => setAdding(null)} /> : null}
      {machines.map(machine => { const { tone, label } = machineStatus(machine);
        const project = state.projectMachines;
        const missingProject = project && !machine.local && machine.conversation?.status === "connected" && !project.present.includes(machine.environmentId);
        const canAdd = project?.cloneSource && project.targets.some(target => target.environmentId === machine.environmentId && target.available)
          && !project.clones.some(clone => clone.environmentId === machine.environmentId);
        const projectHint = missingProject ? `${project.title} is not on ${machine.label}.${canAdd ? ` Click the Add ${project.title} to ${machine.label} button (folder +) to add it.` : ""}` : undefined;
        const iconLabel = [label, projectHint].filter(Boolean).join(". ");
        const host = machine.local ? meta(local?.host, local?.serverVersion) : meta(machine.conversation?.host, machine.conversation?.serverVersion);
        const managed = machine.conversation?.managedOrganization ?? (machine.local ? state.localManagedPolicy?.organization : undefined);
        const status = machine.conversation ? statusTextOf(machine.conversation) : !machine.local && machine.agents && machine.agents.status !== "reachable" ? <span className="env-status env-error">{peerHealthLabel(machine.agents.status)}</span> : null;
        return <div className={`env-row${machine.conversation?.ignored ? " ignored" : ""}`} key={machine.environmentId}>
        <span className="env-icon" role="img" aria-label={`${machine.local ? "This computer" : "Machine"}: ${iconLabel}`} title={iconLabel}>{machine.local ? <LaptopMinimalIcon size={14} aria-hidden="true" /> : <ServerIcon size={14} aria-hidden="true" />}{projectHint
          ? <svg className="env-project-missing" viewBox="0 0 20 20" aria-hidden="true"><title>{projectHint}</title><path d="M10 1.5 19 18H1Z" fill="currentColor" stroke="var(--sidebar, var(--vscode-sideBar-background))" strokeWidth="1.5" strokeLinejoin="round" /><path d="M10 7v5" stroke="#fff" strokeWidth="2" strokeLinecap="round" /><circle cx="10" cy="15" r="1" fill="#fff" /></svg>
          : <Dot tone={tone} />}</span>
        <div className="env-name" title={[machine.label, host, machine.conversation?.detail].filter(Boolean).join(" · ")}><span>{machine.label}</span>{machine.local && <span className="env-chip">This computer</span>}{machine.conversation?.autoAdded && <span className="env-chip env-chip-auto" title="Added automatically">Auto</span>}</div>
        <div className="env-actions"><MachineProject state={state} machine={machine} />{!machine.local ? <MachineActionsButton machine={machine} peers={state.peerLinks} rowActions={machine.conversation ? actionItems(machine.conversation) : []} removeConversations={() => act("remove", machine.environmentId)} /> : null}</div>
        <MachineCapabilities machine={machine} peers={state.peerLinks} pairing={pairing === machine.environmentId} pair={() => { void pairConversations(machine); }} lead={<>{status}{managed ? <span className="env-managed">Managed by {managed}</span> : null}<MachineCloneStatus state={state} machine={machine} /></>} />
      </div>; })}
    </div>
  </div>;
}
