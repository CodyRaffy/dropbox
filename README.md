# dropbox-dedup

A CLI tool to find and remove duplicate files in your Dropbox account — without downloading any files. It uses Dropbox's server-side content hashes to identify duplicates, then lets you interactively decide what to delete.

## Features

- **No downloads required** — compares files using Dropbox's `content_hash`, so nothing is downloaded to your machine
- **Two review modes:**
  - **By folder pairs** — surfaces folders that share duplicate files and lets you delete one folder's copies in bulk
  - **By individual file** — review each duplicate group one at a time with options to keep newest, keep oldest, or manually pick
- **Scan caching** — saves scan results to an NDJSON file so you can re-analyze without hitting the API again
- **Dry run mode** — preview everything that would be deleted without actually deleting
- **Minimum size filter** — focus on large duplicates (e.g. `--min-size 10mb`)
- **Batch deletion** — uses Dropbox's batch delete API for fast bulk removal (up to 1,000 files per batch)
- **Rate limit handling** — automatic retry with exponential backoff on 429/5xx responses
- **Deletion logging** — every deletion is logged to `deletions.log` as NDJSON with the kept path, hash, and timestamp
- **Cache checkpointing** — the scan cache is updated after each deletion round and on exit (including Ctrl+C), so progress is never lost
- **Empty folder cleanup** — after deletions, checks affected folders and removes any that are now empty
- **Safe by default** — deleted files go to the Dropbox trash and are recoverable for 30 days

## Prerequisites

- **Node.js** 18 or later
- A **Dropbox App** with the following API permissions:
  - `account_info.read`
  - `files.metadata.read`
  - `files.content.write`

## Setup

### 1. Create a Dropbox App

1. Go to [https://www.dropbox.com/developers/apps](https://www.dropbox.com/developers/apps)
2. Click **Create app**
3. Choose **Scoped access** and **Full Dropbox** (or **App folder** if you only want to scan a specific folder)
4. Name your app and click **Create app**
5. Under the **Permissions** tab, enable:
   - `account_info.read`
   - `files.metadata.read`
   - `files.content.write`
6. Click **Submit** to save permissions
7. Under the **Settings** tab, add `http://localhost:8765/callback` to the **OAuth 2 Redirect URIs**
8. Note your **App key** and **App secret**

### 2. Configure the project

```bash
git clone https://github.com/CodyRaffy/dropbox.git
cd dropbox
npm install
cp .env.example .env
```

Edit `.env` and fill in your credentials:

```
DROPBOX_APP_KEY=your_app_key_here
DROPBOX_APP_SECRET=your_app_secret_here
DROPBOX_REFRESH_TOKEN=
```

Leave `DROPBOX_REFRESH_TOKEN` blank — it will be obtained automatically on first run.

### 3. Authenticate

On the first run, the tool will:

1. Start a local HTTP server on port `8765`
2. Open your browser to the Dropbox OAuth consent page
3. After you approve, Dropbox redirects back to `localhost:8765/callback`
4. The refresh token is saved to `.env` automatically

Subsequent runs reuse the saved refresh token. If it expires, re-authentication happens automatically.

## Usage

```bash
npm start                                # Full scan + interactive dedup
npm start -- --dry-run                   # Preview without deleting
npm start -- --cache                     # Re-analyze using cached scan
npm start -- --folder /Photos            # Only scan /Photos
npm start -- --min-size 10mb             # Only duplicates >= 10 MB
npm start -- --folder /Photos --min-size 5mb --dry-run   # Combine options
npm start -- --help                      # Show help
```

### CLI Options

| Option | Description | Default |
|---|---|---|
| `--dry-run` | Show what would be deleted without actually deleting | Off |
| `--folder PATH` | Only scan a specific Dropbox folder | `/` (entire Dropbox) |
| `--cache` | Use cached scan results if available (skips API scan) | Off |
| `--cache-path PATH` | Path to the cache file | `scan-cache.ndjson` |
| `--min-size SIZE` | Only show duplicates at or above this size (e.g. `500kb`, `1mb`, `2.5gb`) | `0` (no filter) |
| `--help` | Show help message | — |

### Size units

The `--min-size` option accepts: `b`, `kb`, `mb`, `gb`, `tb` (case-insensitive, binary units — 1 KB = 1024 bytes).

## How It Works

### Scanning

The tool calls `filesListFolder` with `recursive: true` to enumerate all files, paginating in batches of 2,000. Each file's `content_hash` (a Dropbox-computed hash of the file content) is recorded along with its path, size, and modification date. No file data is downloaded.

### Duplicate Detection

Files are grouped by `content_hash`. Any hash with 2+ files is a duplicate group. Groups are sorted by total reclaimable space (largest savings first).

### Folder Pair Analysis

When you choose "By folder pairs" mode, the tool identifies pairs of folders that share duplicate files. This is useful when you have mirrored or partially overlapping folder structures (e.g. a backup copy of a folder). The analysis uses a two-pass approach to avoid excessive memory use:

1. **Pass 1** — counts shared hashes and total size per folder pair (lightweight)
2. **Pass 2** — for the top 500 pairs by size, collects the actual file references

### Deletion

Deletions use the `filesDeleteBatch` API, processing up to 1,000 files per batch. For large batches, the API returns an async job ID which is polled until completion. Each deletion is logged to `deletions.log` as an NDJSON record:

```json
{"timestamp":"2025-01-15T10:30:00.000Z","path":"/Photos/Copy/IMG_001.jpg","contentHash":"abc123...","size":4521984,"keptPath":"/Photos/Original/IMG_001.jpg"}
```

After deletions, the scan cache is updated to remove deleted files, so subsequent `--cache` runs reflect the current state.

## Project Structure

```
├── src/
│   ├── index.ts        # Entry point, CLI argument parsing, main loop
│   ├── auth.ts         # OAuth2 flow, token management, Dropbox client setup
│   ├── scan.ts         # Recursive folder scanning, NDJSON cache read/write
│   ├── duplicates.ts   # Duplicate detection, folder pair grouping, summaries
│   ├── prompt.ts       # Interactive prompts (folder pair + individual file modes)
│   ├── delete.ts       # Batch deletion, retry logic, empty folder cleanup
│   ├── progress.ts     # Progress bar and byte formatting utilities
│   └── types.ts        # TypeScript interfaces
├── .env.example        # Template for environment variables
├── package.json
└── tsconfig.json
```

## Building

To compile TypeScript to JavaScript:

```bash
npm run build
```

Output is written to `dist/`. During development, `npm start` uses `tsx` to run TypeScript directly without a build step.

## License

MIT
