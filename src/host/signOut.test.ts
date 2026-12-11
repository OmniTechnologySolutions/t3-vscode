import test from "node:test";
import assert from "node:assert/strict";
import { signOutRemoteSession } from "./environmentAuth.js";
import type { RemoteEnvironmentRecord } from "./environmentCatalog.js";

const record = (): RemoteEnvironmentRecord => ({
  environmentId: "a", label: "Env a", httpBaseUrl: "https://a.example.ts.net/", wsBaseUrl: "wss://a.example.ts.net/",
  accessToken: "tok-a", expiresAt: 1_000_000_000_000, scopes: ["a"], enabled: true, addedAt: "2026-01-01T00:00:00.000Z",
});
const reachable = async () => true;

test("posts to the machine's own sign-out endpoint with the session's bearer token, refusing redirects", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return Response.json({ revoked: true });
  }) as typeof fetch;
  assert.equal(await signOutRemoteSession(record(), { fetch: fetchStub, reachable }), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://a.example.ts.net/api/auth/session/revoke");
  assert.equal(seen[0]!.init.method, "POST");
  assert.equal(seen[0]!.init.redirect, "error");
  assert.deepEqual(seen[0]!.init.headers, { accept: "application/json", authorization: "Bearer tok-a" });
});

test("reports no sign-out when the machine says the session was not revoked", async () => {
  const fetchStub = (async () => Response.json({ revoked: false })) as typeof fetch;
  assert.equal(await signOutRemoteSession(record(), { fetch: fetchStub, reachable }), false);
});

test("reports no sign-out from a machine that predates the endpoint", async () => {
  const fetchStub = (async () => new Response("", { status: 404 })) as typeof fetch;
  assert.equal(await signOutRemoteSession(record(), { fetch: fetchStub, reachable }), false);
});

test("reports no sign-out when the network fails, without throwing", async () => {
  const fetchStub = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  assert.equal(await signOutRemoteSession(record(), { fetch: fetchStub, reachable }), false);
});

test("sends nothing when the address no longer answers as the paired machine", async () => {
  let called = false;
  const fetchStub = (async () => { called = true; return Response.json({ revoked: true }); }) as typeof fetch;
  assert.equal(await signOutRemoteSession(record(), { fetch: fetchStub, reachable: async () => false }), false);
  assert.equal(called, false);
});
