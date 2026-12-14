import test from "node:test";
import assert from "node:assert/strict";
import { createLinkedMachines, linkedMachinesSignature, pairThroughLink, type LinkedMachinesInput } from "./linkedMachines.js";
import { EnvironmentCatalog, type RemoteEnvironmentRecord, type SecretBackend } from "./environmentCatalog.js";

function fakeSecrets() {
  const data = new Map<string, string>();
  const backend: SecretBackend = {
    get: async (key) => data.get(key),
    store: async (key, value) => { data.set(key, value); },
    delete: async (key) => { data.delete(key); },
    onDidChange: () => ({ dispose: () => undefined }),
  };
  return { backend, data };
}

const record = (id: string, extra: Partial<RemoteEnvironmentRecord> = {}): RemoteEnvironmentRecord => ({
  environmentId: id, label: `Env ${id}`, httpBaseUrl: `https://${id}.example.ts.net/`, wsBaseUrl: `wss://${id}.example.ts.net/`,
  accessToken: `tok-${id}`, expiresAt: 1_000_000_000_000, scopes: ["a"], enabled: true, addedAt: "2026-01-01T00:00:00.000Z", ...extra,
});

const LOCAL = "local-env";

/** A local server that is connected, can pair clients, and has the given peer links. */
function fakeClient(options: {
  links?: string[];
  connected?: boolean;
  capability?: boolean;
  pairing?: (id: string) => unknown;
} = {}) {
  const state = {
    links: options.links ?? [],
    connected: options.connected ?? true,
    capability: options.capability ?? true,
    pairCalls: [] as string[],
  };
  const pairing = options.pairing ?? ((id: string) => ({
    type: "credential", environmentId: id, label: `Env ${id}`, urls: [`https://${id}.example.ts.net`],
    credential: `cred-${id}`, expiresAt: new Date(4_000_000_000_000),
  }));
  const client = {
    get connected() { return state.connected; },
    get config() {
      return { environment: { environmentId: LOCAL, capabilities: { linkClientPairing: state.capability } } };
    },
    listPeerLinkNames: async () => ({ links: state.links.map((environmentId) => ({ environmentId, label: `Env ${environmentId}` })) }),
    pairLinkedClient: async (environmentId: string) => { state.pairCalls.push(environmentId); return pairing(environmentId); },
  };
  return { client, state };
}

/** A pair that mints a record for the machine the link names, and records each link it was asked to use. */
function fakePair(options: { failUrls?: string[] } = {}) {
  const calls: Array<{ link: string; expectedEnvironmentId?: string | undefined; localEnvironmentId?: string | undefined; refuseRedirects?: boolean | undefined; hasBootstrapDpop: boolean }> = [];
  const pair: LinkedMachinesInput["pair"] = async (link, opts) => {
    calls.push({
      link, expectedEnvironmentId: opts?.expectedEnvironmentId, localEnvironmentId: opts?.localEnvironmentId,
      refuseRedirects: opts?.refuseRedirects, hasBootstrapDpop: typeof opts?.deps?.bootstrapDpop === "function",
    });
    const url = new URL(link);
    if (options.failUrls?.some((failing) => link.startsWith(failing))) throw new Error("unreachable");
    return record(opts!.expectedEnvironmentId!, { accessToken: url.hash.replace("#token=", "") });
  };
  return { pair, calls };
}

function setup(clientOptions: Parameters<typeof fakeClient>[0] = {}, pairOptions: Parameters<typeof fakePair>[0] = {}, extra: { enabled?: boolean; now?: () => number } = {}) {
  const secrets = fakeSecrets();
  const catalog = new EnvironmentCatalog(secrets.backend);
  const { client, state } = fakeClient(clientOptions);
  const { pair, calls } = fakePair(pairOptions);
  let now = 0;
  const signOuts: string[] = [];
  const machines = createLinkedMachines({
    catalog, client: client as unknown as LinkedMachinesInput["client"], pair,
    enabled: () => extra.enabled ?? true,
    now: extra.now ?? (() => now),
    signOut: async (entry) => { signOuts.push(entry.environmentId); return true; },
  });
  return { catalog, state, calls, machines, secrets, signOuts, setNow: (value: number) => { now = value; } };
}

test("adds a linked machine as auto-added, pairing with the credential its link mints", async () => {
  const { catalog, calls, machines, state } = setup({ links: ["a"] });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.link, "https://a.example.ts.net/pair#token=cred-a");
  assert.equal(calls[0]!.expectedEnvironmentId, "a");
  assert.equal(calls[0]!.localEnvironmentId, LOCAL);
  assert.equal(calls[0]!.refuseRedirects, true);
  assert.equal(calls[0]!.hasBootstrapDpop, true);
  const [added] = await catalog.list();
  assert.equal(added?.environmentId, "a");
  assert.equal(added?.autoAddedVia, LOCAL);
  assert.equal(added?.accessToken, "cred-a");
  machines.dispose();
});

