import "dotenv/config";
import { Dropbox } from "dropbox";
import { getDropboxClient } from "./auth.js";
import { scanDropbox, saveScanCache, loadScanCache } from "./scan.js";
import {
  findDuplicates,
  groupByFolderPairs,
  printDuplicateSummary,
  printFolderPairSummary,
} from "./duplicates.js";
import { promptForFolderPair, promptForDuplicateGroup } from "./prompt.js";
import { deleteFiles, checkAndDeleteEmptyFolder } from "./delete.js";
import { formatBytes } from "./progress.js";
import { select } from "@inquirer/prompts";
import type { CliOptions, DropboxFileEntry } from "./types.js";

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const opts: CliOptions = {
    dryRun: false,
    folder: "/",
    useCache: false,
    cachePath: "scan-cache.ndjson",
    minSize: 0,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--folder":
        opts.folder = args[++i];
        break;
      case "--cache":
        opts.useCache = true;
        break;
      case "--cache-path":
        opts.cachePath = args[++i];
        break;
      case "--min-size":
        opts.minSize = parseMinSize(args[++i]);
        break;
      case "--help":
        printHelp();
        process.exit(0);
    }
  }

  return opts;
}

function parseMinSize(val: string): number {
  const match = val.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i);
  if (!match) {
    console.error(`Invalid --min-size value: ${val}`);
    process.exit(1);
  }
  const num = parseFloat(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4,
  };
  return Math.floor(num * multipliers[unit]);
}

function printHelp(): void {
  console.log(`
dropbox-dedup — Find and remove duplicate files in Dropbox

Usage: npm start -- [options]

Options:
  --dry-run         Show what would be deleted without actually deleting
  --folder PATH     Only scan a specific Dropbox folder (default: entire Dropbox)
  --cache           Use cached scan results if available (skip API scan)
  --cache-path PATH Path to cache file (default: scan-cache.ndjson)
  --min-size SIZE   Only show duplicates above this size (e.g., 1mb, 500kb)
  --help            Show this help message

Examples:
  npm start                           # Full scan + interactive dedup
  npm start -- --dry-run              # Preview without deleting
  npm start -- --cache                # Re-analyze using cached scan
  npm start -- --folder /Photos       # Only scan /Photos
  npm start -- --min-size 10mb        # Only duplicates >= 10 MB
`);
}

// Mutable file list — shared state for checkpoint saving
let fileList: DropboxFileEntry[] = [];
let cachePath = "scan-cache.ndjson";
let cacheIsDirty = false;

function saveCheckpoint(): void {
  if (!cacheIsDirty) return;
  saveScanCache(fileList, cachePath);
  cacheIsDirty = false;
  console.log(`  Cache updated (${fileList.length.toLocaleString()} files remaining)`);
}

