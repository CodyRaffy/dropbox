import type { DropboxFileEntry, DuplicateGroup, FolderPairGroup } from "./types.js";
import { formatBytes } from "./progress.js";

export function findDuplicates(files: DropboxFileEntry[]): DuplicateGroup[] {
  // Group files by content_hash
  const hashMap = new Map<string, DropboxFileEntry[]>();

  for (const file of files) {
    const existing = hashMap.get(file.contentHash);
    if (existing) {
      existing.push(file);
    } else {
      hashMap.set(file.contentHash, [file]);
    }
  }

  // Filter to groups with 2+ files and build DuplicateGroup objects
  const groups: DuplicateGroup[] = [];

  for (const [hash, groupFiles] of hashMap) {
    if (groupFiles.length < 2) continue;

    const size = groupFiles[0].size;
    const wastedCopies = groupFiles.length - 1;

    groups.push({
      contentHash: hash,
      size,
      totalWastedBytes: size * wastedCopies,
      files: groupFiles.sort((a, b) =>
        a.path.localeCompare(b.path, undefined, { sensitivity: "base" })
      ),
    });
  }

  // Sort by wasted space descending (biggest savings first)
  groups.sort((a, b) => b.totalWastedBytes - a.totalWastedBytes);

  return groups;
}

/**
 * Groups duplicate files by folder pairs.
 *
 * Two-pass approach to avoid O(n^2) memory:
 * Pass 1: Count shared hashes + total size per folder pair (lightweight)
 * Pass 2: Only for the top pairs, collect the actual file references
 */
export function groupByFolderPairs(
  groups: DuplicateGroup[]
): FolderPairGroup[] {
  // Pass 1: Build lightweight stats per folder pair
  // Key: "folderA\0folderB" -> { count, totalSize, hashes[] }
  const pairStats = new Map<string, { count: number; totalSize: number; hashes: string[] }>();

  for (const group of groups) {
    // Get distinct folders in this duplicate group
    const folders = new Set<string>();
    for (const file of group.files) {
      folders.add(file.folder);
    }

    if (folders.size < 2) continue;

    // Cap combinatorial explosion: if a file is in 50+ folders,
    // skip pairwise — it's not useful to present 1000+ pairs for one hash
    const sortedFolders = [...folders].sort();
    if (sortedFolders.length > 20) continue;

    for (let i = 0; i < sortedFolders.length; i++) {
      for (let j = i + 1; j < sortedFolders.length; j++) {
        const key = `${sortedFolders[i]}\0${sortedFolders[j]}`;
        const existing = pairStats.get(key);
        if (existing) {
          existing.count++;
          existing.totalSize += group.size;
          existing.hashes.push(group.contentHash);
        } else {
          pairStats.set(key, {
            count: 1,
            totalSize: group.size,
            hashes: [group.contentHash],
          });
        }
      }
    }
  }

  // Sort pairs by total size and take top 500 to keep memory bounded
  const topPairs = [...pairStats.entries()]
    .sort((a, b) => b[1].totalSize - a[1].totalSize)
    .slice(0, 500);

  // Pass 2: For top pairs, build a hash->files lookup and collect actual file refs
  // Build a global hash -> files-by-folder index (only for hashes we need)
  const neededHashes = new Set<string>();
  for (const [, stats] of topPairs) {
    for (const h of stats.hashes) {
      neededHashes.add(h);
    }
  }

  const hashToFolderFiles = new Map<string, Map<string, DropboxFileEntry[]>>();
  for (const group of groups) {
    if (!neededHashes.has(group.contentHash)) continue;
    const folderMap = new Map<string, DropboxFileEntry[]>();
    for (const file of group.files) {
      const existing = folderMap.get(file.folder);
      if (existing) {
        existing.push(file);
      } else {
        folderMap.set(file.folder, [file]);
      }
    }
    hashToFolderFiles.set(group.contentHash, folderMap);
  }

  // Build FolderPairGroup results
  const result: FolderPairGroup[] = [];

  for (const [key, stats] of topPairs) {
    const [folderA, folderB] = key.split("\0");
    const filesA: DropboxFileEntry[] = [];
    const filesB: DropboxFileEntry[] = [];
    let totalSize = 0;

    for (const hash of stats.hashes) {
      const folderMap = hashToFolderFiles.get(hash);
      if (!folderMap) continue;

      const aFiles = folderMap.get(folderA);
      const bFiles = folderMap.get(folderB);

      // Only include if BOTH folders have a copy
      if (!aFiles || !bFiles) continue;

      filesA.push(...aFiles);
      filesB.push(...bFiles);
      totalSize += aFiles.reduce((s, f) => s + f.size, 0)
                 + bFiles.reduce((s, f) => s + f.size, 0);
    }

    if (filesA.length === 0) continue;

    result.push({
      folders: [folderA, folderB],
      matchedFiles: [filesA, filesB],
      totalSize,
      fileCount: filesA.length,
    });
  }

  // Already roughly sorted from pass 1, but re-sort with accurate totals
  result.sort((a, b) => b.totalSize - a.totalSize);

  return result;
}

export function printDuplicateSummary(groups: DuplicateGroup[]): void {
  const totalWasted = groups.reduce((sum, g) => sum + g.totalWastedBytes, 0);
  const totalDuplicateFiles = groups.reduce(
    (sum, g) => sum + g.files.length - 1,
    0
  );

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Duplicate Analysis Results`);
  console.log(`${"=".repeat(60)}`);
  console.log(`  Duplicate groups found:  ${groups.length}`);
  console.log(`  Total duplicate files:   ${totalDuplicateFiles}`);
  console.log(`  Reclaimable space:       ${formatBytes(totalWasted)}`);
  console.log(`${"=".repeat(60)}\n`);
}

export function printFolderPairSummary(pairs: FolderPairGroup[]): void {
  console.log(`  Folder pairs with duplicates: ${pairs.length}\n`);
}
