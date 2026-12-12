/** T3's No project chats each get a folder without Git; Omni must not treat it as a Git worktree. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { v2Project, v2ThreadShell } from "../../vendor/client-runtime/src/state/orchestrationV2TestFixtures";
import { HostState } from "./hostState";
import { FakeTransport, credentials, server } from "./testing/fakeTransport";

/** An empty window with worktree support, whose server's No project folder already has one chat in its own folder. */
async function fixture(t: { after(action: () => Promise<void> | void): void }) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "t3-no-project-"));
  const scratch = join(home, "scratch"), chatFolder = join(scratch, "chat-1");
  await mkdir(chatFolder, { recursive: true });
  const client = new FakeTransport();
  const scratchProject = ProjectId.make("scratch-project");
  client.config = { ...client.config, scratchWorkspaceRoot: scratch };
  client.shell = { ...client.shell, projects: [{ ...v2Project, id: scratchProject, workspaceRoot: scratch, title: "No project" }],
    threads: [{ ...v2ThreadShell, id: ThreadId.make("earlier"), projectId: scratchProject, worktreePath: chatFolder, branch: null }] };
  const host = new HostState({ home, credentials, discover: async () => ({ ok: true, server }), reconnectDelayMs: 0,
    pickProject: async () => ({ noProject: true }), worktreeStorageRoot: join(home, "storage") }, client);
  // Close the host before removing its folders: Windows refuses to remove a folder still in use.
  t.after(async () => { await host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await host.start();
  return { host, client, chatFolder };
}

test("a new No project chat started from an earlier one sends in that chat's folder, without Git", async (t) => {
  const { host, client, chatFolder } = await fixture(t);
  await host.selectThread("earlier");
  await host.newThread();
  assert.deepEqual(host.snapshot().draft.workspace, { type: "existing", path: chatFolder });
  await host.sendMessage("hello without a project");
  const sent = client.commands.findLast((command) => command.type === "message.dispatch");
  assert.ok(sent, "the message is sent");
  assert.equal(host.snapshot().threads.find((thread) => thread.id === sent.threadId)?.worktreePath, chatFolder);
});

test("a new worktree in a No project chat explains that worktrees need Git", async (t) => {
  const { host, client } = await fixture(t);
  await host.chooseProject();
  await host.configureWorktree({ type: "new", baseRef: "HEAD" }, "scratch-project");
  await assert.rejects(host.sendMessage("hello"), /Worktrees need a Git repository/);
  assert.equal(client.commands.some((command) => command.type === "message.dispatch"), false);
});

test("a No project chat whose folder was removed says so", async (t) => {
  const { host } = await fixture(t);
  await host.selectThread("earlier");
  await host.newThread();
  await assert.rejects(host.configureWorktree({ type: "existing", path: join(tmpdir(), "t3-missing-chat-folder") }, "scratch-project"), /no longer available/);
});