function removeDeletedFromFileList(deletedPaths: Set<string>): void {
  if (deletedPaths.size === 0) return;
  const before = fileList.length;
  fileList = fileList.filter((f) => !deletedPaths.has(f.pathLower));
  const removed = before - fileList.length;
  if (removed > 0) {
    cacheIsDirty = true;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs();
  cachePath = opts.cachePath;
  const logPath = "deletions.log";

  if (opts.dryRun) {
    console.log("*** DRY RUN MODE — no files will be deleted ***\n");
  }

  // Save cache on exit (Ctrl+C, quit, or normal exit)
  const onExit = () => {
    saveCheckpoint();
    process.exit(0);
  };
  process.on("SIGINT", onExit);
  process.on("SIGTERM", onExit);

  const dbx = await getDropboxClient();

  // Step 1: Scan or load cache
  if (opts.useCache) {
    fileList = await loadScanCache(opts.cachePath);
    if (fileList.length === 0) {
      console.log("No cache found. Running a fresh scan...\n");
      fileList = await runScan(dbx, opts);
    }
  } else {
    fileList = await runScan(dbx, opts);
  }

  // Step 2: Find duplicates
  let groups = findDuplicates(fileList);

  // Apply min-size filter
  if (opts.minSize > 0) {
    groups = groups.filter((g) => g.size >= opts.minSize);
    console.log(
      `Filtered to ${groups.length} groups with files >= ${formatBytes(opts.minSize)}`
    );
  }

  if (groups.length === 0) {
    console.log("\nNo duplicates found! Your Dropbox is clean.");
    return;
  }

  printDuplicateSummary(groups);

  // Step 3: Choose mode
  const folderPairs = groupByFolderPairs(groups);

  const mode = await select({
    message: "How would you like to review duplicates?",
    choices: [
      {
        name: `By folder pairs (${folderPairs.length} pairs found)`,
        value: "folders" as const,
        description: "Review folders that share duplicate files, delete by folder",
      },
      {
        name: `By individual file (${groups.length} duplicate groups)`,
        value: "files" as const,
        description: "Review each duplicate one at a time",
      },
    ],
  });

  let totalDeleted = 0;
  let totalSpaceSaved = 0;
  const foldersToCheck = new Set<string>();

  if (mode === "folders") {
    printFolderPairSummary(folderPairs);

    for (let i = 0; i < folderPairs.length; i++) {
      const pair = folderPairs[i];
      const result = await promptForFolderPair(pair, i, folderPairs.length);

      if (result.action === "quit") {
        console.log("\nStopping. Saving progress...");
        saveCheckpoint();
        break;
      }

      if (result.action === "delete" && result.toDelete.length > 0) {
        const keptFiles = pair.matchedFiles
          .flat()
          .filter((f) => !result.toDelete.some((d) => d.path === f.path));
        const keptPath = keptFiles[0]?.folder ?? "unknown";

        const { deletedCount, deletedPaths } = await deleteFiles(
          dbx,
          result.toDelete,
          keptPath,
          opts.dryRun,
          logPath
        );
        totalDeleted += deletedCount;
        totalSpaceSaved += result.toDelete.reduce((s, f) => s + f.size, 0);

        // Remove deleted files from cache
        removeDeletedFromFileList(deletedPaths);
        saveCheckpoint();

        for (const f of result.toDelete) {
          foldersToCheck.add(f.folder);
        }
      }
    }
  } else {
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const result = await promptForDuplicateGroup(group, i, groups.length);

      if (result.action === "quit") {
        console.log("\nStopping. Saving progress...");
        saveCheckpoint();
        break;
      }

      if (result.action === "delete" && result.toDelete.length > 0) {
        const kept = group.files.find(
          (f) => !result.toDelete.some((d) => d.path === f.path)
        );
        const { deletedCount, deletedPaths } = await deleteFiles(
          dbx,
          result.toDelete,
          kept?.path ?? "unknown",
          opts.dryRun,
          logPath
        );
        totalDeleted += deletedCount;
        totalSpaceSaved += group.size * result.toDelete.length;

        // Remove deleted files from cache
        removeDeletedFromFileList(deletedPaths);
        saveCheckpoint();

        for (const f of result.toDelete) {
          foldersToCheck.add(f.folder);
        }
      }
    }
  }

  // Step 4: Check for empty folders
  if (foldersToCheck.size > 0) {
    console.log(`\nChecking ${foldersToCheck.size} folder(s) for emptiness...`);
    for (const folder of foldersToCheck) {
      const wasEmpty = await checkAndDeleteEmptyFolder(dbx, folder, opts.dryRun);
      if (wasEmpty) {
        totalDeleted++;
      }
    }
  }

  // Final cache save
  saveCheckpoint();

  // Summary
  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Session Complete`);
  console.log(`${"=".repeat(60)}`);
  console.log(`  Files deleted:    ${totalDeleted}`);
  console.log(`  Space reclaimed:  ${formatBytes(totalSpaceSaved)}`);
  console.log(`  Deletion log:     ${logPath}`);
  if (opts.dryRun) {
    console.log(`  (Dry run — no files were actually deleted)`);
  } else {
    console.log(`  Deleted files are in Dropbox trash (recoverable for 30 days)`);
  }
  console.log(`${"=".repeat(60)}\n`);
}

async function runScan(dbx: any, opts: CliOptions) {
  console.log(
    `Scanning ${opts.folder === "/" ? "entire Dropbox" : opts.folder}...\n`
  );

  const files = await scanDropbox(dbx, opts.folder, (progress) => {
    process.stdout.write(
      `\r  Files: ${progress.filesFound.toLocaleString()}  |  Folders: ${progress.foldersFound.toLocaleString()}  |  API calls: ${progress.apiCalls}`
    );
  });

  // Clear the progress line
  process.stdout.write("\r" + " ".repeat(80) + "\r");
  console.log(
    `Scan complete: ${files.length.toLocaleString()} files found\n`
  );

  // Save cache
  saveScanCache(files, opts.cachePath);

  return files;
}

main().catch((err) => {
  console.error("\nFatal error:", err);
  saveCheckpoint();
  process.exit(1);
});
