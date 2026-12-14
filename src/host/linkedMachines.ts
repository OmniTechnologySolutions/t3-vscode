import type { EnvironmentId, PeerLinkName } from "@t3tools/contracts";
import { coalescedRun } from "./coalescedRun.js";
import { bootstrapDpopSession, signOutRemoteSession } from "./environmentAuth.js";
import { EnvironmentCatalog, pairRemoteEnvironment, type RemoteEnvironmentRecord } from "./environmentCatalog.js";
import type { MultiEnvironmentClient } from "./multiEnvironmentClient.js";

const CHECK_INTERVAL_MS = 60_000;
/** A link that refused a pairing (below full access, or an older server) is asked again after this long. */
const RETRY_AFTER_MS = 10 * 60_000;

export interface LinkedMachinesInput {
  readonly catalog: EnvironmentCatalog;
  readonly client: Pick<MultiEnvironmentClient, "config" | "connected" | "listPeerLinkNames" | "pairLinkedClient">;
  readonly enabled: () => boolean;
  readonly pair?: typeof pairRemoteEnvironment;
  readonly now?: () => number;
  /** Ends this computer's session on a machine. Defaults to the real sign-out; false means the machine could not be told. */
  readonly signOut?: (record: RemoteEnvironmentRecord) => Promise<boolean>;
}

/**
 * Pairs VS Code with a machine this environment is linked to, using a one-time credential the link mints,
 * trying each address the result lists. Null when the link mints no credential or no address pairs.
 * `stillWanted` lets a caller stop between addresses when the connection it started from has changed.
 */
export async function pairThroughLink(input: {
  readonly client: Pick<MultiEnvironmentClient, "pairLinkedClient">;
  readonly environmentId: EnvironmentId;
  readonly localEnvironmentId: string;
  readonly pair?: typeof pairRemoteEnvironment;
  readonly stillWanted?: () => boolean;
}): Promise<RemoteEnvironmentRecord | null> {
  const pair = input.pair ?? pairRemoteEnvironment;
  const result = await input.client.pairLinkedClient(input.environmentId).catch(() => null);
  if (result?.type !== "credential") return null;
  for (const url of result.urls) {
    if (input.stillWanted && !input.stillWanted()) return null;
    try {
      const target = new URL("pair", `${url.replace(/\/$/, "")}/`);
      target.hash = `token=${encodeURIComponent(result.credential)}`;
      return await pair(target.href, { localEnvironmentId: input.localEnvironmentId, expectedEnvironmentId: input.environmentId, refuseRedirects: true, deps: { bootstrapDpop: bootstrapDpopSession } });
    } catch {
      continue;
    }
  }
  return null;
}

/** The connection facts the reconciler depends on. A change in them is when it should look again. */
export function linkedMachinesSignature(client: Pick<MultiEnvironmentClient, "connected" | "config">): string {
  const config = client.config;
  return [client.connected, config?.environment.environmentId ?? "", config?.environment.capabilities.linkClientPairing === true].join("|");
}

/**
 * Keeps the machines this environment's peer links reach present in VS Code, using the links it
 * already has. Every link is asked; the local server decides which ones it pairs for, and a link it
 * refuses is simply left alone.
 */
export function createLinkedMachines(input: LinkedMachinesInput) {
  const pair = input.pair ?? pairRemoteEnvironment, now = input.now ?? Date.now;
  const signOut = input.signOut ?? ((record: RemoteEnvironmentRecord) => signOutRemoteSession(record));
  const retryAt = new Map<string, number>();
  let disposed = false;
  let interval: ReturnType<typeof setInterval> | undefined;

  const viaEnvironment = (): EnvironmentId | undefined => {
    const config = input.client.config;
    return !disposed && input.enabled() && input.client.connected && config?.environment.capabilities.linkClientPairing === true
      ? config.environment.environmentId : undefined;
  };

  /** Pairs one linked machine with the credential its link mints, trying each address it reaches. */
  const addMachine = async (via: EnvironmentId, link: PeerLinkName): Promise<void> => {
    const release = await input.catalog.claimAutoAdd(link.environmentId);
    if (!release) return;
    try {
      const record = await pairThroughLink({ client: input.client, pair, environmentId: link.environmentId, localEnvironmentId: via, stillWanted: () => isVia(via) });
      if (!record) {
        if (isVia(via)) retryAt.set(link.environmentId, now() + RETRY_AFTER_MS);
        return;
      }
      // Not kept (another window added it, or the user removed it): end the session just made, so it is not left live.
      if (!await input.catalog.upsertAutoAdded(record, via)) await signOut(record);
    } finally {
      await release();
    }
  };
  const isVia = (via: EnvironmentId) => viaEnvironment() === via;

  const sync = async (): Promise<void> => {
    const via = viaEnvironment();
    if (!via) return;
    const { links } = await input.client.listPeerLinkNames();
    if (viaEnvironment() !== via) return;
    const linked = new Set<string>(links.map((link) => link.environmentId));
    const records = await input.catalog.list();
    // A machine whose link is gone is removed here, and comes back if its link does. Its session is ended first where the machine can be reached.
    for (const record of records) {
      if (record.autoAddedVia !== via || linked.has(record.environmentId)) continue;
      await signOut(record);
      await input.catalog.removeAutoAdded(record.environmentId, via);
    }
    const known = new Set(records.map((record) => record.environmentId));
    for (const link of links) {
      if (known.has(link.environmentId) || (retryAt.get(link.environmentId) ?? 0) > now()) continue;
      // A machine the user removed stays removed until they pair it again.
      if (await input.catalog.wasRemoved(link.environmentId)) continue;
      await addMachine(via, link);
      if (viaEnvironment() !== via) return;
    }
  };

  const run = coalescedRun(sync);
  const updateTimer = () => {
    const wanted = viaEnvironment() !== undefined;
    if (wanted && !interval) {
      interval = setInterval(() => { void run(); }, CHECK_INTERVAL_MS);
      interval.unref?.();
    } else if (!wanted && interval) {
      clearInterval(interval);
      interval = undefined;
    }
  };

  return {
    /** Call when the connection, its settings or the set of links may have changed. */
    refresh: async (): Promise<void> => {
      updateTimer();
      await run();
    },
    dispose: (): void => {
      disposed = true;
      if (interval) clearInterval(interval);
      interval = undefined;
    },
  };
}
