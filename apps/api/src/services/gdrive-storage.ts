import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GDrivePublicUrls {
  webViewLink: string;
  webContentLink: string;
  directDownloadUrl: string;
}

export interface GDriveMirrorArtifact {
  arch: string;
  label: string;
  version: string;
  fileName: string;
  fileId: string;
  bytes: number;
  sha256: string;
  public: boolean;
  webViewLink: string;
  webContentLink: string;
  directDownloadUrl: string;
}

export interface GDriveMirrorsManifest {
  schemaVersion: number;
  updatedAt: string;
  provider: string;
  rootFolderId: string | null;
  rootFolderUrl: string | null;
  publicInstallersFolderId: string | null;
  publicInstallersFolderUrl: string | null;
  installers: Record<string, GDriveMirrorArtifact>;
}

export interface GDriveFolderStructure {
  root: string;
  installersPublicRoot: string;
  versionRoot: string;
  x64: string;
  win7: string;
  x86: string;
  setupLite: string;
  customPackages: string;
  backups: string;
  logs: string;
}

export interface GDriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  isFolder: boolean;
  size: number;
  modifiedTime: string | null;
  isPublic: boolean;
  webViewLink: string | null;
  webContentLink?: string;
  directDownloadUrl?: string;
}

export interface GDriveStorageStatus {
  connected: boolean;
  mode: 'oauth2_connected' | 'mcp_mirrors_only' | 'unconfigured';
  configuredInEnv: boolean;
  account: { displayName?: string; emailAddress?: string } | null;
  storageQuota: {
    totalGb: number | null;
    usedGb: number;
    freeGb: number | null;
    unlimited: boolean;
  } | null;
  folders: GDriveFolderStructure | null;
  links: {
    rootFolderUrl: string | null;
    publicInstallersFolderUrl: string | null;
  };
  files: GDriveFileItem[];
  mirrors: GDriveMirrorsManifest | null;
  error?: string;
}

