/**
 * platform/web/src/ui/App.tsx
 *
 * SolidJS shell mounted once the boot sequence reports all workers ready.
 * Phase 0 scope: a minimal landing surface that proves the reactive runtime
 * is alive and that the log/status streams keep flowing into the UI.
 * Phase 1+ will flesh this out into the game library + settings screens.
 */
import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import type { LoadErrorView, LoadResult } from "../load-error";
import { RESULT_OK, describeLoadError } from "../load-error";
import type { LogEntry } from "../log";
import { getLogHistory, getStatus, subscribeLogs, subscribeStatus } from "../log";
import type { DownloadProgress } from "../bg-downloader";
import { downloadGameInBackground } from "../bg-downloader";
import type { DriveSaveFile } from "../gdrive-sync";
import {
  downloadSaveFromGoogleDrive,
  listSavesInGoogleDrive,
  requestGoogleDriveToken,
  uploadSaveToGoogleDrive,
} from "../gdrive-sync";

interface AppProps {
  readonly adapterLabel: string;
  readonly cpuBackend:   string;
  readonly guestRamMiB:  number;
  readonly loadProgram:  (file: File) => Promise<LoadResult>;
}

function App(props: AppProps) {
  const [logs, setLogs] = createSignal<readonly LogEntry[]>(getLogHistory().slice());
  const [status, setStatusSig] = createSignal(getStatus());
  const [loadError, setLoadError] = createSignal<LoadErrorView | null>(null);
  const [loaded, setLoaded] = createSignal<string | null>(null);

  // Background game downloader state
  const [gameUrl, setGameUrl] = createSignal("");
  const [dlProgress, setDlProgress] = createSignal<DownloadProgress | null>(null);
  let dlAbort: AbortController | null = null;

  // Google Drive auto-save state
  const [driveClientId, setDriveClientId] = createSignal(
    localStorage.getItem("voland_gdrive_client_id") ?? "",
  );
  const [driveToken, setDriveToken] = createSignal<string | null>(null);
  const [driveStatus, setDriveStatus] = createSignal<string>("");
  const [driveSaves, setDriveSaves] = createSignal<DriveSaveFile[]>([]);
  const [autoSync, setAutoSync] = createSignal(false);
  let autoSyncTimer: number | null = null;

  async function onBackgroundDownload(event: Event): Promise<void> {
    event.preventDefault();
    const url = gameUrl().trim();
    if (!url) return;
    dlAbort?.abort();
    dlAbort = new AbortController();
    setLoadError(null);
    try {
      const file = await downloadGameInBackground(url, setDlProgress, dlAbort.signal);
      const result = await props.loadProgram(file);
      if (result.code === RESULT_OK) setLoaded(file.name);
      else setLoadError(describeLoadError(result.code, result.message));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDlProgress((prev) =>
        prev
          ? { ...prev, status: dlAbort?.signal.aborted ? "aborted" : "error", error: msg }
          : null,
      );
    }
  }

  async function onConnectDrive(): Promise<void> {
    const cid = driveClientId().trim();
    if (!cid) {
      setDriveStatus("Enter a Google OAuth Client ID first.");
      return;
    }
    localStorage.setItem("voland_gdrive_client_id", cid);
    setDriveStatus("Signing in to Google Drive...");
    try {
      const token = await requestGoogleDriveToken(cid);
      setDriveToken(token);
      setDriveStatus("Connected to Google Drive.");
      const files = await listSavesInGoogleDrive(token);
      setDriveSaves(files);
    } catch (err) {
      setDriveStatus(`Drive auth failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function onUploadSaveFile(event: Event): Promise<void> {
    const token = driveToken();
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!token || !file) return;
    setDriveStatus(`Uploading ${file.name}...`);
    try {
      await uploadSaveToGoogleDrive(token, file.name, file);
      setDriveStatus(`Synced ${file.name} to Google Drive.`);
      setDriveSaves(await listSavesInGoogleDrive(token));
    } catch (err) {
      setDriveStatus(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    input.value = "";
  }

  async function onRestoreSave(save: DriveSaveFile): Promise<void> {
    const token = driveToken();
    if (!token) return;
    setDriveStatus(`Downloading ${save.name}...`);
    try {
      const blob = await downloadSaveFromGoogleDrive(token, save.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = save.name;
      a.click();
      URL.revokeObjectURL(url);
      setDriveStatus(`Restored ${save.name}.`);
    } catch (err) {
      setDriveStatus(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function toggleAutoSync(): void {
    const next = !autoSync();
    setAutoSync(next);
    if (autoSyncTimer !== null) {
      window.clearInterval(autoSyncTimer);
      autoSyncTimer = null;
    }
    if (next) {
      autoSyncTimer = window.setInterval(() => {
        const token = driveToken();
        if (!token) return;
        const payload = new Blob(
          [JSON.stringify({ timestamp: new Date().toISOString(), loaded: loaded() })],
          { type: "application/json" },
        );
        void uploadSaveToGoogleDrive(token, "voland-session-heartbeat.json", payload)
          .then(() => setDriveStatus(`Auto-synced at ${new Date().toLocaleTimeString()}`))
          .catch(() => {});
      }, 60_000);
    }
  }

  async function onFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setLoadError(null);
    setLoaded(null);
    const result = await props.loadProgram(file);
    if (result.code === RESULT_OK) setLoaded(file.name);
    else setLoadError(describeLoadError(result.code, result.message));
    input.value = ""; // allow re-selecting the same file after fixing it
  }

  onMount(() => {
    const offLogs = subscribeLogs((entry) => {
      setLogs((prev) => {
        const next = prev.length >= 500 ? prev.slice(1) : prev.slice();
        next.push(entry);
        return next;
      });
    });
    const offStatus = subscribeStatus((text) => setStatusSig(text));
    onCleanup(() => { offLogs(); offStatus(); });
  });

  return (
    <div class="voland-shell">
      <header class="voland-header">
        <div class="voland-brand">
          <span class="voland-title">Voland</span>
          <span class="voland-subtitle">Phase 0 · skeleton</span>
        </div>
        <div class="voland-status">{status()}</div>
      </header>

      <section class="voland-main">
        <div class="voland-hero">
          <h2>Runtime online.</h2>
          <p>Both workers initialised. The core is idle, waiting for a title.</p>
          <dl class="voland-facts">
            <div><dt>CPU backend</dt><dd>{props.cpuBackend}</dd></div>
            <div><dt>GPU adapter</dt><dd>{props.adapterLabel}</dd></div>
            <div><dt>Guest RAM</dt><dd>{props.guestRamMiB} MiB</dd></div>
          </dl>
          <label class="voland-load">
            Select a decrypted NCA
            <input type="file" data-testid="load-input" onChange={(e) => void onFile(e)} />
          </label>
          <Show when={loaded()}>{(name) => <p class="voland-loaded">Loaded {name()}.</p>}</Show>
          <Show when={loadError()}>
            {(err) => (
              <div class="voland-error" role="alert" data-testid="load-error">
                <strong>{err().title}</strong>
                <p>{err().body}</p>
                <Show when={err().guideUrl}>
                  {(url) => <a href={url()} target="_blank" rel="noopener noreferrer">Read the dumping guide</a>}
                </Show>
              </div>
            )}
          </Show>

          <div class="voland-panel">
            <h3>Background Game Downloader</h3>
            <form class="voland-row" onSubmit={(e) => void onBackgroundDownload(e)}>
              <input
                type="url"
                placeholder="https://.../game.nca"
                value={gameUrl()}
                onInput={(e) => setGameUrl(e.currentTarget.value)}
              />
              <button type="submit">Download &amp; Load</button>
              <Show when={dlProgress()?.status === "downloading"}>
                <button type="button" onClick={() => dlAbort?.abort()}>Cancel</button>
              </Show>
            </form>
            <Show when={dlProgress()}>
              {(p) => (
                <p class="voland-muted">
                  {p().filename}: {p().status}
                  {p().percent !== null ? ` (${p().percent}%)` : ` (${Math.round(p().receivedBytes / 1024)} KiB)`}
                  {p().error ? ` — ${p().error}` : ""}
                </p>
              )}
            </Show>
          </div>

          <div class="voland-panel">
            <h3>Google Drive Save Sync (GeForce NOW)</h3>
            <div class="voland-row">
              <input
                type="text"
                placeholder="Google OAuth Client ID"
                value={driveClientId()}
                onInput={(e) => setDriveClientId(e.currentTarget.value)}
              />
              <button type="button" onClick={() => void onConnectDrive()}>
                {driveToken() ? "Reconnect" : "Connect Drive"}
              </button>
            </div>
            <Show when={driveToken()}>
              <div class="voland-row">
                <label class="voland-load">
                  Send Save File to Drive
                  <input type="file" onChange={(e) => void onUploadSaveFile(e)} />
                </label>
                <button type="button" onClick={toggleAutoSync}>
                  {autoSync() ? "Auto-Sync: ON (60s)" : "Auto-Sync: OFF"}
                </button>
              </div>
              <Show when={driveSaves().length > 0}>
                <ul class="voland-saves">
                  <For each={driveSaves()}>
                    {(save) => (
                      <li>
                        <span>{save.name}</span>
                        <button type="button" onClick={() => void onRestoreSave(save)}>Restore</button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
            <Show when={driveStatus()}>
              <p class="voland-muted">{driveStatus()}</p>
            </Show>
          </div>
        </div>

        <aside class="voland-log">
          <header>event log</header>
          <div class="voland-log-scroll">
            <For each={logs()}>
              {(entry) => (
                <p class={`log-line log-${entry.level}`}>
                  {`[${entry.level.toUpperCase().padEnd(5, " ")}] ${entry.message}`}
                </p>
              )}
            </For>
          </div>
        </aside>
      </section>
    </div>
  );
}

export default App;
