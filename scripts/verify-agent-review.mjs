/**
 * Real-VS-Code check of reviewing agent changes, with no T3 server or provider.
 *
 * Builds a small development extension around the real Agent Changes view and commands
 * (`scripts/agentReviewHarness.ts`, contributions copied from package.json), prepares a Git
 * repository where a synthetic agent turn changed four files, and drives VS Code on an invisible
 * display: the view and status bar, the diff against the real file, Accept from the diff's title
 * bar, Reject inline for a created and a deleted file, and Reject with "keep mine" for a file the
 * user also edited.
 *
 *   node scripts/verify-agent-review.mjs --build-only      # build the harness extension (any OS)
 *   node scripts/verify-agent-review.mjs [--skip-build]   # Linux with Xvfb; VSCODE_BIN overrides /usr/share/code/code
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const extension = join(root, ".t3", "agent-review-harness");
const evidence = process.env.T3_VSCODE_UI_EVIDENCE ?? join(tmpdir(), "t3-vscode-agent-review");

async function buildHarness() {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const contributes = manifest.contributes;
  const ours = (command) => command.startsWith("t3-vscode.agentReview.");
  const menus = Object.fromEntries(Object.entries(contributes.menus).map(([key, entries]) => [key, entries.filter((entry) => ours(entry.command))]).filter(([, entries]) => entries.length));
  await rm(extension, { recursive: true, force: true });
  await mkdir(extension, { recursive: true });
  await writeFile(join(extension, "package.json"), JSON.stringify({
    name: "agent-review-harness", publisher: "omnitechsolutions-test", version: "0.0.0", type: "module", main: "./dist/harness.mjs",
    engines: manifest.engines, activationEvents: ["onStartupFinished"],
    contributes: {
      viewsContainers: contributes.viewsContainers,
      views: { "t3-sidebar": contributes.views["t3-sidebar"].filter((view) => view.id === "t3.agentChanges") },
      commands: contributes.commands.filter((command) => ours(command.command)),
      menus,
      configuration: contributes.configuration.filter((section) => Object.keys(section.properties ?? {}).some((key) => key.startsWith("t3-vscode.agentReview."))),
    },
  }, null, 2));
  const { build } = await import("tsdown");
  await build({
    entry: { harness: join(root, "scripts/agentReviewHarness.ts") }, format: ["esm"], target: "node20", outDir: join(extension, "dist"),
    platform: "node", shims: true, sourcemap: false, clean: true, config: false, logLevel: "warn",
    deps: { neverBundle: ["vscode"], alwaysBundle: [/^(?!vscode$|node:)[^./]/], onlyImport: ["vscode"], onlyBundle: false },
  });
  // The repository's own package.json says "type": "module"; the harness folder needs its own copy of that, written above.
  for (const icon of new Set((contributes.viewsContainers?.activitybar ?? []).map((container) => container.icon).filter(Boolean))) {
    await mkdir(join(extension, icon, ".."), { recursive: true });
    await writeFile(join(extension, icon), await readFile(join(root, icon)));
  }
  console.log(`Built the agent review harness in ${extension}`);
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
async function prepareRepository() {
  const cwd = await mkdtemp(join(tmpdir(), "t3-agent-review-repo-"));
  git(cwd, "init", "-q");
  git(cwd, "config", "core.autocrlf", "false");
  await writeFile(join(cwd, "greeting.txt"), "Hello\n");
  await writeFile(join(cwd, "config.txt"), "port=1\n");
  await writeFile(join(cwd, "old.txt"), "old\n");
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  git(cwd, "update-ref", "refs/t3/test/start", git(cwd, "rev-parse", "HEAD^{tree}"));
  // What the agent did in its turn.
  await writeFile(join(cwd, "greeting.txt"), "Hello, world\n");
  await writeFile(join(cwd, "notes.txt"), "agent notes\n");
  await writeFile(join(cwd, "config.txt"), "port=2\n");
  await rm(join(cwd, "old.txt"));
  const index = join(cwd, ".git", "agent-review-index");
  execFileSync("git", ["-C", cwd, "add", "-A"], { env: { ...process.env, GIT_INDEX_FILE: index } });
  const latest = execFileSync("git", ["-C", cwd, "write-tree"], { encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
  git(cwd, "update-ref", "refs/t3/test/latest", latest);
  await writeFile(join(cwd, ".git", "agent-review-turn.patch"), git(cwd, "diff", "--binary", "refs/t3/test/start", "refs/t3/test/latest") + "\n");
  // The user then edits one of the agent's files.
  await writeFile(join(cwd, "config.txt"), "port=2\nuser=1\n");
  return cwd;
}

if (!process.argv.includes("--skip-build")) await buildHarness();
if (process.argv.includes("--build-only")) process.exit(0);

const repo = await prepareRepository();
const profile = await mkdtemp(join(tmpdir(), "t3-agent-review-profile-"));
await mkdir(join(profile, "User"), { recursive: true });
await mkdir(evidence, { recursive: true });
await writeFile(join(profile, "User", "settings.json"), JSON.stringify({
  "window.dialogStyle": "custom", "workbench.startupEditor": "none", "security.workspace.trust.enabled": false,
  "git.enabled": false, "diffEditor.renderSideBySide": true, "diffEditor.useInlineViewWhenSpaceIsLimited": false, "workbench.secondarySideBar.defaultVisibility": "hidden", "chat.disableAIFeatures": true, "extensions.autoUpdate": false, "telemetry.telemetryLevel": "off", "workbench.tips.enabled": false,
}));
const portServer = createServer();
await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
const port = portServer.address().port;
await new Promise((resolve) => portServer.close(resolve));

const { startIsolatedDisplay, isolatedDisplayEnvironment } = await import("./isolatedDisplay.mjs");
const isolated = await startIsolatedDisplay(process.env.T3_VSCODE_TEST_DISPLAY);
const environment = isolatedDisplayEnvironment(isolated.display, Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("T3") && key !== "ELECTRON_RUN_AS_NODE")));
const log = createWriteStream(join(profile, "code.log"));
const child = spawn(process.env.VSCODE_BIN ?? "/usr/share/code/code", [
  "--no-sandbox", "--disable-gpu", "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust", "--password-store=basic",
  `--user-data-dir=${profile}`, `--extensions-dir=${profile}/extensions`, `--remote-debugging-port=${port}`,
  `--extensionDevelopmentPath=${extension}`, repo,
], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(log); child.stderr.pipe(log);
let launchError; child.on("error", (error) => { launchError = error; });

const { chromium } = await import("playwright-core");
let browser, workbench;
try {
  const origin = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 60_000; ;) {
    if (launchError) throw launchError;
    if (child.exitCode !== null) throw new Error(`VS Code exited; inspect ${profile}/code.log`);
    try { await fetch(`${origin}/json/version`); break; } catch { if (Date.now() > deadline) throw new Error("VS Code did not start"); await new Promise((resolve) => setTimeout(resolve, 200)); }
  }
  browser = await chromium.connectOverCDP(origin);
  for (const deadline = Date.now() + 30_000; !workbench && Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 200)))
    workbench = browser.contexts().flatMap((context) => context.pages()).find((page) => page.url().includes("workbench"));
  assert.ok(workbench, "No workbench window");
  const runCommand = async (label) => {
    await workbench.keyboard.press("F1");
    await workbench.locator(".quick-input-widget input").filter({ visible: true }).fill(`>${label}`);
    await workbench.locator(".quick-input-list .monaco-list-row").filter({ hasText: label }).first().waitFor();
    await workbench.keyboard.press("Enter");
  };
  const read = (path) => readFile(join(repo, path), "utf8");
  const status = workbench.locator(".statusbar-item").filter({ hasText: "Agent changes" });
  const pane = workbench.locator(".pane").filter({ has: workbench.locator(".pane-header", { hasText: "Agent Changes" }) });
  const row = (name) => pane.locator(".monaco-list-row").filter({ hasText: name }).first();
  const rowAction = async (name, label) => { await row(name).hover(); await row(name).locator(`.action-label[aria-label="${label}"]`).click(); };
  const visibleDiff = () => workbench.locator(".monaco-diff-editor").filter({ visible: true }).first();
  const diffText = async () => {
    const diff = visibleDiff(); await diff.waitFor();
    const text = async (side) => ((await diff.locator(`.editor.${side} .view-lines`).textContent()) ?? "").replaceAll(" ", " ");
    return { before: await text("original"), after: await text("modified") };
  };

  await status.filter({ hasText: "4 files" }).waitFor({ timeout: 60_000 });
  await runCommand("Omni for T3 Code: Show Agent Changes");
  for (const name of ["Fix the greeting", "greeting.txt", "notes.txt", "config.txt", "old.txt"]) await row(name).waitFor();
  await workbench.screenshot({ path: join(evidence, "agent-review-view.png") });
  console.log("PASS: the Agent Changes view and status bar list the turn's four files under its conversation");

  await row("greeting.txt").click();
  await workbench.waitForFunction(() => {
    const diff = [...document.querySelectorAll(".monaco-diff-editor")].find((node) => node.getBoundingClientRect().height > 0);
    return diff?.querySelector(".editor.modified .view-lines")?.textContent?.includes("world");
  });
  const greeting = await diffText();
  assert.ok(greeting.before.includes("Hello") && !greeting.before.includes("world"), `reviewed side: ${greeting.before}`);
  assert.ok(greeting.after.includes("Hello, world"), `real file side: ${greeting.after}`);
  await workbench.screenshot({ path: join(evidence, "agent-review-diff.png") });
  await workbench.locator('.editor-actions .action-label[aria-label="Accept Agent Change"]').filter({ visible: true }).first().click();
  await row("greeting.txt").waitFor({ state: "detached" });
  assert.equal(await read("greeting.txt"), "Hello, world\n", "Accept never changes the file");
  await status.filter({ hasText: "3 files" }).waitFor();
  await workbench.locator(".tab").filter({ hasText: "greeting.txt" }).waitFor({ state: "detached" });
  console.log("PASS: the diff compares the reviewed copy with the real file, and Accept in its title bar marks it reviewed without changing it");

  await rowAction("notes.txt", "Reject Agent Change");
  await row("notes.txt").waitFor({ state: "detached" });
  assert.equal(existsSync(join(repo, "notes.txt")), false, "Rejecting a created file deletes it");
  await row("old.txt").click();
  const deleted = await diffText();
  assert.ok(deleted.before.includes("old"), `a deleted file's diff shows its reviewed content: ${deleted.before}`);
  await rowAction("old.txt", "Reject Agent Change");
  await row("old.txt").waitFor({ state: "detached" });
  assert.equal(await read("old.txt"), "old\n", "Rejecting a deleted file brings it back");
  await workbench.locator(".tab").filter({ hasText: "old.txt" }).waitFor({ state: "detached" });
  console.log("PASS: inline Reject deletes a file the agent created and restores one it deleted; reviewed files' diff tabs close");

  await rowAction("config.txt", "Reject Agent Change");
  const dialog = workbench.locator(".monaco-dialog-box").filter({ visible: true });
  await dialog.filter({ hasText: "config.txt" }).waitFor();
  await workbench.screenshot({ path: join(evidence, "agent-review-reject-edited.png") });
  await dialog.getByRole("button", { name: "Reject, keep mine as .yours" }).click();
  await status.waitFor({ state: "hidden" });
  assert.equal(await read("config.txt"), "port=1\n");
  assert.equal(await read("config.txt.yours"), "port=2\nuser=1\n");
  await pane.waitFor({ state: "hidden" });
  console.log("PASS: rejecting a file the user also edited asks first and keeps their version as .yours; the view and status bar clear when nothing is pending");
} catch (error) {
  await workbench?.screenshot({ path: join(evidence, "agent-review-failure.png") }).catch(() => undefined);
  console.error(`FAIL; VS Code log: ${join(profile, "code.log")}; evidence: ${evidence}`);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  child.kill();
  isolated.stop();
  await rm(repo, { recursive: true, force: true });
}
