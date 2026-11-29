import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GDriveClient, buildPublicDownloadUrls } from './gdrive-client.mjs';
import { TOOLS, handleJsonRpcMessage } from './server.mjs';

function createMockFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const strUrl = String(url);
    calls.push({ url: strUrl, method: init.method || 'GET', body: init.body });

    if (strUrl.includes('drive/v3/about')) {
      return new Response(
        JSON.stringify({
          user: { displayName: 'XPoint', emailAddress: 'suporte@xpoint.local' },
          storageQuota: { limit: String(200 * 1024 ** 3), usage: String(12 * 1024 ** 3) },
        }),
        { status: 200 },
      );
    }

    if (strUrl.includes('upload/drive/v3/files') && strUrl.includes('uploadType=resumable')) {
      return new Response('', {
        status: 200,
        headers: { location: 'https://upload.example.invalid/session-123' },
      });
    }

    if (strUrl === 'https://upload.example.invalid/session-123') {
      return new Response(
        JSON.stringify({
          id: 'file-exe-999',
          name: 'XPoint-Complete-1.4.1-x64.exe',
          mimeType: 'application/vnd.microsoft.portable-executable',
          size: '5',
          webViewLink: 'https://drive.google.com/file/d/file-exe-999/view',
        }),
        { status: 200 },
      );
    }

    if (strUrl.includes('/permissions') && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }), {
        status: 200,
      });
    }

    if (strUrl.includes('drive/v3/files/') && !strUrl.includes('/permissions')) {
      return new Response(
        JSON.stringify({
          id: 'file-exe-999',
          name: 'XPoint-Complete-1.4.1-x64.exe',
          mimeType: 'application/vnd.microsoft.portable-executable',
          permissions: [],
        }),
        { status: 200 },
      );
    }

    if (strUrl.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }

    if (strUrl.startsWith('https://www.googleapis.com/drive/v3/files?fields=')) {
      const payload = JSON.parse(String(init.body || '{}'));
      return new Response(
        JSON.stringify({
          id: `folder-${payload.name}`,
          name: payload.name,
          mimeType: payload.mimeType,
        }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected fetch URL: ${strUrl}`);
  };
  return { fetchImpl, calls };
}

test('MCP gdrive-xpoint initializes and exposes public permission and folder tools', async () => {
  const initRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.serverInfo.name, 'gdrive-xpoint');

  const listRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = listRes.result.tools.map((t) => t.name);
  assert.ok(TOOLS.length >= 10);
  assert.ok(names.includes('gdrive_ensure_folder_structure'));
  assert.ok(names.includes('gdrive_upload_file'));
  assert.ok(names.includes('gdrive_set_public'));
  assert.ok(names.includes('gdrive_sync_appremoto_installers'));
});

test('gdrive-xpoint creates structured folders, uploads binary and applies anyone:reader public permission', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdrive-mcp-test-'));
  const sampleExe = path.join(tmpDir, 'sample.exe');
  fs.writeFileSync(sampleExe, Buffer.from('MZ123'));

  const { fetchImpl, calls } = createMockFetch();
  const client = new GDriveClient({
    localDir: tmpDir,
    fetchImpl,
    env: {
      GDRIVE_CLIENT_ID: 'client-test',
      GDRIVE_CLIENT_SECRET: 'secret-test',
      GDRIVE_REFRESH_TOKEN: 'refresh-test',
    },
  });
  client._memAccessToken = 'access-valid';
  client._memExpiresAt = Date.now() + 300_000;

  const folders = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'gdrive_ensure_folder_structure', arguments: { version: '1.4.1', publicInstallers: true } },
    },
    client,
  );
  const folderPayload = JSON.parse(folders.result.content[0].text);
  assert.ok(folderPayload.folders.root.startsWith('folder-AppRemoto-XPoint'));
  assert.ok(folderPayload.folders.x64.startsWith('folder-Windows-10-11-x64'));

  const upload = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'gdrive_upload_file',
        arguments: { filePath: sampleExe, folderId: folderPayload.folders.x64, makePublic: true },
      },
    },
    client,
  );
  const uploadPayload = JSON.parse(upload.result.content[0].text);
  assert.equal(uploadPayload.isPublic, true);
  assert.equal(uploadPayload.directDownloadUrl, buildPublicDownloadUrls('file-exe-999').directDownloadUrl);
  assert.ok(calls.some((c) => c.url.includes('/permissions') && c.body === JSON.stringify({ role: 'reader', type: 'anyone' })));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
