/**
 * Background game downloader using fetch + ReadableStream with optional OPFS caching.
 * Allows downloading decrypted NCA/game files in the background without blocking the UI.
 */

export interface DownloadProgress {
  url: string;
  filename: string;
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  status: "downloading" | "done" | "error" | "aborted";
  error?: string;
}

function inferFilename(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split("/").filter(Boolean).pop();
    if (base) return decodeURIComponent(base);
  } catch {
    // ignore invalid URL
  }
  return "game.nca";
}

async function saveToOpfs(filename: string, blob: Blob): Promise<void> {
  if (!("storage" in navigator) || !navigator.storage.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    const gamesDir = await root.getDirectoryHandle("voland-games", { create: true });
    const fileHandle = await gamesDir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
  } catch {
    // OPFS may be unavailable in some contexts; ignore and keep in-memory File.
  }
}

export async function downloadGameInBackground(
  url: string,
  onProgress: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<File> {
  const filename = inferFilename(url);
  onProgress({
    url,
    filename,
    receivedBytes: 0,
    totalBytes: null,
    percent: null,
    status: "downloading",
  });

  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const contentLength = response.headers.get("content-length");
  const totalBytes = contentLength ? Number(contentLength) : null;

  if (!response.body) {
    const blob = await response.blob();
    await saveToOpfs(filename, blob);
    onProgress({
      url,
      filename,
      receivedBytes: blob.size,
      totalBytes: blob.size,
      percent: 100,
      status: "done",
    });
    return new File([blob], filename, { type: blob.type || "application/octet-stream" });
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let receivedBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(new Uint8Array(value));
      receivedBytes += value.byteLength;
      const percent = totalBytes ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null;
      onProgress({
        url,
        filename,
        receivedBytes,
        totalBytes,
        percent,
        status: "downloading",
      });
    }
  }

  const blob = new Blob(chunks, { type: "application/octet-stream" });
  await saveToOpfs(filename, blob);
  onProgress({
    url,
    filename,
    receivedBytes,
    totalBytes: totalBytes ?? receivedBytes,
    percent: 100,
    status: "done",
  });

  return new File([blob], filename, { type: "application/octet-stream" });
}
