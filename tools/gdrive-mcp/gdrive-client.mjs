import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_LOCAL_DIR = path.join(REPO_ROOT, '.local', 'gdrive-mcp');
export const DRIVE_ROOT_NAME = 'AppRemoto-XPoint';
export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_ABOUT_API = 'https://www.googleapis.com/drive/v3/about';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function buildPublicDownloadUrls(fileId) {
  return {
    webViewLink: `https://drive.google.com/file/d/${fileId}/view?usp=sharing`,
    webContentLink: `https://drive.google.com/uc?export=download&id=${fileId}`,
    directDownloadUrl: `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
  };
}

function runDpapi(mode, filePath, inputBase64) {
  const helper = path.join(__dirname, 'dpapi.ps1');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-File', helper, '-Mode', mode, '-Path', filePath],
    {
      input: inputBase64,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  if (res.status !== 0) {
    throw new Error(`DPAPI ${mode} failed: ${res.stderr?.trim() || 'unavailable'}`);
  }
  return res.stdout?.trim() ?? '';
}

export function writeDpapiJson(filePath, data) {
  const b64 = Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
  runDpapi('protect', filePath, b64);
}

export function readDpapiJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const b64 = runDpapi('unprotect', filePath);
  if (!b64) return null;
  const buf = Buffer.from(b64, 'base64');
  try {
    return JSON.parse(buf.toString('utf8'));
  } finally {
    buf.fill(0);
  }
}

export function parseGoogleClientSecret(raw) {
  const cfg = raw?.installed || raw?.web || raw;
  if (!cfg?.client_id || !cfg?.client_secret) return null;
  return {
    clientId: String(cfg.client_id).trim(),
    clientSecret: String(cfg.client_secret).trim(),
    redirectUri:
      (Array.isArray(cfg.redirect_uris) && cfg.redirect_uris[0]) ||
      cfg.redirect_uri ||
      'http://localhost',
  };
}

export class GDriveClient {
  constructor(options = {}) {
    this.localDir = options.localDir ?? DEFAULT_LOCAL_DIR;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.clientSecretDpapiPath = path.join(this.localDir, 'client-secret.dpapi');
    this.tokensDpapiPath = path.join(this.localDir, 'oauth-tokens.dpapi');
    this.foldersStatePath = path.join(this.localDir, 'folders-state.json');
    this.env = options.env ?? process.env;
  }

  _readClientConfig() {
    if (this.env.GDRIVE_CLIENT_ID && this.env.GDRIVE_CLIENT_SECRET) {
      return {
        clientId: this.env.GDRIVE_CLIENT_ID.trim(),
        clientSecret: this.env.GDRIVE_CLIENT_SECRET.trim(),
        redirectUri: this.env.GDRIVE_REDIRECT_URI?.trim() || 'http://localhost',
      };
    }
    const stored = readDpapiJson(this.clientSecretDpapiPath);
    if (stored) return parseGoogleClientSecret(stored);

    const legacyPlain = path.join(this.localDir, 'client_secret.json');
    if (fs.existsSync(legacyPlain)) {
      const parsed = JSON.parse(fs.readFileSync(legacyPlain, 'utf8'));
      return parseGoogleClientSecret(parsed);
    }
    return null;
  }

  _readTokens() {
    if (this.env.GDRIVE_REFRESH_TOKEN) {
      return {
        refresh_token: this.env.GDRIVE_REFRESH_TOKEN.trim(),
        access_token: this._memAccessToken || undefined,
        expires_at: this._memExpiresAt || 0,
      };
    }
    return readDpapiJson(this.tokensDpapiPath);
  }

  _saveTokens(tokens) {
    fs.mkdirSync(this.localDir, { recursive: true });
    if (this.env.GDRIVE_REFRESH_TOKEN) {
      this._memAccessToken = tokens.access_token;
      this._memExpiresAt = tokens.expires_at;
      return;
    }
    writeDpapiJson(this.tokensDpapiPath, tokens);
  }

  importClientSecretFile(sourceJsonPath) {
    const absPath = path.resolve(sourceJsonPath);
    const raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    const parsed = parseGoogleClientSecret(raw);
    if (!parsed) {
      throw new Error('Arquivo JSON OAuth do Google inválido (client_id / client_secret ausentes).');
    }
    fs.mkdirSync(this.localDir, { recursive: true });
    writeDpapiJson(this.clientSecretDpapiPath, raw);
    return { ok: true, redirectUri: parsed.redirectUri, storage: 'DPAPI (.local/gdrive-mcp/)' };
  }

  getAuthUrl(redirectUriOverride) {
    const client = this._readClientConfig();
    if (!client) {
      return {
        ok: false,
        error: 'Client OAuth não encontrado em .local/gdrive-mcp/client-secret.dpapi.',
        instructions: [
          '1. Gere ou localize o OAuth Client ID (Desktop App) no Google Cloud Console.',
          '2. Importe com: node tools/gdrive-mcp/authorize.mjs --import-secret <caminho-json>.',
          '3. Execute: node tools/gdrive-mcp/authorize.mjs para autorizar no navegador.',
        ],
      };
    }
    const redirectUri = redirectUriOverride || client.redirectUri || 'http://127.0.0.1:8897/oauth2callback';
    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    });
    return {
      ok: true,
      authUrl: `${OAUTH_AUTH_URL}?${params.toString()}`,
      redirectUri,
      scopes: DRIVE_SCOPES,
    };
  }

  async exchangeCode(code, redirectUriOverride) {
    const client = this._readClientConfig();
    if (!client) throw new Error('OAuth client_secret não configurado em .local/gdrive-mcp.');
    const redirectUri = redirectUriOverride || client.redirectUri || 'http://localhost';
    const body = new URLSearchParams({
      code: code.trim(),
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await this.fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`Falha ao trocar código OAuth: ${data.error_description || data.error || res.status}`);
    }
    const existing = this._readTokens() || {};
    const saved = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || existing.refresh_token || '',
      scope: data.scope || DRIVE_SCOPES.join(' '),
      token_type: data.token_type || 'Bearer',
      expires_at: Date.now() + Number(data.expires_in || 3500) * 1000,
    };
    this._saveTokens(saved);
    return {
      authenticated: true,
      hasRefreshToken: Boolean(saved.refresh_token),
      scope: saved.scope,
      expiresAt: new Date(saved.expires_at).toISOString(),
    };
  }

  async _getAccessToken() {
    const tokens = this._readTokens();
    if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
      throw new Error(
        'Google Drive MCP não autenticado. Execute `gdrive_auth_get_url` + `gdrive_auth_exchange_code` ou `node tools/gdrive-mcp/authorize.mjs`.',
      );
    }
    if (tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at - 60_000) {
      return tokens.access_token;
    }
    if (!tokens.refresh_token) {
      throw new Error('Token expirado e sem refresh_token. Reautorize via `gdrive_auth_get_url`.');
    }
    const client = this._readClientConfig();
    if (!client) {
      throw new Error('OAuth client_secret ausente para renovar token do Google Drive.');
    }
    const body = new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    });
    const res = await this.fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(`Falha ao renovar token Google Drive: ${data.error_description || data.error || res.status}`);
    }
    const updated = {
      ...tokens,
      access_token: data.access_token,
      expires_at: Date.now() + Number(data.expires_in || 3500) * 1000,
    };
    this._saveTokens(updated);
    return updated.access_token;
  }

  async _requestJson(url, init = {}) {
    const token = await this._getAccessToken();
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(25_000),
    });
    if (res.status === 204) return null;
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const msg = json?.error?.message || `HTTP ${res.status}`;
      throw new Error(`Google Drive API error (${res.status}): ${msg}`);
    }
    return json;
  }

  async getAuthStatus() {
    const client = this._readClientConfig();
    const tokens = this._readTokens();
    const hasClientSecret = Boolean(client);
    const hasTokens = Boolean(tokens && (tokens.access_token || tokens.refresh_token));
    const folderState = fs.existsSync(this.foldersStatePath)
      ? JSON.parse(fs.readFileSync(this.foldersStatePath, 'utf8'))
      : null;

    if (!hasClientSecret || !hasTokens) {
      return {
        authenticated: false,
        hasClientSecret,
        hasTokens,
        localDir: '.local/gdrive-mcp',
        folderStructure: folderState,
        nextStep: hasClientSecret
          ? 'Execute gdrive_auth_get_url ou `node tools/gdrive-mcp/authorize.mjs` para conectar sua conta Google Drive.'
          : 'Importe o arquivo client_secret.json OAuth Desktop no GCP para `.local/gdrive-mcp/`.',
      };
    }

    try {
      const about = await this._requestJson(
        `${DRIVE_ABOUT_API}?fields=user(displayName,emailAddress),storageQuota(limit,usage,usageInDrive)`,
      );
      const totalBytes = Number(about?.storageQuota?.limit || 0);
      const usedBytes = Number(about?.storageQuota?.usage || 0);
      return {
        authenticated: true,
        hasClientSecret,
        hasTokens,
        account: about?.user || null,
        storageQuota: {
          totalGb: totalBytes ? Number((totalBytes / 1024 ** 3).toFixed(2)) : null,
          usedGb: Number((usedBytes / 1024 ** 3).toFixed(2)),
          freeGb: totalBytes ? Number(((totalBytes - usedBytes) / 1024 ** 3).toFixed(2)) : null,
          unlimited: !totalBytes,
        },
        folderStructure: folderState,
      };
    } catch (err) {
      return {
        authenticated: false,
        hasClientSecret,
        hasTokens,
        error: err instanceof Error ? err.message : String(err),
        folderStructure: folderState,
      };
    }
  }

  async listFiles({ folderId, query, pageSize = 50 } = {}) {
    const clauses = ['trashed = false'];
    if (folderId) clauses.push(`'${folderId.replace(/'/g, "\\'")}' in parents`);
    if (query) clauses.push(query);
    const params = new URLSearchParams({
      q: clauses.join(' and '),
      pageSize: String(Math.min(Math.max(1, Number(pageSize) || 50), 200)),
      orderBy: 'folder,name',
      fields:
        'files(id,name,mimeType,size,modifiedTime,parents,webViewLink,webContentLink,sha256Checksum,permissions(id,type,role))',
    });
    const data = await this._requestJson(`${DRIVE_FILES_API}?${params.toString()}`);
    return (data?.files || []).map((file) => {
      const isPublic = Array.isArray(file.permissions)
        ? file.permissions.some((p) => p.type === 'anyone' && (p.role === 'reader' || p.role === 'writer'))
        : false;
      const isFolder = file.mimeType === 'application/vnd.google-apps.folder';
      return {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        isFolder,
        size: file.size ? Number(file.size) : 0,
        modifiedTime: file.modifiedTime,
        sha256Checksum: file.sha256Checksum || null,
        isPublic,
        webViewLink: file.webViewLink || null,
        ...(isPublic && !isFolder ? buildPublicDownloadUrls(file.id) : {}),
      };
    });
  }

  async findOrCreateFolder({ name, parentId, makePublic = false }) {
    const escaped = name.replace(/'/g, "\\'");
    const parentClause = parentId ? `'${parentId.replace(/'/g, "\\'")}' in parents` : "'root' in parents";
    const existing = await this.listFiles({
      query: `mimeType = 'application/vnd.google-apps.folder' and name = '${escaped}' and ${parentClause}`,
      pageSize: 10,
    });
    if (existing.length > 0) {
      const folder = existing[0];
      if (makePublic && !folder.isPublic) {
        await this.setFilePublic({ fileId: folder.id, isPublic: true });
        folder.isPublic = true;
      }
      return { ...folder, created: false };
    }
    const created = await this._requestJson(`${DRIVE_FILES_API}?fields=id,name,mimeType,webViewLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    });
    if (makePublic) {
      await this.setFilePublic({ fileId: created.id, isPublic: true });
    }
    return {
      id: created.id,
      name: created.name,
      mimeType: created.mimeType,
      isFolder: true,
      isPublic: makePublic,
      webViewLink: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
      created: true,
    };
  }

  async ensureFolderStructure({ rootName = DRIVE_ROOT_NAME, version = '1.4.1', publicInstallers = true } = {}) {
    const root = await this.findOrCreateFolder({ name: rootName, makePublic: false });
    const installersRoot = await this.findOrCreateFolder({
      name: '01-Instaladores-Publicos',
      parentId: root.id,
      makePublic: publicInstallers,
    });
    const versionFolder = await this.findOrCreateFolder({
      name: `v${version}`,
      parentId: installersRoot.id,
      makePublic: publicInstallers,
    });
    const x64Folder = await this.findOrCreateFolder({
      name: 'Windows-10-11-x64',
      parentId: versionFolder.id,
      makePublic: publicInstallers,
    });
    const win7Folder = await this.findOrCreateFolder({
      name: 'Windows-7-SP1',
      parentId: versionFolder.id,
      makePublic: publicInstallers,
    });
    const x86Folder = await this.findOrCreateFolder({
      name: 'Windows-32bits-x86',
      parentId: versionFolder.id,
      makePublic: publicInstallers,
    });
    const setupLiteFolder = await this.findOrCreateFolder({
      name: 'Configuradores-Leves',
      parentId: versionFolder.id,
      makePublic: publicInstallers,
    });
    const customPackages = await this.findOrCreateFolder({
      name: '02-Pacotes-Personalizados',
      parentId: root.id,
      makePublic: false,
    });
    const backupsFolder = await this.findOrCreateFolder({
      name: '03-Backups-Diagnosticos',
      parentId: root.id,
      makePublic: false,
    });
    const logsFolder = await this.findOrCreateFolder({
      name: '04-Logs-Sistema',
      parentId: root.id,
      makePublic: false,
    });

    const structure = {
      updatedAt: new Date().toISOString(),
      rootName,
      version,
      folders: {
        root: root.id,
        installersPublicRoot: installersRoot.id,
        versionRoot: versionFolder.id,
        x64: x64Folder.id,
        win7: win7Folder.id,
        x86: x86Folder.id,
        setupLite: setupLiteFolder.id,
        customPackages: customPackages.id,
        backups: backupsFolder.id,
        logs: logsFolder.id,
      },
      links: {
        rootFolderUrl: `https://drive.google.com/drive/folders/${root.id}`,
        publicInstallersFolderUrl: `https://drive.google.com/drive/folders/${versionFolder.id}`,
      },
    };
    fs.mkdirSync(this.localDir, { recursive: true });
    fs.writeFileSync(this.foldersStatePath, JSON.stringify(structure, null, 2), 'utf8');
    return structure;
  }

  async setFilePublic({ fileId, isPublic = true }) {
    const fileMeta = await this._requestJson(
      `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink,webContentLink,permissions(id,type,role)`,
    );
    const permissions = Array.isArray(fileMeta.permissions) ? fileMeta.permissions : [];
    const anyonePerms = permissions.filter((p) => p.type === 'anyone');

    if (isPublic) {
      if (!anyonePerms.some((p) => p.role === 'reader' || p.role === 'writer')) {
        await this._requestJson(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}/permissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'reader', type: 'anyone' }),
        });
      }
    } else {
      for (const perm of anyonePerms) {
        await this._requestJson(
          `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(perm.id)}`,
          { method: 'DELETE' },
        );
      }
    }

    const isFolder = fileMeta.mimeType === 'application/vnd.google-apps.folder';
    return {
      fileId: fileMeta.id,
      name: fileMeta.name,
      isFolder,
      isPublic,
      ...(isFolder
        ? { webViewLink: `https://drive.google.com/drive/folders/${fileMeta.id}` }
        : buildPublicDownloadUrls(fileMeta.id)),
    };
  }

  async uploadFile({
    filePath,
    folderId,
    name,
    mimeType = 'application/octet-stream',
    makePublic = false,
    overwriteExisting = true,
  }) {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Arquivo local não encontrado: ${absPath}`);
    }
    const buffer = fs.readFileSync(absPath);
    const fileName = name || path.basename(absPath);
    const localSha256 = createHash('sha256').update(buffer).digest('hex');

    let existingId = null;
    if (overwriteExisting) {
      const matches = await this.listFiles({
        folderId,
        query: `name = '${fileName.replace(/'/g, "\\'")}' and mimeType != 'application/vnd.google-apps.folder'`,
        pageSize: 5,
      });
      if (matches.length > 0) existingId = matches[0].id;
    }

    const token = await this._getAccessToken();
    const initUrl = existingId
      ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingId)}?uploadType=resumable&fields=id,name,mimeType,size,webViewLink,webContentLink,sha256Checksum`
      : `${DRIVE_UPLOAD_API}?uploadType=resumable&fields=id,name,mimeType,size,webViewLink,webContentLink,sha256Checksum`;

    const initRes = await this.fetchImpl(initUrl, {
      method: existingId ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(buffer.byteLength),
      },
      body: JSON.stringify(
        existingId
          ? { name: fileName, mimeType }
          : { name: fileName, mimeType, ...(folderId ? { parents: [folderId] } : {}) },
      ),
      signal: AbortSignal.timeout(25_000),
    });

    if (!initRes.ok) {
      const errText = await initRes.text();
      throw new Error(`Falha ao iniciar Resumable Upload (${initRes.status}): ${errText}`);
    }
    const uploadUri = initRes.headers.get('location');
    if (!uploadUri) {
      throw new Error('Google Drive não retornou URL de sessão resumable.');
    }

    // Envia em blocos de 8 MB para suportar instaladores grandes (32+ MB) sem timeout
    const CHUNK_SIZE = 8 * 1024 * 1024;
    let uploadedFile = null;
    if (buffer.byteLength === 0) {
      const putRes = await this.fetchImpl(uploadUri, {
        method: 'PUT',
        headers: { 'Content-Type': mimeType, 'Content-Length': '0' },
        body: buffer,
        signal: AbortSignal.timeout(60_000),
      });
      if (!putRes.ok) throw new Error(`Upload falhou (${putRes.status})`);
      uploadedFile = await putRes.json();
    } else {
      for (let offset = 0; offset < buffer.byteLength; offset += CHUNK_SIZE) {
        const end = Math.min(offset + CHUNK_SIZE, buffer.byteLength);
        const chunk = buffer.subarray(offset, end);
        const putRes = await this.fetchImpl(uploadUri, {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(chunk.byteLength),
            'Content-Range': `bytes ${offset}-${end - 1}/${buffer.byteLength}`,
          },
          body: chunk,
          signal: AbortSignal.timeout(120_000),
        });
        if (putRes.status === 308) {
          continue;
        }
        if (!putRes.ok) {
          const errText = await putRes.text();
          throw new Error(`Erro no chunk ${offset}-${end - 1}: HTTP ${putRes.status} ${errText}`);
        }
        uploadedFile = await putRes.json();
      }
    }

    if (!uploadedFile?.id) {
      throw new Error('Upload concluído sem metadados do arquivo no Google Drive.');
    }

    let publicInfo = null;
    if (makePublic) {
      publicInfo = await this.setFilePublic({ fileId: uploadedFile.id, isPublic: true });
    }

    return {
      id: uploadedFile.id,
      name: uploadedFile.name,
      bytes: buffer.byteLength,
      sha256: uploadedFile.sha256Checksum || localSha256,
      overwroteExisting: Boolean(existingId),
      isPublic: Boolean(makePublic),
      webViewLink: publicInfo?.webViewLink || uploadedFile.webViewLink || `https://drive.google.com/file/d/${uploadedFile.id}/view`,
      ...(makePublic ? buildPublicDownloadUrls(uploadedFile.id) : {}),
    };
  }

  async downloadFile({ fileId, outputPath }) {
    const token = await this._getAccessToken();
    const res = await this.fetchImpl(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`Falha ao baixar arquivo ${fileId} do Google Drive (HTTP ${res.status})`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const absOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, bytes);
    return {
      fileId,
      outputPath: absOut,
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  async deleteFile({ fileId, permanent = false, confirmed = false }) {
    if (confirmed !== true) {
      throw new Error('Exclusão no Google Drive requer confirmed=true.');
    }
    if (permanent) {
      await this._requestJson(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
      return { fileId, deleted: true, permanent: true };
    }
    await this._requestJson(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    return { fileId, trashed: true, permanent: false };
  }

  async syncAppRemotoInstallers({ installersDir = path.join(REPO_ROOT, 'apps', 'panel', 'public', 'installers') } = {}) {
    const structure = await this.ensureFolderStructure({ version: '1.4.1', publicInstallers: true });
    const targets = [
      {
        arch: 'x64',
        localFile: 'xpoint-complete-1.4.1.exe',
        driveName: 'XPoint-Complete-1.4.1-x64.exe',
        manifestFile: 'complete-manifest.json',
        folderId: structure.folders.x64,
        label: 'Windows 10 / 11 (64 bits)',
      },
      {
        arch: 'win7',
        localFile: 'xpoint-complete-1.4.1-win7.exe',
        driveName: 'XPoint-Complete-1.4.1-Win7.exe',
        manifestFile: 'complete-manifest-win7.json',
        folderId: structure.folders.win7,
        label: 'Windows 7 SP1 (32 e 64 bits)',
      },
      {
        arch: 'x86',
        localFile: 'xpoint-complete-1.4.1-x86.exe',
        driveName: 'XPoint-Complete-1.4.1-x86.exe',
        manifestFile: 'complete-manifest-x86.json',
        folderId: structure.folders.x86,
        label: 'Windows 8 / 10 (32 bits x86)',
      },
    ];

    const uploaded = {};
    for (const item of targets) {
      const exePath = path.join(installersDir, item.localFile);
      if (!fs.existsSync(exePath) || fs.statSync(exePath).size < 1024) {
        continue;
      }
      const res = await this.uploadFile({
        filePath: exePath,
        folderId: item.folderId,
        name: item.driveName,
        mimeType: 'application/vnd.microsoft.portable-executable',
        makePublic: true,
        overwriteExisting: true,
      });
      uploaded[item.arch] = {
        arch: item.arch,
        label: item.label,
        version: '1.4.1',
        fileName: item.driveName,
        fileId: res.id,
        bytes: res.bytes,
        sha256: res.sha256,
        public: true,
        webViewLink: res.webViewLink,
        webContentLink: res.webContentLink,
        directDownloadUrl: res.directDownloadUrl,
      };

      const manifestPath = path.join(installersDir, item.manifestFile);
      if (fs.existsSync(manifestPath)) {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        manifest.googleDriveFileId = res.id;
        manifest.googleDriveUrl = res.directDownloadUrl;
        manifest.googleDriveViewUrl = res.webViewLink;
        fs.writeFileSync(manifestPath, JSON.stringify(manifest) + '\n', 'utf8');
      }
    }

    const mirrorsPayload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      provider: 'google-drive-mcp',
      rootFolderId: structure.folders.root,
      rootFolderUrl: structure.links.rootFolderUrl,
      publicInstallersFolderId: structure.folders.versionRoot,
      publicInstallersFolderUrl: structure.links.publicInstallersFolderUrl,
      installers: uploaded,
    };

    const mirrorsPath = path.join(installersDir, 'gdrive-mirrors.json');
    fs.writeFileSync(mirrorsPath, JSON.stringify(mirrorsPayload, null, 2) + '\n', 'utf8');
    // Also persist tracked template/mirrors metadata in apps/panel/src/features/setup so production container always knows the mirrors
    const trackedMirrorsPath = path.join(REPO_ROOT, 'apps', 'panel', 'src', 'features', 'setup', 'gdrive-mirrors.json');
    fs.writeFileSync(trackedMirrorsPath, JSON.stringify(mirrorsPayload, null, 2) + '\n', 'utf8');

    return mirrorsPayload;
  }

  async authorizeInteractiveBrowser({ port = 8897, timeoutMs = 180_000 } = {}) {
    const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
    const authInfo = this.getAuthUrl(redirectUri);
    if (!authInfo.ok) {
      throw new Error(authInfo.error);
    }

    return new Promise((resolve, reject) => {
      let timer;
      const server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url || '/', redirectUri);
          if (url.pathname !== '/oauth2callback') {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          const code = url.searchParams.get('code');
          const err = url.searchParams.get('error');
          if (err || !code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h1>Autorização negada ou cancelada.</h1>');
            clearTimeout(timer);
            server.close();
            reject(new Error(`OAuth cancelado: ${err || 'código ausente'}`));
            return;
          }
          const tokensResult = await this.exchangeCode(code, redirectUri);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Google Drive conectado ao AppRemoto com sucesso!</h1><p>Você pode fechar esta aba.</p>');
          clearTimeout(timer);
          server.close();
          resolve(tokensResult);
        } catch (error) {
          res.writeHead(500);
          res.end('OAuth error');
          clearTimeout(timer);
          server.close();
          reject(error);
        }
      });

      server.listen(port, '127.0.0.1', () => {
        process.stdout.write(`AUTH_URL:${authInfo.authUrl}\n`);
      });

      timer = setTimeout(() => {
        server.close();
        reject(new Error('Tempo limite expirado aguardando autorização no navegador.'));
      }, timeoutMs);
    });
  }
}
