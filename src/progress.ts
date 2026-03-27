import cliProgress from "cli-progress";

export function createScanProgressBar(): cliProgress.SingleBar {
  return new cliProgress.SingleBar(
    {
      format: "Scanning | {bar} | {value} files found | {apiCalls} API calls",
      hideCursor: true,
      barsize: 30,
      forceRedraw: true,
    },
    cliProgress.Presets.shades_classic
  );
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}
