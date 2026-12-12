# Plan: review agent changes (Phase 1)

Status: approved design, 2026-12-12. Phase 2 (Accept/Reject above each change in the normal editor) follows later and reuses everything here.

## Goal

For a conversation whose checkout is on this computer, list what the agent changed that the user hasn't reviewed yet, and let them accept or reject it per file or for the whole conversation, using VS Code's own diff editor against the real file.

Out of scope: conversations on paired machines (their files are not on this computer), and hunk-level actions on binary files.

## Model

- **Reviewed ref:** `refs/t3/vscode/reviewed/<sha256(threadId)>`, a Git tree like the existing turn-start refs (`turnBaseline.ts`). It is created from the first turn's turn-start baseline when that conversation's first response with changes finishes, so earlier history is never shown as pending.
- **Agent-touched paths:** the union of `turnDiffFiles` across turns completed after the ref was last moved. The paths are stored with the ref in a `refs/t3/vscode/reviewed-paths/<hash>` blob (JSON), so they survive reloads.
- **Pending changes:** for each agent-touched path, compare the reviewed tree with the working-tree file. A path drops out when they match, including after the user hand-reverts it. User edits to other files never appear.
- **Accept file:** write a new tree with that path's entry set to the working-tree content (an isolated index, as in `captureTurnBaseline`), move the ref, and remove the path.
- **Reject file:** restore the path from the reviewed tree. If `restoreAttribution` shows the user also edited it, ask first; when the user keeps their version, save it as `<path>.yours`, as restore does today. Refused while the conversation (or another one sharing the checkout) has an active response.
- **Accept all / Reject all:** the same, over every pending path.

## Steps

1. `src/host/agentReview.ts`, pure Git logic with an injected `GitRunner`:
   - `ensureReviewed`, `recordTurnPaths`, `pendingChanges` (path, +/- counts, binary flag), `acceptPaths`, `rejectPaths`.
   - Tests in `agentReview.test.ts` against temporary repos: creation, multiple turns adding up, hand revert drops out, user-only edits excluded, accept and reject, conflict on reject, rename, delete, binary, Windows paths and CRLF.
2. Hook into `hostState.ts` where a turn completes for a local checkout (next to the existing `captureTurnBaseline` calls). Record that turn's paths, then refresh. Run it on the cwd or worktree path the turn used.
3. **Agent changes view:** a native tree view `t3.agentChanges` in the existing `t3-sidebar` container, below the webview.
   - Rows: conversation, then files, with +/- counts.
   - Inline actions: Accept, Reject, Open diff. Title actions: Accept all, Reject all.
   - Hidden when nothing is pending (`when` context key).
4. **Diff:** extend `nativeDiff.ts` with a mode whose left side is the reviewed tree's copy, served by the existing virtual-file provider, and whose right side is the real `file:` URI. VS Code then gives per-change revert arrows and editing. The diff title has Accept and Reject buttons (`editor/title` menus, scoped by a context key).
5. **Status bar:** "Agent changes: N files", hidden at 0, opens the view. Setting `t3-vscode.agentReview.openDiffOnTurnEnd` (off) opens the first pending diff when a turn finishes.
6. A file watcher on pending paths, debounced, keeps counts current as the user edits or reverts.
7. **Docs:**
   - A user-guide section, "Reviewing agent changes".
   - A `feature-history.md` Unreleased entry.
   - A CHANGELOG entry when released.
8. **UI check:** `scripts/verify-agent-review.mjs` drives real VS Code on an invisible display (in CI too) with a synthetic turn: view and count, diff, Accept, Reject for created, deleted and user-edited files.

## Risks

- **Ref accounting across `Restore files to this point` and `Edit from here`:** after a restore, re-baseline the reviewed ref to the restored checkpoint and drop the paths.
- **Worktree conversations:** each worktree has its own refs (`git -C <worktree>` shares the repository's refs), so the key includes the thread ID only, which is unique.
- **Large repos:** limit `pendingChanges` to agent-touched paths and never run a whole-tree status.
