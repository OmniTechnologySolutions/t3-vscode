import { rename } from "node:fs/promises";

const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Renames `temporary` over `file`. On Windows the rename fails with EPERM, EACCES or EBUSY while another
 * handle (a reader, the indexer or antivirus) briefly holds the target open, so it retries for about two seconds.
 */
export async function replaceFile(temporary: string, file: string, options: { platform?: NodeJS.Platform; rename?: typeof rename; attempts?: number; delayMs?: number } = {}): Promise<void> {
  const move = options.rename ?? rename, attempts = (options.platform ?? process.platform) === "win32" ? options.attempts ?? 20 : 1;
  for (let attempt = 1; ; attempt++) {
    try { return await move(temporary, file); }
    catch (error) {
      if (attempt >= attempts || !TRANSIENT.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 100));
    }
  }
}
