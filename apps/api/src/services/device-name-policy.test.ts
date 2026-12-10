import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { extractDeviceAccessPolicy } from '@appremoto/contracts';
import { createGenericInstallerService } from './generic-installers.ts';
import { createEnrollmentService } from './enroll-device.ts';
import { isGenericOrAutoDisplayName } from './device-name-policy.ts';
import { issueToken } from '../security/tokens.ts';
import type { GenericInstallerRepository, GenericInstallerRecord } from '../repositories/generic-installers.ts';
import type { EnrollmentRepository, EnrollmentData, EnrollmentToken, HeartbeatGuard } from '../repositories/enrollment.ts';
import type { Organization } from '../repositories/organizations.ts';
import type { AuthenticatedTechnician } from '../plugins/technician-auth.ts';
import type { AuditRepository, OperatorAuditRepository } from '../repositories/audit.ts';

const time = new Date('2026-12-09T12:00:00.000Z');
const key = Buffer.alloc(32, 9);
const admin: AuthenticatedTechnician = {
  userId: 'superadmin',
  displayName: 'Administrator',
  globalRole: 'super_admin',
  organizations: [],
  authorization: [],
};

test('isGenericOrAutoDisplayName identifies bare role and auto hostnames without flagging branded names', () => {
  assert.equal(isGenericOrAutoDisplayName('SERVIDOR'), true);
  assert.equal(isGenericOrAutoDisplayName('SERVER'), true);
  assert.equal(isGenericOrAutoDisplayName('CAIXA-01'), true);
  assert.equal(isGenericOrAutoDisplayName('DESKTOP-74TBS68'), true);
  assert.equal(isGenericOrAutoDisplayName('124728515', '124728515'), true);
  assert.equal(isGenericOrAutoDisplayName('BURGUER PLUS - SERVIDOR'), false);
  assert.equal(isGenericOrAutoDisplayName('SERVER-NOTE HOME'), false);
  assert.equal(isGenericOrAutoDisplayName('EDILZA'), false);
});

