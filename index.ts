/**
 * New & Delete extension
 *
 * /nn  — starts a new session and archives the current session file as a single
 *        rotating backup (.nn.bak) in the same session directory.
 * /nnr — restores that backup: swaps it with the current session, so /nnr is its
 *        own inverse and nothing is ever discarded.
 *
 * Running /nn again replaces the previous backup with the then-current session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withUILock } from "./ui-lock";

// Single rotating backup slot per session directory.
// Not *.jsonl so pi's session discovery (findMostRecentSession / session list) ignores it.
const BAK_NAME = ".nn.bak";
// Evidence trail for failures that happen where nobody can see them: a session
// replacement can take pi down before anything lands in the transcript.
const LOG_NAME = ".nn.log";

/** Append one failure to the session directory's log. Never throws, never
 *  awaits — the caller may be mid-teardown. */
function logFailure(logPath: string, what: string, error: unknown, extra?: Record<string, string>): void {
  const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  const fields = extra ? ` ${JSON.stringify(extra)}` : "";
  void fs.appendFile(logPath, `[${new Date().toISOString()}] ${what}${fields}: ${detail}\n`, "utf8").catch(() => {});
}

/** Report an outcome to the UI.
 *
 *  A ctx handed to `withSession` can already be dead: pi invalidates a
 *  session's runner on dispose, and every accessor of a ctx built from an
 *  invalidated runner throws. Reporting must never be what exits pi, so a
 *  failure here is logged and dropped — the outcome itself already happened. */
function safeNotify(
  ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
  message: string,
  type: "info" | "warning",
  logPath: string,
): void {
  try {
    ctx.ui.notify(message, type);
  } catch (e) {
    logFailure(logPath, `notify failed: ${message}`, e);
  }
}

/**
 * Rebuild pi's own session file name from the backup's header entry, so the
 * restored session sorts and reads like any other session in /resume:
 *   {"type":"session","id":"<id>","timestamp":"2026-10-04T08:50:27.608Z",...}
 *   -> 2026-10-04T08-50-27-608Z_<id>.jsonl
 */
function sessionFileNameFromHeader(firstLine: string): string | null {
  let header: unknown;
  try {
    header = JSON.parse(firstLine);
  } catch {
    return null;
  }
  if (!header || typeof header !== "object") return null;
  const h = header as { type?: unknown; id?: unknown; timestamp?: unknown };
  const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
  const SAFE_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  if (
    h.type !== "session" ||
    typeof h.id !== "string" || !SAFE_ID.test(h.id) ||
    typeof h.timestamp !== "string" || !SAFE_TS.test(h.timestamp)
  ) {
    return null;
  }
  return `${h.timestamp.replace(/[:.]/g, "-")}_${h.id}.jsonl`;
}

