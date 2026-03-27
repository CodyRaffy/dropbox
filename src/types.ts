export interface DropboxFileEntry {
  name: string;
  path: string;
  pathLower: string;
  folder: string;
  size: number;
  contentHash: string;
  serverModified: string;
}

export interface DuplicateGroup {
  contentHash: string;
  size: number;
  totalWastedBytes: number;
  files: DropboxFileEntry[];
}

export interface ScanProgress {
  filesFound: number;
  foldersFound: number;
  apiCalls: number;
}

export interface DeletionRecord {
  timestamp: string;
  path: string;
  contentHash: string;
  size: number;
  keptPath: string;
}

export interface FolderPairGroup {
  folders: string[];
  matchedFiles: DropboxFileEntry[][]; // matchedFiles[i] = files from folders[i], aligned by hash
  totalSize: number;
  fileCount: number;
}

export interface CliOptions {
  dryRun: boolean;
  folder: string;
  useCache: boolean;
  cachePath: string;
  minSize: number;
}
