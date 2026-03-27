import { Dropbox } from "dropbox";
import fs from "node:fs";
import type { DropboxFileEntry, DeletionRecord } from "./types.js";

const BATCH_SIZE = 1000;
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;
const POLL_INTERVAL_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(
  fn: () => Promise<T>,
  label: string
): Promise<T> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const status = err?.status;
      const isRateLimit = status === 429;
      const isServerError = status >= 500;

      if ((isRateLimit || isServerError) && attempt < MAX_RETRIES) {
        const retryAfter = err?.headers?.get?.("retry-after");
        const delayMs = retryAfter
          ? parseInt(retryAfter) * 1000
          : BASE_DELAY_MS * Math.pow(2, attempt);
        console.log(`  Rate limited on ${label}, retrying in ${(delayMs / 1000).toFixed(0)}s (attempt ${attempt + 1}/${MAX_RETRIES})...`);
        await sleep(delayMs);
        continue;
      }

      throw err;
    }
  }
  throw new Error("Unreachable");
}

export interface DeleteResult {
  deletedCount: number;
  deletedPaths: Set<string>;
}

async function deleteBatch(
  dbx: Dropbox,
  files: DropboxFileEntry[],
  keptPath: string,
  logPath: string
): Promise<{ deleted: DropboxFileEntry[]; failed: DropboxFileEntry[] }> {
  const entries = files.map((f) => ({ path: f.path }));

  // Submit the batch
  const submitResult = await withRetry(
    () => dbx.filesDeleteBatch({ entries }),
    `batch delete (${files.length} files)`
  );

  const result = submitResult.result;
  let jobResult: any;

  if (result[".tag"] === "complete") {
    // Small batches may complete synchronously
    jobResult = result;
  } else if (result[".tag"] === "async_job_id") {
    // Poll for completion
    const jobId = result.async_job_id;
    console.log(`  Batch submitted (${files.length} files), waiting for completion...`);

    while (true) {
      await sleep(POLL_INTERVAL_MS);
      const checkResult = await withRetry(
        () => dbx.filesDeleteBatchCheck({ async_job_id: jobId }),
        "batch check"
      );

      if (checkResult.result[".tag"] === "complete") {
        jobResult = checkResult.result;
        break;
      } else if (checkResult.result[".tag"] === "failed") {
        console.error("  Batch job failed");
        return { deleted: [], failed: files };
      }
      // "in_progress" — keep polling
    }
  } else {
    console.error("  Unexpected batch response:", result[".tag"]);
    return { deleted: [], failed: files };
  }

  // Process results
  const deleted: DropboxFileEntry[] = [];
  const failed: DropboxFileEntry[] = [];
  const entries_result = jobResult.entries ?? [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const entry = entries_result[i];
    const record: DeletionRecord = {
      timestamp: new Date().toISOString(),
      path: file.path,
      contentHash: file.contentHash,
      size: file.size,
      keptPath,
    };

    if (entry?.[".tag"] === "success") {
      deleted.push(file);
      fs.appendFileSync(logPath, JSON.stringify(record) + "\n");
    } else if (entry?.[".tag"] === "failure") {
      const summary = entry.failure?.error_summary ?? entry.failure?.[".tag"] ?? "unknown";
      if (summary.includes("path_lookup/not_found")) {
        console.log(`  Already gone: ${file.path}`);
        deleted.push(file); // remove from cache
      } else {
        console.error(`  Failed: ${file.path} — ${summary}`);
        failed.push(file);
        fs.appendFileSync(logPath, JSON.stringify({ ...record, error: true }) + "\n");
      }
    } else {
      // Shouldn't happen, but treat as failed
      failed.push(file);
    }
  }

  return { deleted, failed };
}

export async function deleteFiles(
  dbx: Dropbox,
  files: DropboxFileEntry[],
  keptPath: string,
  dryRun: boolean,
  logPath: string
): Promise<DeleteResult> {
  const deletedPaths = new Set<string>();

  if (dryRun) {
    for (const file of files) {
      console.log(`  [DRY RUN] Would delete: ${file.path}`);
      const record: DeletionRecord = {
        timestamp: new Date().toISOString(),
        path: file.path,
        contentHash: file.contentHash,
        size: file.size,
        keptPath,
      };
      fs.appendFileSync(logPath, JSON.stringify(record) + "\n");
      deletedPaths.add(file.pathLower);
    }
    return { deletedCount: 0, deletedPaths };
  }

  let totalDeleted = 0;

  // Process in chunks of BATCH_SIZE (API max is 1000)
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const chunk = files.slice(i, i + BATCH_SIZE);
    const { deleted, failed } = await deleteBatch(dbx, chunk, keptPath, logPath);

    for (const file of deleted) {
      deletedPaths.add(file.pathLower);
    }
    totalDeleted += deleted.length;

    console.log(`  Batch complete: ${deleted.length} deleted, ${failed.length} failed`);
  }

  return { deletedCount: totalDeleted, deletedPaths };
}

export async function checkAndDeleteEmptyFolder(
  dbx: Dropbox,
  folderPath: string,
  dryRun: boolean
): Promise<boolean> {
  if (folderPath === "/" || folderPath === "") return false;

  try {
    const result = await withRetry(
      () => dbx.filesListFolder({ path: folderPath, limit: 1 }),
      folderPath
    );

    if (result.result.entries.length === 0) {
      if (dryRun) {
        console.log(`  [DRY RUN] Folder is now empty, would delete: ${folderPath}`);
      } else {
        await withRetry(
          () => dbx.filesDeleteV2({ path: folderPath }),
          folderPath
        );
        console.log(`  Deleted empty folder: ${folderPath}`);
      }
      return true;
    }
  } catch {
    // Folder may already be gone or inaccessible
  }

  return false;
}
