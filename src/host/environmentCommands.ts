import { peerLinksDenial, peerReachableUrls } from "../shared/peerLinks.js";
import { mintPeerPairingCode } from "./peerPairingCode.js";
import { bootstrapDpopSession, recordAuth, recordKey, signOutRemoteSession } from "./environmentAuth.js";
import { AuthMcpClientAccess } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
/** Commands that pair, enable, disable and remove remote T3 environments. */
import * as vscode from "vscode";
import { EnvironmentCatalog, EnvironmentPairingError, pairRemoteEnvironment } from "./environmentCatalog.js";
import type { MultiEnvironmentClient } from "./multiEnvironmentClient.js";
import { environmentDisplayStatus } from "../shared/environmentStatus.js";
import { ignoreChange } from "../shared/environmentActions.js";
import { pairThroughLink } from "./linkedMachines.js";
import type { EnvironmentId } from "@t3tools/contracts";

const stateLabel = { connecting: "Connecting…", connected: "Connected", error: "Reconnecting…", expired: "Expired", disabled: "Disabled" } as const;

export function registerEnvironmentCommands(input: {
  readonly catalog: EnvironmentCatalog; readonly client: MultiEnvironmentClient; readonly localEnvironmentId: () => string | undefined;
}): { readonly addMachine: (input: unknown) => Promise<void>; readonly environmentAction: (action: string, environmentId?: string) => Promise<void>; readonly clearRecoveredIgnores: () => void; readonly disposables: vscode.Disposable[] } {
  const { catalog, client } = input;
  // Machines that renew sessions get one bound to this computer's key; older machines keep 30-day bearer pairings.
  const pairingDeps = { bootstrapDpop: bootstrapDpopSession };
  const addEnvironment = async () => {
    const link = await vscode.window.showInputBox({
      title: "Add T3 Environment",
      prompt: "Paste a pairing link created with \"Create link\" in T3 Code on the other machine.",
      placeHolder: "https://machine.tailnet.ts.net/pair#token=…", password: true, ignoreFocusOut: true,
    });
    if (!link?.trim()) return;
    try {
      const record = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Pairing with T3 environment…" },
        () => pairRemoteEnvironment(link.trim(), { deps: pairingDeps, ...(input.localEnvironmentId() ? { localEnvironmentId: input.localEnvironmentId()! } : {}) }));
      await catalog.upsert(record);
      void vscode.window.showInformationMessage(`Omni for T3 Code: paired with ${record.label}. Its sessions for this repository appear in Sessions.`);
    } catch (cause) {
      void vscode.window.showErrorMessage(`Omni for T3 Code: ${cause instanceof EnvironmentPairingError ? cause.message : "Pairing failed. Create a new link and try again."}`);
    }
  };
  const addMachine = async (value: unknown): Promise<void> => {
    const request = value as { address: string; code: string; conversations: boolean; agents: boolean; access: unknown; environmentId?: string };
    if (!request.conversations && !request.agents) throw new Error("Choose a capability.");
    if (request.agents) {
      const denial = peerLinksDenial(client.config);
      if (denial) throw new Error(denial);
    }
    try {
      const access = Schema.decodeUnknownSync(AuthMcpClientAccess)(request.access);
      const address = new URL(request.address);
      if (!["https:", "http:"].includes(address.protocol) || address.username || address.password || address.search || address.hash) throw new Error("Invalid address");
      if (request.conversations) {
        const pairingUrl = new URL("pair", `${address.href.replace(/\/$/, "")}/`);
        pairingUrl.hash = `token=${encodeURIComponent(request.code)}`;
        const record = await pairRemoteEnvironment(pairingUrl.href, { deps: pairingDeps, ...(input.localEnvironmentId() ? { localEnvironmentId: input.localEnvironmentId()! } : {}), ...(request.environmentId ? { expectedEnvironmentId: request.environmentId } : {}) });
        await catalog.upsert(record);
        if (request.agents) {
          // The local T3 server dials this address itself, so loopback or tunnel addresses are not usable for it.
          const urls = peerReachableUrls([...(client.configForEnvironment?.(record.environmentId)?.directEndpoints ?? []).map(endpoint => endpoint.httpBaseUrl), record.httpBaseUrl]);
          if (!urls[0]) throw new Error("No address the local server can reach");
          const pairingCode = await mintPeerPairingCode(record.httpBaseUrl, recordAuth(record, await recordKey(record)), access);
          await client.linkPeer({ url: urls[0], alternateUrls: urls.slice(1), expectedEnvironmentId: record.environmentId, expectedLabel: record.label, pairingCode, access });
        }
      } else await client.linkPeer({ url: address.href, pairingCode: request.code, access });
    } catch { throw new Error("Could not finish adding capabilities. Conversations already added are kept. Check the address and use a fresh code."); }
  };
  /**
   * "+ Conversations" on a machine this computer's T3 server is linked to: pair through the link, with no code.
   * The user asked for it, so a machine they removed earlier (or one that revoked this computer) comes back.
   */
  const pairLinkedMachine = async (environmentId: string): Promise<void> => {
    const local = input.localEnvironmentId();
    if (!local) throw new Error("Connect to T3 Code on this computer first.");
    const denial = peerLinksDenial(client.config);
    if (denial) throw new Error(denial);
    const release = await catalog.claimAutoAdd(environmentId);
    if (!release) throw new Error("That machine is already being added. Try again in a moment.");
    try {
      const record = await pairThroughLink({ client, environmentId: environmentId as EnvironmentId, localEnvironmentId: local });
      if (!record) throw new Error("Could not pair through the link. Use Add machine with a fresh code from that machine.");
      await catalog.upsert(record);
      void vscode.window.showInformationMessage(`Omni for T3 Code: paired with ${record.label}. Its conversations appear in Sessions.`);
    } finally {
      await release();
    }
  };
  const removeEnvironment = async (environmentId: string) => {
    const record = (await catalog.list()).find((entry) => entry.environmentId === environmentId);
    if (!record) return;
    const confirmed = await vscode.window.showWarningMessage(`Remove ${record.label}?`, {
      modal: true, detail: "Its sessions disappear from every VS Code profile on this machine, and this computer's session on that machine is ended when it can be reached.",
    }, "Remove");
    if (confirmed !== "Remove") return;
    // End this computer's session on the machine first, so the pairing is not left live there.
    const signedOut = await signOutRemoteSession(record);
    await catalog.remove(record.environmentId);
    if (!signedOut) void vscode.window.showWarningMessage(`${record.label} was removed here, but its session could not be ended on that machine. Sign this computer out there in T3 Code.`);
  };
  const manageEnvironments = async () => {
    const records = await catalog.list();
    const statuses = new Map(client.remoteStatuses().map((status) => [status.environmentId, status] as const));
    type Item = vscode.QuickPickItem & { readonly environmentId?: string };
    const items: Item[] = [
      ...records.map((record): Item => {
        const status = statuses.get(record.environmentId);
        return { label: record.label, environmentId: record.environmentId, description: `${new URL(record.httpBaseUrl).host}${record.autoAddedVia ? " · Added automatically" : ""}`,
          detail: record.enabled ? `${stateLabel[status?.state ?? "connecting"]}${status?.error ? ` — ${status.error}` : ""}` : stateLabel.disabled };
      }),
      { label: "$(add) Add environment…" },
    ];
    const picked = await vscode.window.showQuickPick(items, { title: "T3 Environments", placeHolder: records.length ? "Choose an environment" : "No paired environments" });
    if (!picked) return;
    if (!picked.environmentId) { await addEnvironment(); return; }
    const record = records.find((entry) => entry.environmentId === picked.environmentId);
    if (!record) return;
    const actions = [record.enabled ? "Disable" : "Enable", ...(record.enabled ? ["Reconnect"] : []), "Remove"];
    const action = await vscode.window.showQuickPick(actions, { title: record.label });
    if (action === "Enable" || action === "Disable") await catalog.setEnabled(record.environmentId, action === "Enable");
    else if (action === "Reconnect") client.reconnectRemote(record.environmentId);
    else if (action === "Remove") await removeEnvironment(record.environmentId);
  };
  /** Buttons in the sidebar's Environments section. */
  const environmentAction = async (action: string, environmentId?: string): Promise<void> => {
    if (action === "add" || action === "pairAgain") { await addEnvironment(); return; }
    if (!environmentId) throw new Error("Choose a machine first.");
    if (action === "pairLinked") { await pairLinkedMachine(environmentId); return; }
    if (action === "enable" || action === "disable") await catalog.setEnabled(environmentId, action === "enable");
    else if (action === "reconnect") client.reconnectRemote(environmentId);
    else if (action === "remove") await removeEnvironment(environmentId);
    else if (action === "ignore" || action === "unignore") {
      const status = client.remoteStatuses().find((entry) => entry.environmentId === environmentId);
      await catalog.setIgnored(environmentId, ignoreChange(action, status ? environmentDisplayStatus(status, Date.now()) : undefined));
    } else throw new Error("Unknown environment action.");
  };
  // A machine that revoked this computer is removed from every profile, with a way back.
  client.onRemoteRevoked = (record) => {
    void catalog.removeIfToken(record.environmentId, record.accessToken).then(async (removed) => {
      if (!removed) return; // Already re-paired elsewhere.
      const choice = await vscode.window.showWarningMessage(`Omni for T3 Code: ${record.label} revoked this computer's access and was removed.`, "Pair again");
      if (choice === "Pair again") await addEnvironment();
    }).catch(() => undefined);
  };
  /** An ignored outage ends when this window sees its machine come back, so a later failure counts again. */
  const previousStates = new Map<string, string>();
  const clearRecoveredIgnores = () => {
    for (const status of client.remoteStatuses()) {
      // A retry passes through "connecting"; only the last settled state tells whether the machine recovered.
      if (status.state === "connecting") continue;
      const recovered = previousStates.get(status.environmentId) === "error" && status.state === "connected";
      previousStates.set(status.environmentId, status.state);
      if (recovered && status.ignoredStatus === "reconnecting") void catalog.setIgnored(status.environmentId, null).catch(() => undefined);
    }
  };
  return { addMachine, environmentAction, clearRecoveredIgnores, disposables: [
    vscode.commands.registerCommand("t3-vscode.addEnvironment", () => addEnvironment()),
    vscode.commands.registerCommand("t3-vscode.manageEnvironments", manageEnvironments),
  ] };
}
