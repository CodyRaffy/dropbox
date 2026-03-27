import { checkbox, select, confirm } from "@inquirer/prompts";
import type { DuplicateGroup, DropboxFileEntry, FolderPairGroup } from "./types.js";
import { formatBytes } from "./progress.js";

export interface PromptResult {
  action: "delete" | "skip" | "quit";
  toDelete: DropboxFileEntry[];
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export async function promptForFolderPair(
  pair: FolderPairGroup,
  index: number,
  total: number
): Promise<PromptResult> {
  const saveable = formatBytes(pair.totalSize / pair.folders.length);

  console.log(`\n${"━".repeat(60)}`);
  console.log(
    `  Folder Pair ${index + 1}/${total}  |  ${pair.fileCount} matching files  |  saving up to ${saveable}`
  );
  console.log(`${"━".repeat(60)}`);

  for (let i = 0; i < pair.folders.length; i++) {
    const folderFiles = pair.matchedFiles[i];
    const folderSize = folderFiles.reduce((sum, f) => sum + f.size, 0);
    console.log(
      `  ${i + 1}. ${pair.folders[i]}  (${folderFiles.length} matched files, ${formatBytes(folderSize)})`
    );
  }

  console.log(
  `\n  Note: Only the ${pair.fileCount} files with identical content in both folders`
  );
  console.log(`  are candidates. Unique files in each folder will NOT be touched.`);
  console.log();

  const choices = pair.folders.map((folder, i) => ({
    name: `Delete matched files from: ${folder}`,
    value: `folder-${i}` as const,
  }));

  const action = await select({
    message: "What would you like to do?",
    choices: [
      ...choices,
      { name: "Review individual files", value: "review" as const },
      { name: "Skip this pair", value: "skip" as const },
      { name: "Quit (stop processing)", value: "quit" as const },
    ],
  });

  if (action === "skip") {
    return { action: "skip", toDelete: [] };
  }

  if (action === "quit") {
    return { action: "quit", toDelete: [] };
  }

  if (action === "review") {
    // Show individual files and let user pick
    const allFiles = pair.matchedFiles.flat();
    const toDelete = await checkbox({
      message: "Select files to DELETE (must keep at least one copy of each):",
      choices: allFiles.map((f) => ({
        name: `${f.path}  (${formatBytes(f.size)}, ${formatDate(f.serverModified)})`,
        value: f,
      })),
    });

    if (toDelete.length === 0) {
      return { action: "skip", toDelete: [] };
    }

    console.log(`\n  Will delete ${toDelete.length} files:`);
    for (const f of toDelete) {
      console.log(`    ${f.path}`);
    }

    const ok = await confirm({
      message: "Proceed with deletion?",
      default: true,
    });

    if (!ok) return { action: "skip", toDelete: [] };
    return { action: "delete", toDelete };
  }

  // Folder-level deletion: "folder-0", "folder-1", etc.
  const folderIdx = parseInt(action.split("-")[1]);
  const toDelete = pair.matchedFiles[folderIdx];
  const keepIdx = folderIdx === 0 ? 1 : 0;

  console.log(`\n  Keeping ${pair.matchedFiles[keepIdx].length} files in: ${pair.folders[keepIdx]}`);
  console.log(`  Deleting ${toDelete.length} files from: ${pair.folders[folderIdx]}`);
  console.log(`  Space saved: ${formatBytes(toDelete.reduce((s, f) => s + f.size, 0))}`);

  const ok = await confirm({
    message: `Delete ${toDelete.length} matched files from ${pair.folders[folderIdx]}?`,
    default: false,
  });

  if (!ok) return { action: "skip", toDelete: [] };
  return { action: "delete", toDelete };
}

export async function promptForDuplicateGroup(
  group: DuplicateGroup,
  index: number,
  total: number
): Promise<PromptResult> {
  const fileSize = formatBytes(group.size);
  const saveable = formatBytes(group.totalWastedBytes);

  console.log(
    `\n${"━".repeat(60)}`
  );
  console.log(
    `  Duplicate Group ${index + 1}/${total}  |  ${fileSize} each  |  saving up to ${saveable}`
  );
  console.log(`  Hash: ${group.contentHash.substring(0, 16)}...`);
  console.log(`${"━".repeat(60)}`);

  for (let i = 0; i < group.files.length; i++) {
    const f = group.files[i];
    console.log(`  ${i + 1}. ${f.path}`);
    console.log(`     Modified: ${formatDate(f.serverModified)}`);
  }
  console.log();

  const action = await select({
    message: "What would you like to do?",
    choices: [
      { name: "Choose which to delete", value: "choose" as const },
      { name: "Keep newest, delete rest", value: "keep-newest" as const },
      { name: "Keep oldest, delete rest", value: "keep-oldest" as const },
      { name: "Skip this group", value: "skip" as const },
      { name: "Quit (stop processing)", value: "quit" as const },
    ],
  });

  if (action === "skip") {
    return { action: "skip", toDelete: [] };
  }

  if (action === "quit") {
    return { action: "quit", toDelete: [] };
  }

  if (action === "keep-newest" || action === "keep-oldest") {
    const sorted = [...group.files].sort(
      (a, b) =>
        new Date(a.serverModified).getTime() -
        new Date(b.serverModified).getTime()
    );
    const kept = action === "keep-newest" ? sorted[sorted.length - 1] : sorted[0];
    const toDelete = group.files.filter((f) => f.path !== kept.path);

    console.log(`  Keeping: ${kept.path}`);
    console.log(`  Deleting ${toDelete.length} file(s)`);

    const ok = await confirm({
      message: "Proceed with deletion?",
      default: true,
    });

    if (!ok) return { action: "skip", toDelete: [] };
    return { action: "delete", toDelete };
  }

  // Manual selection
  const toDelete = await checkbox({
    message: "Select files to DELETE (must keep at least one):",
    choices: group.files.map((f, i) => ({
      name: `${f.path}  (${formatDate(f.serverModified)})`,
      value: f,
    })),
    validate: (selected) => {
      if (selected.length === 0) return "Select at least one file to delete.";
      if (selected.length === group.files.length)
        return "You must keep at least one copy! Deselect one.";
      return true;
    },
  });

  const kept = group.files.filter((f) => !toDelete.includes(f));
  console.log(`\n  Keeping:`);
  for (const f of kept) {
    console.log(`    ${f.path}`);
  }
  console.log(`  Deleting:`);
  for (const f of toDelete) {
    console.log(`    ${f.path}`);
  }

  const ok = await confirm({
    message: "Proceed with deletion?",
    default: true,
  });

  if (!ok) return { action: "skip", toDelete: [] };
  return { action: "delete", toDelete };
}