test('generic installer enrollment does not lock [nome_editado:1] onto bare SERVIDOR and preserves existing branded displayName on reconfigure', async () => {
  const profiles = new Map<string, GenericInstallerRecord>();
  const organizations = new Map<string, Organization>();
  const rows = new Map<string, EnrollmentData>();
  let heldGuard: HeartbeatGuard | null = null;

  const genericRepo: GenericInstallerRepository = {
    get: async (id) => structuredClone(profiles.get(id) ?? null),
    list: async () => [...profiles.values()].map((row) => structuredClone(row)),
    create: async (record) => {
      const row = { ...record, createdAt: time.toISOString() };
      profiles.set(row.id, row);
      return row;
    },
    revoke: async (id, at) => {
      Object.assign(profiles.get(id)!, { active: false, revokedAt: at });
    },
    issuerIsSuperAdmin: async () => true,
    organizations: async () => [...organizations.values()].map((row) => structuredClone(row)),
    organization: async (id) => structuredClone(organizations.get(id) ?? null),
    createOrganization: async (row) => {
      organizations.set(row.id, structuredClone(row));
    },
  };

  const repo: EnrollmentRepository = {
    findToken: async (hash) => {
      const found = [...rows].find(
        ([id, row]) => id.startsWith('enrollment_tokens/') && row.token_hash === hash,
      );
      return found ? ({ id: found[0].split('/')[1]!, ...structuredClone(found[1]) } as EnrollmentToken) : null;
    },
    organizationActive: async (id) => organizations.get(id)?.active === true,
    pendingReceipts: async (id) =>
      [...rows]
        .filter(([k, v]) => k.startsWith('enrollment_receipts/') && v.enrollment_token_id === id && v.status === 'pending')
        .map(([, v]) => structuredClone(v)),
    snapshot: async (kind, id) => structuredClone(rows.get(`${kind}/${id}`) ?? null),
    write: async (kind, id, row) => {
      rows.set(`${kind}/${id}`, structuredClone(row));
    },
    restore: async (kind, id, previous) => {
      if (previous) rows.set(`${kind}/${id}`, previous);
      else rows.delete(`${kind}/${id}`);
    },
    freezeToken: async (id) => {
      const row = rows.get(`enrollment_tokens/${id}`);
      if (!row) return null;
      row.active = false;
      return structuredClone(row);
    },
  };

  const guard = {
    beginHeartbeatGuard: async (value: HeartbeatGuard) => {
      if (heldGuard) return false;
      heldGuard = structuredClone(value);
      return true;
    },
    endHeartbeatGuard: async (value: HeartbeatGuard) => {
      if (JSON.stringify(heldGuard) !== JSON.stringify(value)) return false;
      heldGuard = null;
      return true;
    },
    matchesHeartbeatGuard: async (value: HeartbeatGuard) => JSON.stringify(heldGuard) === JSON.stringify(value),
    getHeartbeatGuard: async () => structuredClone(heldGuard),
  };

  const audit: AuditRepository & OperatorAuditRepository = {
    record: async () => {},
    remove: async () => {},
    recordOperator: async () => {},
  };

  const generic = createGenericInstallerService({
    repository: genericRepo,
    enrollment: repo,
    audit,
    encryptionKey: key,
    sharedPassword: 'synthetic-common-password-1234',
    now: () => time,
  });

  const enroll = createEnrollmentService({
    repository: repo,
    audit,
    encryptionKey: key,
    keyVersion: 1,
    reconfigurationGuard: guard,
    genericPassword: generic.enrollmentPassword,
    now: () => time,
  });

  const created = await generic.create(admin, { name: 'Installer' });
  const prep1 = await generic.prepare(
    created.package.installerToken,
    {
      installerId: created.installer.id,
      requestId: randomUUID(),
      requestSecret: issueToken(),
      companyName: 'BURGUER PLUS',
      deviceDisplayName: 'SERVIDOR',
    },
    '127.0.0.1',
  );

  const uuid = '021a5aa1-6195-4a14-a587-268811702b3a';
  const first = await enroll(
    {
      enrollmentToken: prep1.enrollmentToken,
      deviceUuid: uuid,
      displayName: 'SERVIDOR',
      hostname: 'SERVER',
      operatingSystem: 'Windows 11 Pro',
      osVersion: '23H2',
      agentVersion: '1.4.5',
      rustdeskId: '124728515',
      rustdeskVersion: '1.4.9',
    },
    '127.0.0.1',
  );

  const enrolledDoc = rows.get(`devices/${first.deviceId}`)!;
  assert.equal(enrolledDoc.display_name, 'SERVIDOR');
  assert.equal(Boolean(extractDeviceAccessPolicy(String(enrolledDoc.notes ?? '')).customDisplayName), false);

  // Now operator gives it the branded name and later reinstalls sending bare 'SERVIDOR'
  enrolledDoc.display_name = 'BURGUER PLUS - SERVIDOR';
  enrolledDoc.notes = `[nome_editado:1]${enrolledDoc.notes ?? ''}`;

  const prep2 = await generic.prepare(
    created.package.installerToken,
    {
      installerId: created.installer.id,
      requestId: randomUUID(),
      requestSecret: issueToken(),
      companyName: 'BURGUER PLUS',
      deviceDisplayName: 'SERVIDOR',
    },
    '127.0.0.1',
  );

  await enroll.reconfigure!(
    {
      enrollmentToken: prep2.enrollmentToken,
      deviceUuid: uuid,
      displayName: 'SERVIDOR',
      hostname: 'SERVER',
      operatingSystem: 'Windows 11 Pro',
      osVersion: '23H2',
      agentVersion: '1.4.5',
      rustdeskId: '124728515',
      rustdeskVersion: '1.4.9',
      currentDeviceToken: first.deviceToken,
    },
    '127.0.0.1',
  );

  const reconfDoc = rows.get(`devices/${first.deviceId}`)!;
  assert.equal(reconfDoc.display_name, 'BURGUER PLUS - SERVIDOR');
  assert.equal(extractDeviceAccessPolicy(String(reconfDoc.notes ?? '')).customDisplayName, true);
});