export default function nnExtension(pi: ExtensionAPI) {
  pi.registerCommand("nn", {
    description: "Start a new session; archive the current one as a backup (replaces previous backup)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const sessionFile = ctx.sessionManager.getSessionFile();

      if (!sessionFile) {
        ctx.ui.notify("No session file to back up (ephemeral session)", "info");
        return;
      }

      const bakPath = path.join(path.dirname(sessionFile), BAK_NAME);

      // Confirm before archiving
      const ok = await withUILock(() =>
        ctx.ui.confirm(
          "Back up current session?",
          `This will start a new session and move the current session to:\n${bakPath}\nAny previous backup will be deleted.`,
        ),
      );

      if (!ok) {
        ctx.ui.notify("Cancelled", "info");
        return;
      }

      // Second confirmation for sessions with a custom name
      const sessionName = ctx.sessionManager.getSessionName();
      if (sessionName) {
        const ok2 = await withUILock(() =>
          ctx.ui.confirm(
            "Back up named session?",
            `This session has a custom name ("${sessionName}").\nIts previous backup will be replaced. Continue?`,
          ),
        );

        if (!ok2) {
          ctx.ui.notify("Cancelled", "info");
          return;
        }
      }

      const hadBackup = await fs
        .access(bakPath)
        .then(() => true, () => false);

      // Start a fresh session first, then move the old file inside the callback
      // to avoid any race with the session manager's teardown/flush logic.
      const fileToMove = sessionFile;
      const logPath = path.join(path.dirname(sessionFile), LOG_NAME);
      const result = await ctx.newSession({
        withSession: async (newCtx) => {
          // The fs work and the report stay separate: wrapping the notify in
          // this try used to report a dead replacement ctx as a failed rename,
          // and the catch's own notify re-threw it as an uncaught error.
          let report: string;
          let tone: "info" | "warning" = "info";
          try {
            // Verify source exists before touching any existing backup.
            await fs.access(fileToMove);
            await fs.rename(fileToMove, bakPath);
            report = hadBackup
              ? "New session started; previous backup replaced"
              : "New session started; session backed up";
          } catch (e) {
            logFailure(logPath, "backup", e, { from: fileToMove, to: bakPath });
            // ENOENT means the old file is already gone — the backup slot will be
            // empty, which is still a valid end state.
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
              report = "New session started; old session already gone (nothing backed up)";
            } else {
              tone = "warning";
              report = `New session started; could not back up old file: ${e instanceof Error ? e.message : String(e)}`;
            }
          }
          safeNotify(newCtx, report, tone, logPath);
        },
      });

      // Cancellation happens before teardown, so this ctx is still live — but
      // any use of the old ctx after newSession() is the pattern that breaks, so
      // it goes through the guarded path too.
      if (result.cancelled) {
        safeNotify(ctx, "New session was cancelled; old session kept", "info", logPath);
      }
    },
  });

  pi.registerCommand("nnr", {
    description: "Restore the .nn.bak backup, swapping it with the current session (run again to swap back)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const sessionFile = ctx.sessionManager.getSessionFile();

      if (!sessionFile) {
        ctx.ui.notify("No session to restore into (ephemeral session)", "info");
        return;
      }

      const sessionDir = path.dirname(sessionFile);
      const bakPath = path.join(sessionDir, BAK_NAME);

      // Defensive: a session switched onto the backup file itself has nowhere to swap.
      if (path.resolve(sessionFile) === path.resolve(bakPath)) {
        ctx.ui.notify(
          `This session is the ${BAK_NAME} file itself; rename it to *.jsonl before restoring`,
          "warning",
        );
        return;
      }

      let firstLine: string;
      try {
        const fh = await fs.open(bakPath, "r");
        try {
          const buf = Buffer.alloc(8192);
          const { bytesRead } = await fh.read(buf, 0, 8192, 0);
          const text = buf.toString("utf8", 0, bytesRead);
          const nl = text.indexOf("\n");
          firstLine = (nl === -1 ? text : text.slice(0, nl)).replace(/\r$/, "");
        } finally {
          await fh.close();
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          ctx.ui.notify(`No backup to restore (${BAK_NAME} is empty)`, "info");
        } else {
          ctx.ui.notify(`Could not read ${BAK_NAME}: ${e instanceof Error ? e.message : String(e)}`, "warning");
        }
        return;
      }

      const name = sessionFileNameFromHeader(firstLine);
      if (!name) {
        ctx.ui.notify(
          `${BAK_NAME} header is unreadable; restore aborted. Rename it to *.jsonl by hand to recover it.`,
          "warning",
        );
        return;
      }

      // Keep pi's name, but never clobber an existing session file.
      let targetPath = path.join(sessionDir, name);
      if (path.resolve(targetPath) === path.resolve(sessionFile)) {
        ctx.ui.notify("The backup belongs to this session; nothing to swap", "info");
        return;
      }
      if (await fs.access(targetPath).then(() => true, () => false)) {
        const base = name.slice(0, -".jsonl".length);
        let i = 1;
        while (await fs.access(path.join(sessionDir, `${base}-${i}.jsonl`)).then(() => true, () => false)) {
          i++;
        }
        targetPath = path.join(sessionDir, `${base}-${i}.jsonl`);
      }

      const ok = await withUILock(() =>
        ctx.ui.confirm(
          "Restore backed-up session?",
          `Restore:\n  ${bakPath}\n  -> ${targetPath}\n\nCurrent session moves to:\n  ${bakPath}\n\nRun /nnr again to swap back.`,
        ),
      );
      if (!ok) {
        ctx.ui.notify("Cancelled", "info");
        return;
      }

      // Free the slot and give the backup a real session name before switching,
      // so the live session is never the backup file itself.
      try {
        await fs.rename(bakPath, targetPath);
      } catch (e) {
        ctx.ui.notify(`Could not restore backup: ${e instanceof Error ? e.message : String(e)}`, "warning");
        return;
      }

      // Move the outgoing session into the slot only after the old session manager
      // has been torn down, so nothing appends to a file we have already renamed.
      const outgoing = sessionFile;
      const logPath = path.join(sessionDir, LOG_NAME);
      let result: { cancelled?: boolean };
      let swappedOutgoing = false;
      try {
        result = await ctx.switchSession(targetPath, {
          withSession: async (newCtx) => {
            let report: string;
            let tone: "info" | "warning" = "info";
            try {
              await fs.rename(outgoing, bakPath);
              swappedOutgoing = true;
              report = `Restored ${path.basename(targetPath)}; previous session moved to ${BAK_NAME}`;
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                report = `Restored ${path.basename(targetPath)}; previous session was empty (nothing moved to ${BAK_NAME})`;
              } else {
                logFailure(logPath, "swap", e, { from: outgoing, to: bakPath });
                tone = "warning";
                report = `Restored, but the previous session was left at ${outgoing} (${e instanceof Error ? e.message : String(e)})`;
              }
            }
            safeNotify(newCtx, report, tone, logPath);
          },
        });
      } catch (e) {
        let undoFailed = false;
        if (!swappedOutgoing) {
          try {
            await fs.rename(targetPath, bakPath);
          } catch (undoErr) {
            undoFailed = true;
            logFailure(logPath, "switchSession-undo", undoErr, { from: targetPath, to: bakPath });
          }
        }
        logFailure(logPath, "switchSession", e, { target: targetPath, bak: bakPath });
        safeNotify(
          ctx,
          swappedOutgoing
            ? `Restore encountered an error after swapping sessions (restored file at ${targetPath}; previous session in ${BAK_NAME}): ${e instanceof Error ? e.message : String(e)}`
            : undoFailed
              ? `Restore failed and backup could not be moved back (left at ${targetPath}): ${e instanceof Error ? e.message : String(e)}`
              : `Restore failed; backup put back (${e instanceof Error ? e.message : String(e)})`,
          "warning",
          logPath,
        );
        return;
      }

      // Cancellation happens before teardown, so the switch never happened: undo the rename.
      if (result.cancelled) {
        try {
          await fs.rename(targetPath, bakPath);
          safeNotify(ctx, "Restore cancelled; backup put back", "info", logPath);
        } catch (undoErr) {
          logFailure(logPath, "cancel-undo", undoErr, { from: targetPath, to: bakPath });
          safeNotify(ctx, `Restore cancelled, but backup could not be moved back (left at ${targetPath})`, "warning", logPath);
        }
      }
    },
  });
}
