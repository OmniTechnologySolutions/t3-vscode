import assert from "node:assert/strict";
import test from "node:test";
import { webSocketBaseUrl } from "./t3Client.js";

test("A paired machine's https origin becomes a wss socket base, so the DPoP upgrade proof is signed for https", () => {
  assert.equal(webSocketBaseUrl("https://machine.tailnet.ts.net:4443/"), "wss://machine.tailnet.ts.net:4443/");
  assert.equal(webSocketBaseUrl("https://machine.tailnet.ts.net"), "wss://machine.tailnet.ts.net/");
});

test("A local http origin becomes ws, and ws or wss origins are kept", () => {
  assert.equal(webSocketBaseUrl("http://127.0.0.1:3773"), "ws://127.0.0.1:3773/");
  assert.equal(webSocketBaseUrl("wss://machine.example/"), "wss://machine.example/");
});
