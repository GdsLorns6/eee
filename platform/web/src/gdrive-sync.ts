/**
 * Client-side Google Drive save-file sync using Google Identity Services (GIS)
 * and the Google Drive REST API v3. Works on static hosts (GitHub Pages) and
 * ephemeral browser sessions (e.g. Microsoft Edge on GeForce NOW).
 */

const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SAVES_FOLDER_NAME = "VolandSaves";

interface TokenResponse {
  access_token?: string;
  error?: string;
  expires_in?: number;
}

interface TokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: TokenResponse) => void;
          }) => TokenClient;
        };
      };
    };
  }
}

export interface DriveSaveFile {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
}

let gisLoadPromise: Promise<void> | null = null;

function loadGisScript(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoadPromise) return gisLoadPromise;

  gisLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load Google Identity Services script"));
    document.head.appendChild(script);
  });
  return gisLoadPromise;
}

export async function requestGoogleDriveToken(clientId: string): Promise<string> {
  await loadGisScript();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error("Google OAuth2 client unavailable");
  }

  return new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error || "No access token returned"));
          return;
        }
        resolve(resp.access_token);
      },
    });
    client.requestAccessToken({ prompt: "" });
  });
}

async function getOrCreateSavesFolder(accessToken: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${SAVES_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!searchRes.ok) throw new Error(`Drive search failed: HTTP ${searchRes.status}`);
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    return searchData.files[0].id;
  }

  const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: SAVES_FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (!createRes.ok) throw new Error(`Drive folder creation failed: HTTP ${createRes.status}`);
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

export async function uploadSaveToGoogleDrive(
  accessToken: string,
  filename: string,
  data: Blob,
): Promise<DriveSaveFile> {
  const folderId = await getOrCreateSavesFolder(accessToken);

  // Check if file already exists in VolandSaves to update it in-place
  const escapedName = filename.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name='${escapedName}' and '${folderId}' in parents and trashed=false`,
  );
  const existingRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const existingData = existingRes.ok
    ? ((await existingRes.json()) as { files?: Array<{ id: string }> })
    : { files: [] };
  const existingId = existingData.files?.[0]?.id;

  const metadata = existingId
    ? { name: filename }
    : { name: filename, parents: [folderId] };

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("file", data);

  const uploadUrl = existingId
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart&fields=id,name,modifiedTime,size`
    : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size";

  const uploadRes = await fetch(uploadUrl, {
    method: existingId ? "PATCH" : "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  });

  if (!uploadRes.ok) {
    throw new Error(`Drive upload failed: HTTP ${uploadRes.status}`);
  }
  return (await uploadRes.json()) as DriveSaveFile;
}

export async function listSavesInGoogleDrive(accessToken: string): Promise<DriveSaveFile[]> {
  const folderId = await getOrCreateSavesFolder(accessToken);
  const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime desc&fields=files(id,name,modifiedTime,size)`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok) throw new Error(`Drive list failed: HTTP ${res.status}`);
  const data = (await res.json()) as { files?: DriveSaveFile[] };
  return data.files ?? [];
}

export async function downloadSaveFromGoogleDrive(
  accessToken: string,
  fileId: string,
): Promise<Blob> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Drive download failed: HTTP ${res.status}`);
  return res.blob();
}