export interface GDriveStorageService {
  getStatus(): Promise<GDriveStorageStatus>;
  ensureFolders(): Promise<{ ok: boolean; folders: GDriveFolderStructure; links: { rootFolderUrl: string; publicInstallersFolderUrl: string } }>;
  setFilePublic(fileId: string, isPublic: boolean): Promise<{ fileId: string; name: string; isPublic: boolean; webViewLink: string; webContentLink?: string; directDownloadUrl?: string }>;
  uploadDiagnosticBackup(summary: Record<string, unknown>): Promise<{ fileId: string; name: string; folderId: string; webViewLink: string }>;
}

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_ABOUT_API = 'https://www.googleapis.com/drive/v3/about';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function buildDrivePublicUrls(fileId: string): GDrivePublicUrls {
  return {
    webViewLink: `https://drive.google.com/file/d/${fileId}/view?usp=sharing`,
    webContentLink: `https://drive.google.com/uc?export=download&id=${fileId}`,
    directDownloadUrl: `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
  };
}

function loadMirrorsManifest(): GDriveMirrorsManifest | null {
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'gdrive-mirrors.json'),
    path.resolve(process.cwd(), 'apps/panel/public/installers/gdrive-mirrors.json'),
    path.resolve(process.cwd(), 'apps/panel/src/features/setup/gdrive-mirrors.json'),
    path.resolve(process.cwd(), 'public/installers/gdrive-mirrors.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as GDriveMirrorsManifest;
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      }
    } catch {
      // Ignore malformed optional mirrors file
    }
  }
  return null;
}

export function createGDriveStorageService(options?: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof globalThis.fetch;
  mirrorsLoader?: () => GDriveMirrorsManifest | null;
}): GDriveStorageService {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const getMirrors = options?.mirrorsLoader ?? loadMirrorsManifest;

  let cachedAccessToken: string | null = null;
  let cachedExpiresAt = 0;

  function readOAuthCredentials() {
    const clientId = env.GDRIVE_CLIENT_ID?.trim();
    const clientSecret = env.GDRIVE_CLIENT_SECRET?.trim();
    const refreshToken = env.GDRIVE_REFRESH_TOKEN?.trim();
    if (!clientId || !clientSecret || !refreshToken) {
      return null;
    }
    return { clientId, clientSecret, refreshToken };
  }

  async function getAccessToken(): Promise<string> {
    if (cachedAccessToken && Date.now() < cachedExpiresAt - 60_000) {
      return cachedAccessToken;
    }
    const creds = readOAuthCredentials();
    if (!creds) {
      throw new Error('GDRIVE_NOT_CONFIGURED');
    }
    const body = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(12_000),
    });
    const payload = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
    if (!res.ok || !payload.access_token) {
      throw new Error(payload.error_description || payload.error || `OAuth refresh failed (${res.status})`);
    }
    cachedAccessToken = payload.access_token;
    cachedExpiresAt = Date.now() + Number(payload.expires_in || 3500) * 1000;
    return cachedAccessToken;
  }

  async function requestDriveJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const token = await getAccessToken();
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(15_000),
    });
    if (res.status === 204) {
      return null as T;
    }
    const text = await res.text();
    const json = text ? (JSON.parse(text) as T & { error?: { message?: string } }) : (null as T);
    if (!res.ok) {
      throw new Error((json as { error?: { message?: string } } | null)?.error?.message || `Drive HTTP ${res.status}`);
    }
    return json;
  }

  async function listFolderFiles(folderId?: string, query?: string): Promise<GDriveFileItem[]> {
    const clauses = ['trashed = false'];
    if (folderId) clauses.push(`'${folderId.replace(/'/g, "\\'")}' in parents`);
    if (query) clauses.push(query);
    const params = new URLSearchParams({
      q: clauses.join(' and '),
      pageSize: '60',
      orderBy: 'folder,name',
      fields: 'files(id,name,mimeType,size,modifiedTime,webViewLink,permissions(id,type,role))',
    });
    const data = await requestDriveJson<{
      files?: Array<{
        id: string;
        name: string;
        mimeType: string;
        size?: string;
        modifiedTime?: string;
        webViewLink?: string;
        permissions?: Array<{ id: string; type: string; role: string }>;
      }>;
    }>(`${DRIVE_FILES_API}?${params.toString()}`);
    return (data.files ?? []).map((f) => {
      const isPublic = Array.isArray(f.permissions)
        ? f.permissions.some((p) => p.type === 'anyone' && (p.role === 'reader' || p.role === 'writer'))
        : false;
      const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
      return {
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        isFolder,
        size: f.size ? Number(f.size) : 0,
        modifiedTime: f.modifiedTime ?? null,
        isPublic,
        webViewLink: f.webViewLink ?? null,
        ...(isPublic && !isFolder ? buildDrivePublicUrls(f.id) : {}),
      };
    });
  }

  async function findOrCreateFolder(name: string, parentId?: string, makePublic = false): Promise<string> {
    const escaped = name.replace(/'/g, "\\'");
    const parentClause = parentId ? `'${parentId.replace(/'/g, "\\'")}' in parents` : "'root' in parents";
    const found = await listFolderFiles(
      undefined,
      `mimeType = 'application/vnd.google-apps.folder' and name = '${escaped}' and ${parentClause}`,
    );
    if (found.length > 0) {
      const id = found[0]!.id;
      if (makePublic && !found[0]!.isPublic) {
        await setFilePublic(id, true);
      }
      return id;
    }
    const created = await requestDriveJson<{ id: string }>(`${DRIVE_FILES_API}?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    });
    if (makePublic) {
      await setFilePublic(created.id, true);
    }
    return created.id;
  }

  async function ensureFolders() {
    const rootName = env.GDRIVE_ROOT_FOLDER_NAME?.trim() || 'AppRemoto-XPoint';
    const root = env.GDRIVE_ROOT_FOLDER_ID?.trim() || (await findOrCreateFolder(rootName, undefined, false));
    const installersPublicRoot = await findOrCreateFolder('01-Instaladores-Publicos', root, true);
    const versionRoot = await findOrCreateFolder('v1.4.3', installersPublicRoot, true);
    const [x64, win7, x86, setupLite, customPackages, backups, logs] = await Promise.all([
      findOrCreateFolder('Windows-10-11-x64', versionRoot, true),
      findOrCreateFolder('Windows-7-SP1', versionRoot, true),
      findOrCreateFolder('Windows-32bits-x86', versionRoot, true),
      findOrCreateFolder('Configuradores-Leves', versionRoot, true),
      findOrCreateFolder('02-Pacotes-Personalizados', root, false),
      findOrCreateFolder('03-Backups-Diagnosticos', root, false),
      findOrCreateFolder('04-Logs-Sistema', root, false),
    ]);

    return {
      ok: true,
      folders: {
        root,
        installersPublicRoot,
        versionRoot,
        x64,
        win7,
        x86,
        setupLite,
        customPackages,
        backups,
        logs,
      },
      links: {
        rootFolderUrl: `https://drive.google.com/drive/folders/${root}`,
        publicInstallersFolderUrl: `https://drive.google.com/drive/folders/${versionRoot}`,
      },
    };
  }

  async function setFilePublic(fileId: string, isPublic: boolean) {
    const meta = await requestDriveJson<{
      id: string;
      name: string;
      mimeType: string;
      webViewLink?: string;
      permissions?: Array<{ id: string; type: string; role: string }>;
    }>(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink,permissions(id,type,role)`);

    const anyonePerms = (meta.permissions ?? []).filter((p) => p.type === 'anyone');
    if (isPublic) {
      if (!anyonePerms.some((p) => p.role === 'reader' || p.role === 'writer')) {
        await requestDriveJson(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}/permissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'reader', type: 'anyone' }),
        });
      }
    } else {
      for (const perm of anyonePerms) {
        await requestDriveJson(
          `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(perm.id)}`,
          { method: 'DELETE' },
        );
      }
    }
    const isFolder = meta.mimeType === 'application/vnd.google-apps.folder';
    return {
      fileId: meta.id,
      name: meta.name,
      isPublic,
      ...(isFolder
        ? { webViewLink: `https://drive.google.com/drive/folders/${meta.id}` }
        : buildDrivePublicUrls(meta.id)),
    };
  }

  async function uploadDiagnosticBackup(summary: Record<string, unknown>) {
    const ensured = await ensureFolders();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `appremoto-backup-${stamp}.json`;
    const bodyText = JSON.stringify(summary, null, 2);
    const boundary = `xpoint-drive-${Date.now().toString(36)}`;
    const metadataPart = JSON.stringify({
      name: filename,
      mimeType: 'application/json',
      parents: [ensured.folders.backups],
    });
    const multipartBody = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      metadataPart,
      `--${boundary}`,
      'Content-Type: application/json',
      '',
      bodyText,
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const created = await requestDriveJson<{ id: string; name: string; webViewLink?: string }>(
      `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id,name,webViewLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody,
      },
    );

    return {
      fileId: created.id,
      name: created.name || filename,
      folderId: ensured.folders.backups,
      webViewLink: created.webViewLink || `https://drive.google.com/file/d/${created.id}/view`,
    };
  }

  async function getStatus(): Promise<GDriveStorageStatus> {
    const mirrors = getMirrors();
    const hasEnv = Boolean(readOAuthCredentials());
    if (!hasEnv) {
      const hasMirrors = Boolean(mirrors && Object.keys(mirrors.installers ?? {}).length > 0);
      return {
        connected: false,
        mode: hasMirrors ? 'mcp_mirrors_only' : 'unconfigured',
        configuredInEnv: false,
        account: null,
        storageQuota: null,
        folders: null,
        links: {
          rootFolderUrl: mirrors?.rootFolderUrl ?? null,
          publicInstallersFolderUrl: mirrors?.publicInstallersFolderUrl ?? null,
        },
        files: [],
        mirrors,
      };
    }

    try {
      const about = await requestDriveJson<{
        user?: { displayName?: string; emailAddress?: string };
        storageQuota?: { limit?: string; usage?: string };
      }>(`${DRIVE_ABOUT_API}?fields=user(displayName,emailAddress),storageQuota(limit,usage)`);
      const totalBytes = Number(about.storageQuota?.limit || 0);
      const usedBytes = Number(about.storageQuota?.usage || 0);

      const ensured = await ensureFolders();
      const [rootFiles, publicFiles] = await Promise.all([
        listFolderFiles(ensured.folders.root),
        listFolderFiles(ensured.folders.versionRoot),
      ]);

      return {
        connected: true,
        mode: 'oauth2_connected',
        configuredInEnv: true,
        account: about.user ?? null,
        storageQuota: {
          totalGb: totalBytes ? Number((totalBytes / 1024 ** 3).toFixed(2)) : null,
          usedGb: Number((usedBytes / 1024 ** 3).toFixed(2)),
          freeGb: totalBytes ? Number(((totalBytes - usedBytes) / 1024 ** 3).toFixed(2)) : null,
          unlimited: !totalBytes,
        },
        folders: ensured.folders,
        links: ensured.links,
        files: [...publicFiles, ...rootFiles],
        mirrors,
      };
    } catch (err) {
      return {
        connected: false,
        mode: 'unconfigured',
        configuredInEnv: true,
        account: null,
        storageQuota: null,
        folders: null,
        links: {
          rootFolderUrl: mirrors?.rootFolderUrl ?? null,
          publicInstallersFolderUrl: mirrors?.publicInstallersFolderUrl ?? null,
        },
        files: [],
        mirrors,
        error: err instanceof Error ? err.message : 'Google Drive error',
      };
    }
  }

  return {
    getStatus,
    ensureFolders,
    setFilePublic,
    uploadDiagnosticBackup,
  };
}