test("skips machines already in the catalog and never asks their link for a pairing", async () => {
  const { catalog, machines, state } = setup({ links: ["a", "manual"] });
  await catalog.upsert(record("manual"));
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"]);
  const manual = (await catalog.list()).find((entry) => entry.environmentId === "manual");
  assert.equal(manual?.autoAddedVia, undefined, "a manual pairing is not rewritten as auto-added");
  machines.dispose();
});

test("never re-adds a machine the user removed, even while its link is still there", async () => {
  const { catalog, machines, state } = setup({ links: ["a"] });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"]);
  await catalog.remove("a");
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"], "the removed machine is not paired again");
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("asks every link whatever its access level; a link the server refuses is left out and the rest are added", async () => {
  const { catalog, machines, state } = setup({
    links: ["full", "limited"],
    pairing: (id: string) => id === "limited"
      ? { type: "unsupported", environmentId: id, label: "Env limited", urls: [`https://${id}.example.ts.net`], reason: "link_access" }
      : { type: "credential", environmentId: id, label: "Env full", urls: [`https://${id}.example.ts.net`], credential: `cred-${id}`, expiresAt: new Date(4_000_000_000_000) },
  });
  await machines.refresh();
  assert.deepEqual(state.pairCalls.sort(), ["full", "limited"]);
  assert.deepEqual((await catalog.list()).map((entry) => entry.environmentId), ["full"]);
  machines.dispose();
});

test("a machine that revoked this computer is not paired again while its link is still there", async () => {
  const { catalog, machines, state } = setup({ links: ["a"] });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"]);
  const [added] = await catalog.list();
  // The remote revoked this computer's session: the client removes the pairing that held that token.
  assert.equal(await catalog.removeIfToken("a", added!.accessToken), true);
  await machines.refresh();
  assert.deepEqual(state.pairCalls, ["a"], "the revoke is honored: no new pairing is minted");
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("ends the session of a machine whose link is gone, before it is removed here", async () => {
  const { catalog, machines, state, signOuts } = setup({ links: ["a"] });
  await machines.refresh();
  state.links = [];
  await machines.refresh();
  assert.deepEqual(signOuts, ["a"]);
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("ends the session it just made when the machine is already held, so it is not left live", async () => {
  const secrets = fakeSecrets();
  const catalog = new EnvironmentCatalog(secrets.backend);
  const { client } = fakeClient({ links: ["a"] });
  const signOuts: string[] = [];
  const machines = createLinkedMachines({
    catalog, client: client as unknown as LinkedMachinesInput["client"],
    // Another window pairs the same machine while this one is still pairing.
    pair: async (_link, opts) => {
      await catalog.upsert(record("a"));
      return record(opts!.expectedEnvironmentId!);
    },
    enabled: () => true,
    signOut: async (entry) => { signOuts.push(entry.environmentId); return true; },
  });
  await machines.refresh();
  assert.deepEqual(signOuts, ["a"]);
  assert.equal((await catalog.list())[0]?.autoAddedVia, undefined, "the other window's pairing is kept as it was");
  machines.dispose();
});

test("an unsupported link is asked again only after the retry backoff", async () => {
  const { machines, state, setNow } = setup({
    links: ["a"],
    pairing: () => ({ type: "unsupported", environmentId: "a", label: "Env a", urls: ["https://a.example.ts.net"], reason: "link_access" }),
  });
  setNow(0);
  await machines.refresh();
  assert.equal(state.pairCalls.length, 1);
  setNow(5 * 60_000);
  await machines.refresh();
  assert.equal(state.pairCalls.length, 1, "still inside the backoff");
  setNow(10 * 60_000 + 1);
  await machines.refresh();
  assert.equal(state.pairCalls.length, 2, "asked again once the backoff has passed");
  machines.dispose();
});

test("removes machines it added when their link disappears, keeps manual ones, and adds them back when the link returns", async () => {
  const { catalog, machines, state } = setup({ links: ["a"] });
  await catalog.upsert(record("manual"));
  await machines.refresh();
  assert.deepEqual((await catalog.list()).map((entry) => entry.environmentId).sort(), ["a", "manual"]);

  state.links = [];
  await machines.refresh();
  assert.deepEqual((await catalog.list()).map((entry) => entry.environmentId), ["manual"]);

  state.links = ["a"];
  await machines.refresh();
  assert.deepEqual((await catalog.list()).map((entry) => entry.environmentId).sort(), ["a", "manual"], "a removal by link loss is not a user removal");
  machines.dispose();
});

test("does nothing when the setting is off", async () => {
  const { catalog, machines, state } = setup({ links: ["a"] }, {}, { enabled: false });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, []);
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("does nothing while disconnected", async () => {
  const { catalog, machines, state } = setup({ links: ["a"], connected: false });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, []);
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("does nothing when the server cannot hand out client pairings", async () => {
  const { catalog, machines, state } = setup({ links: ["a"], capability: false });
  await machines.refresh();
  assert.deepEqual(state.pairCalls, []);
  assert.deepEqual(await catalog.list(), []);
  machines.dispose();
});

test("tries the next address when the first one fails", async () => {
  const secrets = fakeSecrets();
  const catalog = new EnvironmentCatalog(secrets.backend);
  const { client } = fakeClient({
    links: ["a"],
    pairing: () => ({ type: "credential", environmentId: "a", label: "Env a", urls: ["https://first.example.ts.net", "https://second.example.ts.net"], credential: "cred-a", expiresAt: new Date(4_000_000_000_000) }),
  });
  const attempts: string[] = [];
  const machines = createLinkedMachines({
    catalog, client: client as unknown as LinkedMachinesInput["client"],
    pair: async (link, opts) => {
      attempts.push(link);
      if (link.startsWith("https://first.")) throw new Error("unreachable");
      return record(opts!.expectedEnvironmentId!, { httpBaseUrl: "https://second.example.ts.net/" });
    },
    enabled: () => true,
  });
  await machines.refresh();
  assert.deepEqual(attempts, ["https://first.example.ts.net/pair#token=cred-a", "https://second.example.ts.net/pair#token=cred-a"]);
  assert.equal((await catalog.list())[0]?.environmentId, "a");
  machines.dispose();
});

test("does not pair after it is disposed", async () => {
  const { machines, state } = setup({ links: ["a"] });
  machines.dispose();
  await machines.refresh();
  assert.deepEqual(state.pairCalls, []);
});

test("the connection signature changes with connection, environment, and the link capability", () => {
  const make = (connected: boolean, id: string, capability: boolean) => ({
    connected, config: { environment: { environmentId: id, capabilities: { linkClientPairing: capability } } },
  }) as unknown as Parameters<typeof linkedMachinesSignature>[0];
  const base = linkedMachinesSignature(make(true, "x", true));
  assert.notEqual(linkedMachinesSignature(make(false, "x", true)), base);
  assert.notEqual(linkedMachinesSignature(make(true, "y", true)), base);
  assert.notEqual(linkedMachinesSignature(make(true, "x", false)), base);
  assert.equal(linkedMachinesSignature({ connected: false, config: null } as unknown as Parameters<typeof linkedMachinesSignature>[0]), "false||false");
});

test("pairing through a link tries each address and pins the machine and the local environment", async () => {
  const { client } = fakeClient({ pairing: (id) => ({ type: "credential", environmentId: id, label: `Env ${id}`, urls: ["https://down.example", "https://up.example"], credential: "one-time", expiresAt: new Date(4_000_000_000_000) }) });
  const { pair, calls } = fakePair({ failUrls: ["https://down.example"] });
  const paired = await pairThroughLink({ client: client as unknown as LinkedMachinesInput["client"], environmentId: "a" as never, localEnvironmentId: LOCAL, pair });
  assert.equal(paired?.environmentId, "a");
  assert.equal(paired?.accessToken, "one-time");
  assert.deepEqual(calls.map((call) => [new URL(call.link).origin, call.expectedEnvironmentId, call.localEnvironmentId, call.refuseRedirects]), [
    ["https://down.example", "a", LOCAL, true], ["https://up.example", "a", LOCAL, true],
  ]);
});

test("pairing through a link is null when the link mints no credential or no address pairs", async () => {
  const refused = fakeClient({ pairing: () => ({ type: "unsupported" }) });
  assert.equal(await pairThroughLink({ client: refused.client as unknown as LinkedMachinesInput["client"], environmentId: "a" as never, localEnvironmentId: LOCAL, pair: fakePair().pair }), null);
  const unreachable = fakeClient();
  assert.equal(await pairThroughLink({ client: unreachable.client as unknown as LinkedMachinesInput["client"], environmentId: "a" as never, localEnvironmentId: LOCAL, pair: fakePair({ failUrls: ["https://a."] }).pair }), null);
});

test("a removed machine paired again through its link by the user stays, and auto-add leaves it alone", async () => {
  const { catalog, state, machines, signOuts } = setup({ links: ["a"] });
  await catalog.upsert(record("a"));
  await catalog.remove("a");
  await machines.refresh();
  assert.deepEqual(state.pairCalls, [], "auto-add skips a removed machine");
  // What "+ Conversations" does: pair through the link and keep the result as the user's own pairing.
  const paired = await pairThroughLink({ client: { pairLinkedClient: async (id: string) => ({ type: "credential", environmentId: id, label: "Env a", urls: ["https://a.example.ts.net"], credential: "cred-a", expiresAt: new Date(4_000_000_000_000) }) } as unknown as LinkedMachinesInput["client"], environmentId: "a" as never, localEnvironmentId: LOCAL, pair: fakePair().pair });
  assert.ok(paired);
  await catalog.upsert(paired);
  assert.equal(await catalog.wasRemoved("a"), false);
  await machines.refresh();
  const [entry] = await catalog.list();
  assert.equal(entry?.environmentId, "a");
  assert.equal(entry?.autoAddedVia, undefined, "kept as a manual pairing");
  assert.deepEqual(signOuts, []);
  machines.dispose();
});
