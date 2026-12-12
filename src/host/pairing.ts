/**
 * Pairing (architecture doc §4): shell out to `t3 pair`, parse the printed
 * one-time token, then complete the same exchange the web client's /pair flow
 * performs — headlessly, via POST /oauth/token (spike #1 resolution). The
 * result is a durable 30-day bearer session.
 */

import { exec, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as RemoteAuth from "@t3tools/client-runtime/authorization";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { resolveSpawnCommand, type ResolvedSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface PairedSession {
  readonly origin: string;
  readonly environmentId: string;
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly scopes: ReadonlyArray<string>;
}

const PAIR_TIMEOUT_MS = 45_000;

export class PairingError extends Error {
  readonly kind: "cli-missing" | "pairing";
  constructor(message: string, kind: "cli-missing" | "pairing") { super(message); this.kind = kind; }
}

/** Tokens are uppercase alphanumeric (Crockford-ish: 23456789A-HJ-NP-Z, len 12). */
const TOKEN_PATTERN = /Token:\s*([0-9A-Z]{6,})/;
const URL_TOKEN_PATTERN = /[#?&]token=([0-9A-Z]{6,})/;

interface PairingCommandOptions {
  readonly timeout: number;
  readonly windowsHide: boolean;
}

/** Process boundary kept injectable so Windows launches can be checked without a live server. */
export interface PairingCommandRuntime {
  readonly resolve: (command: string, args: ReadonlyArray<string>) => Promise<ResolvedSpawnCommand>;
  readonly shell: (command: string, options: PairingCommandOptions) => Promise<{ stdout: string }>;
  readonly direct: (command: string, args: Array<string>, options: PairingCommandOptions) => Promise<{ stdout: string }>;
}

const pairingCommandRuntime: PairingCommandRuntime = {
  resolve: (command, args) => Effect.runPromise(resolveSpawnCommand(command, args)),
  shell: execAsync,
  direct: execFileAsync,
};

const fallbackCliCandidates = (home: string): string[] => {
  const bin = process.platform === "win32" ? "t3.cmd" : "t3";
  const exe = process.platform === "win32" ? "t3.exe" : "t3";
  return [
    process.env.T3CODE_CLI_PATH?.trim(),
    join(home, "bin", bin),
    ...(process.platform === "win32" ? [join(home, "bin", exe)] : []),
    join(homedir(), ".t3", "bin", bin),
    ...(process.platform === "win32" ? [join(homedir(), ".t3", "bin", exe)] : []),
  ].filter((value): value is string => Boolean(value) && existsSync(value!));
};

export const runPairingCommand = async (home: string, runtime = pairingCommandRuntime): Promise<string> => {
  const baseArgs = ["pair", "--label", "VS Code"];
  const invoke = async (executable: string) => {
    const launch = await runtime.resolve(executable, [...baseArgs, "--base-dir", home]);
    const options = { timeout: PAIR_TIMEOUT_MS, windowsHide: true };
    // The resolver escapes both the command and arguments for Windows batch
    // launchers. Passing one prepared string also avoids Node's deprecated
    // shell:true + args form; native executables keep literal argument arrays.
    const run = launch.shell
      ? await runtime.shell([launch.command, ...launch.args].join(" "), options)
      : await runtime.direct(launch.command, [...launch.args], options);
    return run.stdout;
  };
  try {
    return await invoke("t3");
  } catch (cause) {
    const missing = (cause as { code?: string }).code === "ENOENT";
    if (missing && runtime === pairingCommandRuntime) {
      for (const candidate of fallbackCliCandidates(home)) {
        try {
          return await invoke(candidate);
        } catch (fallbackCause) {
          cause = fallbackCause;
        }
      }
    }
    const stderr = (cause as { stderr?: string }).stderr ?? "";
    const stillMissing = (cause as { code?: string }).code === "ENOENT";
    throw new PairingError(`\`t3 pair\` failed: ${stderr || String(cause)}`, stillMissing ? "cli-missing" : "pairing");
  }
};

/**
 * Pair this machine's extension with the T3 server at `origin` (state under
 * `home`). Shells out to the installed `t3` CLI — never auto-spawns a server.
 */
export const pairWithServer = async (input: {
  readonly home: string;
  readonly origin: string;
  readonly environmentId: string;
}): Promise<PairedSession> => {
  const stdout = await runPairingCommand(input.home);
  const token = TOKEN_PATTERN.exec(stdout)?.[1] ?? URL_TOKEN_PATTERN.exec(stdout)?.[1];
  if (!token) {
    throw new Error("Could not parse the pairing token from `t3 pair` output.");
  }

  const target = resolveRemotePairingTarget({ host: input.origin, pairingCode: token });
  const result = await Effect.runPromise(
    Effect.provide(
      RemoteAuth.bootstrapRemoteBearerSession({
        httpBaseUrl: target.httpBaseUrl,
        credential: target.credential,
        clientMetadata: { label: "VS Code", deviceType: "desktop" },
      }),
      FetchHttpClient.layer,
    ),
  );

  return {
    origin: input.origin,
    environmentId: input.environmentId,
    accessToken: result.access_token,
    expiresAt: Date.now() + result.expires_in * 1000,
    scopes: result.scope?.split(" ").filter((s) => s.length > 0) ?? [],
  };
};
