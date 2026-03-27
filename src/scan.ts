import { Dropbox } from "dropbox";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { DropboxFileEntry, ScanProgress } from "./types.js";

const BATCH_SIZE = 2000;

function extractFolder(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : filePath.substring(0, lastSlash);
}

export async function scanDropbox(
  dbx: Dropbox,
  rootFolder: string,
  onProgress?: (progress: ScanProgress) => void
): Promise<DropboxFileEntry[]> {
  const files: DropboxFileEntry[] = [];
  const progress: ScanProgress = { filesFound: 0, foldersFound: 0, apiCalls: 0 };

  // Initial request
  const folderArg = rootFolder === "/" ? "" : rootFolder;
  let response = await dbx.filesListFolder({
    path: folderArg,
    recursive: true,
    limit: BATCH_SIZE,
    include_deleted: false,
    include_mounted_folders: true,
  });
  progress.apiCalls++;

  const processEntries = (entries: any[]) => {
    for (const entry of entries) {
      if (entry[".tag"] === "file" && entry.content_hash) {
        files.push({
          name: entry.name,
          path: entry.path_display ?? entry.path_lower,
          pathLower: entry.path_lower,
          folder: extractFolder(entry.path_display ?? entry.path_lower),
          size: entry.size,
          contentHash: entry.content_hash,
          serverModified: entry.server_modified,
        });
        progress.filesFound++;
      } else if (entry[".tag"] === "folder") {
        progress.foldersFound++;
      }
    }
    onProgress?.(progress);
  };

  processEntries(response.result.entries);

  // Paginate through all results
  while (response.result.has_more) {
    response = await dbx.filesListFolderContinue({
      cursor: response.result.cursor,
    });
    progress.apiCalls++;
    processEntries(response.result.entries);
  }

  return files;
}

export function saveScanCache(
  files: DropboxFileEntry[],
  cachePath: string
): void {
  const stream = fs.createWriteStream(cachePath);
  for (const file of files) {
    stream.write(JSON.stringify(file) + "\n");
  }
  stream.end();
  console.log(`Scan cache saved to ${cachePath} (${files.length} files)`);
}

export async function loadScanCache(
  cachePath: string
): Promise<DropboxFileEntry[]> {
  if (!fs.existsSync(cachePath)) {
    return [];
  }

  const files: DropboxFileEntry[] = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(cachePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (line.trim()) {
      files.push(JSON.parse(line));
    }
  }

  console.log(`Loaded ${files.length} files from cache: ${cachePath}`);
  return files;
}
