import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../app.ts';
import { createGDriveStorageService } from '../services/gdrive-storage.ts';

function createDriveTestApp(globalRole: string | null = 'super_admin', withCreds = true) {
  const gdriveStorage = createGDriveStorageService({
    env: withCreds
      ? {
          GDRIVE_CLIENT_ID: 'cid',
          GDRIVE_CLIENT_SECRET: 'csec',
          GDRIVE_REFRESH_TOKEN: 'rtok',
        }
      : {},
    mirrorsLoader: () => ({
      schemaVersion: 1,
      updatedAt: '2026-11-29T20:00:00.000Z',
      provider: 'google-drive-mcp',
      rootFolderId: 'root-1',
      rootFolderUrl: 'https://drive.google.com/drive/folders/root-1',
      publicInstallersFolderId: 'pub-1',
      publicInstallersFolderUrl: 'https://drive.google.com/drive/folders/pub-1',
      installers: {
        x64: {
          arch: 'x64',
          label: 'Windows 10/11',
          version: '1.4.4',
          fileName: 'XPoint-Complete-1.4.4-x64.exe',
          fileId: 'file-x64-123',
          bytes: 32307600,
          sha256: 'a'.repeat(64),
          public: true,
          webViewLink: 'https://drive.google.com/file/d/file-x64-123/view?usp=sharing',
          webContentLink: 'https://drive.google.com/uc?export=download&id=file-x64-123',
          directDownloadUrl: 'https://drive.usercontent.google.com/download?id=file-x64-123&export=download&confirm=t',
        },
      },
    }),
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (target.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-123', expires_in: 3600 }), { status: 200 });
      }
      if (target.includes('drive/v3/about')) {
        return new Response(
          JSON.stringify({
            user: { displayName: 'Ronaldo', emailAddress: 'suporte@xpoint.local' },
            storageQuota: { limit: String(200 * 1024 ** 3), usage: String(10 * 1024 ** 3) },
          }),
          { status: 200 },
        );
      }
      if (target.includes('/permissions') && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }), { status: 200 });
      }
      if (target.includes('drive/v3/files/file-x64-123')) {
        return new Response(
          JSON.stringify({
            id: 'file-x64-123',
            name: 'XPoint-Complete-1.4.4-x64.exe',
            mimeType: 'application/octet-stream',
            permissions: [],
          }),
          { status: 200 },
        );
      }
      if (target.includes('upload/drive/v3/files')) {
        return new Response(JSON.stringify({ id: 'backup-123', name: 'appremoto-backup.json' }), { status: 200 });
      }
      if (target.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (target.startsWith('https://www.googleapis.com/drive/v3/files?fields=id')) {
        const body = JSON.parse(String(init.body || '{}'));
        return new Response(JSON.stringify({ id: `fld-${body.name}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    },
  });

  return buildApp(
    { logger: false },
    {
      projectId: 'proj-1',
      jwtVerifier: {
        verify: async (jwt) => (jwt === 'valid.jwt.token' ? { userId: 'tech-1' } : null),
      },
      technicians: {
        findByUserId: async () => ({
          userId: 'tech-1',
          displayName: 'Ronaldo',
          globalRole,
          active: true,
        }),
        listMemberships: async () => [],
      },
      organizations: {
        listActive: async () => [{ id: 'org-1', name: 'X-Point', slug: 'x-point', active: true }],
      },
      gdriveStorage,
    },
  );
}

test('GET /v1/storage/gdrive/status returns mirrors manifest cleanly when OAuth env is not set', async () => {
  const app = createDriveTestApp('technician', false);
  const res = await app.inject({
    method: 'GET',
    url: '/v1/storage/gdrive/status',
    headers: { authorization: 'Bearer valid.jwt.token' },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.connected, false);
  assert.equal(body.mode, 'mcp_mirrors_only');
  assert.equal(body.mirrors.installers.x64.fileId, 'file-x64-123');
  await app.close();
});

test('Google Drive OAuth routes list quota, block non-admins on mutations, publish public links and upload backups', async () => {
  const techApp = createDriveTestApp('technician', true);
  const forbidden = await techApp.inject({
    method: 'POST',
    url: '/v1/storage/gdrive/files/public',
    headers: { authorization: 'Bearer valid.jwt.token' },
    payload: { fileId: 'file-x64-123', isPublic: true },
  });
  assert.equal(forbidden.statusCode, 403);
  await techApp.close();

  const adminApp = createDriveTestApp('super_admin', true);
  const statusRes = await adminApp.inject({
    method: 'GET',
    url: '/v1/storage/gdrive/status',
    headers: { authorization: 'Bearer valid.jwt.token' },
  });
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.json().connected, true);
  assert.equal(statusRes.json().storageQuota.totalGb, 200);

  const pubRes = await adminApp.inject({
    method: 'POST',
    url: '/v1/storage/gdrive/files/public',
    headers: { authorization: 'Bearer valid.jwt.token' },
    payload: { fileId: 'file-x64-123', isPublic: true },
  });
  assert.equal(pubRes.statusCode, 200);
  assert.equal(pubRes.json().isPublic, true);
  assert.ok(pubRes.json().directDownloadUrl.includes('file-x64-123'));

  const backupRes = await adminApp.inject({
    method: 'POST',
    url: '/v1/storage/gdrive/backup',
    headers: { authorization: 'Bearer valid.jwt.token' },
    payload: {},
  });
  assert.equal(backupRes.statusCode, 200);
  assert.equal(backupRes.json().fileId, 'backup-123');

  await adminApp.close();
});
