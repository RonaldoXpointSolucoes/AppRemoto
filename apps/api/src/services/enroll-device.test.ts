import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEnrollmentService, EnrollmentError } from './enroll-device.ts';
import { enrollmentId, type EnrollmentRepository, type EnrollmentToken, type EnrollmentData } from '../repositories/enrollment.ts';
import type { AuditRepository, EnrollmentAudit } from '../repositories/audit.ts';
import { hashToken } from '../security/tokens.ts';
import { decryptPassword } from '../security/credentials.ts';
import type { EnrollRequest } from '@appremoto/contracts';

export const request: EnrollRequest = { enrollmentToken: 'synthetic-enrollment-secret-000000000',
  deviceUuid: '00000000-0000-4000-8000-000000000001', displayName: 'Test PC', hostname: 'test-pc',
  operatingSystem: 'Windows', osVersion: '11', agentVersion: '1', rustdeskId: '123', rustdeskVersion: '1' };
const now = new Date('2026-09-30T12:00:00Z');
const key = Buffer.alloc(32, 9);

function fixture() {
  const token: EnrollmentToken = { id: 'enroll-1', organization_id: 'org-1', token_hash: hashToken(request.enrollmentToken),
    expires_at: '2026-10-01T00:00:00Z', max_uses: 1, use_count: 0, active: true, revoked_at: null };
  const rows = new Map<string, EnrollmentData>();
  rows.set('enrollment_tokens/enroll-1', structuredClone(token));
  const events = new Map<string, EnrollmentAudit>();
  const calls: string[] = [];
  let fail = ''; let after = false; let restoreFail = '';
  const repo: EnrollmentRepository = {
    findToken: async (hash) => {
      const current = [...rows].find(([path, data]) => path.startsWith('enrollment_tokens/') && data.token_hash === hash)?.[1];
      return current ? structuredClone(current) as EnrollmentToken : null;
    },
    organizationActive: async () => true,
    pendingReceipts: async (tokenId) => [...rows].filter(([path, data]) => path.startsWith('enrollment_receipts/') &&
      data.enrollment_token_id === tokenId && data.status === 'pending').map(([, data]) => structuredClone(data)),
    snapshot: async (kind, id) => structuredClone(rows.get(`${kind}/${id}`) ?? null),
    freezeToken: async (id) => { const row = rows.get(`enrollment_tokens/${id}`)!; row.active = false; return structuredClone(row); },
    write: async (kind, id, data, previous) => {
      calls.push(`write:${kind}`);
      const failing = fail === kind || (fail === 'receipt_commit' && kind === 'enrollment_receipts' && data.status === 'committed');
      if (failing && !after) throw new Error('private-secret-error');
      assert.deepEqual(rows.get(`${kind}/${id}`) ?? null, previous);
      rows.set(`${kind}/${id}`, structuredClone(data));
      if (failing && after) throw new Error('private-secret-error');
    },
    restore: async (kind, id, previous, expected) => {
      calls.push(`restore:${kind}`);
      if (restoreFail === kind) throw new Error('private-secret-restore');
      const current = rows.get(`${kind}/${id}`) ?? null;
      if (JSON.stringify(current) === JSON.stringify(previous)) return;
      assert.deepEqual(current, expected);
      if (previous) rows.set(`${kind}/${id}`, structuredClone(previous)); else rows.delete(`${kind}/${id}`);
    },
  };
  const audit: AuditRepository = {
    record: async (id, event) => {
      calls.push(`audit:${event.result}`);
      if (fail === 'audit' && !after) throw new Error('private-secret-audit');
      events.set(id, structuredClone(event));
      if (fail === 'audit' && after) throw new Error('private-secret-audit');
    },
    remove: async (id) => { calls.push('restore:audit'); if (restoreFail === 'audit') throw new Error('private'); events.delete(id); },
  };
  let guarded = false;
  const guard = {
    beginHeartbeatGuard: async () => { if (guarded) return false; guarded = true; return true; },
    endHeartbeatGuard: async () => { guarded = false; return true; },
  };
  const enroll = createEnrollmentService({ repository: repo, reconfigurationGuard: guard, audit, encryptionKey: key, keyVersion: 2, now: () => now });
  return { rows, token, events, calls, repo, enroll, guard, isGuarded: () => guarded,
    failAt: (point: string, post = false) => { fail = point; after = post; },
    failRestore: (point: string) => { restoreFail = point; } };
}

test('enrollment persists hashes, authenticated envelope, linkage and consumed use before audit', async () => {
  const f = fixture(); const result = await f.enroll(request, '127.0.0.1');
  assert.equal(result.rustdeskPassword.length, 32);
  for (const pattern of [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/]) assert.match(result.rustdeskPassword, pattern);
  assert.equal(result.heartbeatIntervalSeconds, 30);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 1);
  const credential = f.rows.get(`device_credentials/${result.deviceId}`)!;
  assert.equal(decryptPassword({ passwordCiphertext: credential.password_ciphertext,
    passwordNonce: credential.password_nonce, passwordTag: credential.password_tag, keyVersion: credential.key_version }, key, 2), result.rustdeskPassword);
  assert.equal(f.rows.get(`device_tokens/${result.deviceId}`)!.token_hash, hashToken(result.deviceToken));
  const receipt = f.rows.get(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`)!;
  assert.equal(receipt.status, 'committed'); assert.equal(receipt.token_use_consumed, true);
  const persisted = JSON.stringify([...f.rows, ...f.events]);
  for (const secret of [request.enrollmentToken, result.deviceToken, result.rustdeskPassword]) assert.ok(!persisted.includes(secret));
  assert.deepEqual(f.calls.filter((call) => !call.startsWith('restore')), [
    'write:enrollment_receipts', 'write:devices', 'write:device_tokens', 'write:device_credentials',
    'write:enrollment_tokens', 'write:enrollment_receipts', 'audit:success']);
});

test('sequential committed retry never returns plaintext credentials again', async () => {
  const f = fixture(); const first = await f.enroll(request, '127.0.0.1');
  f.calls.length = 0; f.events.clear(); const before = structuredClone([...f.rows]);
  await assert.rejects(f.enroll(request, '127.0.0.1'),
    (error: unknown) => error instanceof EnrollmentError && error.code === 'ENROLLMENT_DENIED');
  assert.deepEqual([...f.rows], before);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 1);
  assert.equal(f.rows.get(`device_tokens/${first.deviceId}`)!.token_hash, hashToken(first.deviceToken));
  assert.equal([...f.events.values()][0]!.reason, 'already_enrolled');
});

test('concurrent identical calls allow exactly one plaintext response', async () => {
  const f = fixture(); const a = f.enroll(request, '127.0.0.1'); const b = f.enroll({ ...request }, '127.0.0.1');
  assert.notEqual(a, b); const results = await Promise.allSettled([a, b]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected' && result.reason instanceof EnrollmentError &&
    result.reason.code === 'ENROLLMENT_DENIED').length, 1);
  assert.equal([...f.events.values()].filter((event) => event.result === 'success').length, 1);
  assert.equal([...f.events.values()].filter((event) => event.reason === 'already_enrolled').length, 1);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 1);
});

test('concurrent identical payloads from different source IPs still expose plaintext once', async () => {
  const f = fixture(); const a = f.enroll(request, '127.0.0.1'); const b = f.enroll({ ...request }, '192.0.2.1');
  const results = await Promise.allSettled([a, b]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 1);
});

test('same device enrolled with another token never uses the first token receipt', async () => {
  const f = fixture(); await f.enroll(request, '127.0.0.1');
  const other = { ...f.token, id: 'enroll-2', token_hash: hashToken('x'.repeat(32)) };
  f.repo.findToken = async () => other;
  const before = structuredClone([...f.rows]);
  await assert.rejects(f.enroll({ ...request, enrollmentToken: 'x'.repeat(32) }, '127.0.0.1'), EnrollmentError);
  assert.deepEqual([...f.rows], before);
});

test('storage reads fail generically before any enrollment mutation', async () => {
  for (const method of ['findToken', 'organizationActive', 'snapshot'] as const) {
    const f = fixture(); f.repo[method] = async () => { throw new Error(request.enrollmentToken); };
    await assert.rejects(f.enroll(request, '127.0.0.1'), /^Error: Enrollment unavailable$/);
    assert.equal(f.calls.length, 0);
  }
});

test('compensation failure quarantines the token so it cannot consume another use', async () => {
  const f = fixture(); f.failAt('audit', true); f.failRestore('enrollment_tokens');
  await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
  const before = structuredClone([...f.rows]); f.failAt(''); f.failRestore('');
  await assert.rejects(f.enroll(request, '127.0.0.1'), /^Error: Enrollment unavailable$/);
  assert.deepEqual([...f.rows], before);
});

for (const artifact of ['devices', 'device_tokens', 'device_credentials', 'consumed']) {
  test(`pending receipt with ${artifact} is ambiguous and must not be recovered`, async () => {
    const f = fixture(); const deviceId = enrollmentId('device', 'org-1', request.deviceUuid);
    f.rows.set(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`, {
      organization_id: 'org-1', enrollment_token_id: 'enroll-1', device_id: deviceId,
      device_uuid: request.deviceUuid, status: 'pending', token_use_consumed: false });
    if (artifact === 'consumed') f.rows.get('enrollment_tokens/enroll-1')!.use_count = 1;
    else f.rows.set(`${artifact}/${deviceId}`, { device_id: deviceId });
    const before = structuredClone([...f.rows]); await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
    assert.deepEqual([...f.rows], before);
  });
}

test('different concurrent devices cannot exceed the token maximum', async () => {
  const f = fixture(); const results = await Promise.allSettled([f.enroll(request, '127.0.0.1'),
    f.enroll({ ...request, deviceUuid: '00000000-0000-4000-8000-000000000002' }, '127.0.0.1')]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 1);
});

test('different concurrent devices use the same token serially when capacity permits', async () => {
  const f = fixture(); f.rows.get('enrollment_tokens/enroll-1')!.max_uses = 2;
  const results = await Promise.all([f.enroll(request, '127.0.0.1'),
    f.enroll({ ...request, deviceUuid: '00000000-0000-4000-8000-000000000002' }, '127.0.0.1')]);
  assert.notEqual(results[0]!.deviceId, results[1]!.deviceId);
  assert.equal(f.rows.get('enrollment_tokens/enroll-1')!.use_count, 2);
});

for (const changes of [{ active: false }, { revoked_at: now.toISOString() }, { revoked_at: 'invalid' }, { expires_at: now.toISOString() }, { expires_at: 'invalid' },
  { use_count: 1 }, { use_count: -1 }, { max_uses: 0 }]) {
  test(`rejects invalid enrollment token ${JSON.stringify(changes)}`, async () => {
    const f = fixture(); Object.assign(f.rows.get('enrollment_tokens/enroll-1')!, changes);
    await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError); assert.ok(!f.calls.some((call) => call.startsWith('write:')));
  });
}

test('unknown token and inactive organization fail without writes', async () => {
  const f = fixture(); await assert.rejects(f.enroll({ ...request, enrollmentToken: 'x'.repeat(32) }, '127.0.0.1'), EnrollmentError);
  f.repo.organizationActive = async () => false;
  await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError); assert.ok(!f.calls.some((call) => call.startsWith('write:')));
});

test('known authentication and replay denials record fixed-field audit without changing enrollment state', async () => {
  for (const changes of [{ active: false }, { expires_at: now.toISOString() }, { use_count: 1 }]) {
    const f = fixture(); Object.assign(f.rows.get('enrollment_tokens/enroll-1')!, changes);
    const before = structuredClone([...f.rows]);
    await assert.rejects(f.enroll(request, '127.0.0.1'), (e: unknown) => e instanceof EnrollmentError && e.code === 'ENROLLMENT_DENIED');
    const event = [...f.events.values()][0]!; assert.equal(event.result, 'failure'); assert.ok(event.reason);
    assert.equal(event.organizationId, 'org-1'); assert.deepEqual([...f.rows], before);
    assert.ok(!JSON.stringify(event).includes(request.enrollmentToken));
  }
  const f = fixture(); await f.enroll(request, '127.0.0.1'); f.events.clear();
  f.rows.get(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`)!.device_id = 'other';
  const before = structuredClone([...f.rows]); await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
  assert.equal([...f.events.values()][0]!.reason, 'identity_mismatch'); assert.deepEqual([...f.rows], before);
});

test('denial audit failure preserves stable denial and unknown tokens never create organization audit', async () => {
  const f = fixture(); f.rows.get('enrollment_tokens/enroll-1')!.active = false; f.failAt('audit');
  const before = structuredClone([...f.rows]);
  await assert.rejects(f.enroll(request, '127.0.0.1'), (e: unknown) => e instanceof EnrollmentError && e.code === 'ENROLLMENT_DENIED');
  assert.deepEqual([...f.rows], before);
  const unknown = fixture(); await assert.rejects(unknown.enroll({ ...request, enrollmentToken: 'z'.repeat(32) }, '127.0.0.1'), EnrollmentError);
  assert.equal(unknown.events.size, 0);
});

test('device existence without a committed receipt permits reinstallation and updates credentials', async () => {
  const f = fixture(); const result = await f.enroll(request, '127.0.0.1');
  f.rows.delete(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`);
  f.rows.get('enrollment_tokens/enroll-1')!.use_count = 0;
  const reinstalled = await f.enroll({ ...request, displayName: 'Reinstalled PC' }, '127.0.0.1');
  assert.equal(reinstalled.deviceId, result.deviceId);
  assert.equal(f.rows.get(`devices/${result.deviceId}`)!.display_name, 'Reinstalled PC');
});

for (const changes of [{ organization_id: 'other' }, { device_id: 'other' }, { device_uuid: 'other' },
  { enrollment_token_id: 'other' }, { token_use_consumed: false }, { status: 'pending' }]) {
  test(`retry rejects broken receipt ${JSON.stringify(changes)}`, async () => {
    const f = fixture(); await f.enroll(request, '127.0.0.1');
    Object.assign(f.rows.get(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`)!, changes);
    const before = structuredClone([...f.rows]); await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
    assert.deepEqual([...f.rows], before);
  });
}

test('committed retry still requires active unexpired token and matching enabled device', async () => {
  for (const target of ['active', 'expires_at', 'organization_id', 'device_uuid', 'enabled']) {
    const f = fixture(); const result = await f.enroll(request, '127.0.0.1');
    if (target === 'active') f.rows.get('enrollment_tokens/enroll-1')!.active = false;
    else if (target === 'expires_at') f.rows.get('enrollment_tokens/enroll-1')!.expires_at = now.toISOString();
    else f.rows.get(`devices/${result.deviceId}`)![target] = target === 'enabled' ? false : 'other';
    await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
  }
});

test('pending receipt with unobserved target stays pending and does not guess the consumption outcome', async () => {
  const f = fixture(); const deviceId = enrollmentId('device', 'org-1', request.deviceUuid);
  f.rows.set(`enrollment_receipts/${enrollmentId('receipt', 'enroll-1', request.deviceUuid)}`, {
    organization_id: 'org-1', enrollment_token_id: 'enroll-1', device_id: deviceId,
    device_uuid: request.deviceUuid, status: 'pending', token_use_consumed: false, expected_use_count: 1 });
  await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
  assert.ok(!f.rows.has(`devices/${deviceId}`));
});

for (const point of ['enrollment_receipts', 'devices', 'device_tokens', 'device_credentials', 'enrollment_tokens', 'receipt_commit', 'audit']) {
  for (const after of [false, true]) test(`compensates ${point}, failure ${after ? 'after' : 'before'} persistence`, async () => {
    const f = fixture(); const before = structuredClone([...f.rows]); f.failAt(point, after);
    await assert.rejects(f.enroll(request, '127.0.0.1'), (error: unknown) => error instanceof EnrollmentError && !error.message.includes('private'));
    assert.deepEqual([...f.rows], before); assert.equal([...f.events.values()].filter((e) => e.result === 'success').length, 0);
  });
}

test('committed replay stays denied even when denial audit is unavailable', async () => {
  const f = fixture(); const first = await f.enroll(request, '127.0.0.1'); const before = structuredClone([...f.rows]);
  f.failAt('audit'); await assert.rejects(f.enroll(request, '127.0.0.1'),
    (error: unknown) => error instanceof EnrollmentError && error.code === 'ENROLLMENT_DENIED');
  assert.deepEqual([...f.rows], before);
  assert.ok(first.deviceToken);
});

for (const artifact of ['hash', 'revoked', 'ciphertext', 'keyVersion']) test(`read-only replay rejects invalid ${artifact}`, async () => {
  const f = fixture(); const first = await f.enroll(request, '127.0.0.1');
  if (artifact === 'hash') f.rows.get(`device_tokens/${first.deviceId}`)!.token_hash = 'a'.repeat(64);
  if (artifact === 'revoked') f.rows.get(`device_tokens/${first.deviceId}`)!.revoked_at = now.toISOString();
  if (artifact === 'ciphertext') f.rows.get(`device_credentials/${first.deviceId}`)!.password_ciphertext = 'invalid';
  if (artifact === 'keyVersion') f.rows.get(`device_credentials/${first.deviceId}`)!.key_version = 99;
  const before = structuredClone([...f.rows]); f.calls.length = 0;
  await assert.rejects(f.enroll(request, '127.0.0.1'), EnrollmentError);
  assert.deepEqual([...f.rows], before); assert.ok(f.calls.every((call) => call === 'audit:failure'));
});

for (const point of ['enrollment_receipts', 'devices', 'device_tokens', 'device_credentials', 'enrollment_tokens', 'audit']) {
  test(`compensation failure at ${point} remains generic and attempts remaining rollback`, async () => {
    const f = fixture(); f.failAt('audit', true); f.failRestore(point);
    await assert.rejects(f.enroll(request, '127.0.0.1'), /^Error: Enrollment unavailable$/);
    assert.ok(f.calls.includes('restore:enrollment_receipts'));
    assert.ok(f.calls.includes('audit:failure'));
    assert.ok(!JSON.stringify([...f.events]).includes('private'));
  });
}

async function reinstallationFixture() {
  const f = fixture(); const first = await f.enroll(request, '127.0.0.1');
  const replacement = { ...f.token, id: 'enroll-new', token_hash: hashToken('new-package-token-0000000000000000') };
  f.rows.set('enrollment_tokens/enroll-new', replacement);
  const update = { ...request, enrollmentToken: 'new-package-token-0000000000000000',
    displayName: 'New display name', currentDeviceToken: first.deviceToken };
  f.calls.length = 0;
  return { ...f, first, replacement, update };
}

test('fresh package renames the existing machine and links its receipt without returning or rotating secrets', async () => {
  const f = await reinstallationFixture();
  const credential = structuredClone(f.rows.get(`device_credentials/${f.first.deviceId}`));
  const deviceToken = structuredClone(f.rows.get(`device_tokens/${f.first.deviceId}`));
  const result = await f.enroll.reconfigure!(f.update, '127.0.0.1');
  assert.deepEqual(result, { deviceId: f.first.deviceId, reconfigured: true });
  assert.equal(f.rows.get(`devices/${f.first.deviceId}`)!.display_name, f.update.displayName);
  assert.equal([...f.rows.keys()].filter((path) => path.startsWith('devices/')).length, 1);
  assert.deepEqual(f.rows.get(`device_credentials/${f.first.deviceId}`), credential);
  assert.deepEqual(f.rows.get(`device_tokens/${f.first.deviceId}`), deviceToken);
  assert.equal(f.rows.get('enrollment_tokens/enroll-new')!.use_count, 1);
  const receipt = f.rows.get(`enrollment_receipts/${enrollmentId('receipt', 'enroll-new', request.deviceUuid)}`)!;
  assert.equal(receipt.status, 'committed'); assert.equal(receipt.device_id, f.first.deviceId);
  assert.equal(receipt.token_use_consumed, true); assert.equal(f.isGuarded(), false);
  assert.ok(!f.calls.some((call) => /write:device_(credentials|tokens)/.test(call)));
  const persisted = JSON.stringify([...f.rows, ...f.events]);
  for (const value of [f.update.enrollmentToken, f.first.deviceToken, f.first.rustdeskPassword]) assert.ok(!persisted.includes(value));
});

test('lost reconfiguration acknowledgement and simultaneous retries consume exactly one use', async () => {
  const f = await reinstallationFixture();
  const responses = await Promise.all([f.enroll.reconfigure!(f.update, '127.0.0.1'), f.enroll.reconfigure!(f.update, '127.0.0.1')]);
  assert.deepEqual(responses[0], responses[1]);
  assert.equal(f.rows.get('enrollment_tokens/enroll-new')!.use_count, 1);
  f.calls.length = 0;
  await f.enroll.reconfigure!(f.update, '127.0.0.1');
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.enroll(f.update, '127.0.0.1'), EnrollmentError);
});

for (const failure of ['proof', 'expired', 'organization', 'uuid', 'revoked-device', 'revoked-package', 'disabled-device', 'missing-proof'] as const) {
  test(`reconfiguration rejects ${failure} without changing device or credential`, async () => {
    const f = await reinstallationFixture(); const input = { ...f.update };
    if (failure === 'proof') input.currentDeviceToken = 'x'.repeat(43);
    if (failure === 'expired') f.replacement.expires_at = '2020-01-01T00:00:00Z';
    if (failure === 'organization') f.replacement.organization_id = 'other-organization';
    if (failure === 'uuid') input.deviceUuid = '00000000-0000-4000-8000-000000000002';
    if (failure === 'revoked-device') f.rows.get(`device_tokens/${f.first.deviceId}`)!.revoked_at = now.toISOString();
    if (failure === 'revoked-package') f.replacement.revoked_at = now.toISOString();
    if (failure === 'disabled-device') f.rows.get(`devices/${f.first.deviceId}`)!.enabled = false;
    if (failure === 'missing-proof') input.currentDeviceToken = '';
    const before = structuredClone([...f.rows]);
    await assert.rejects(f.enroll.reconfigure!(input, '127.0.0.1'), EnrollmentError);
    assert.deepEqual([...f.rows], before); assert.equal(f.isGuarded(), false);
  });
}

for (const point of ['enrollment_receipts', 'enrollment_tokens', 'devices', 'audit', 'receipt_commit']) {
  test(`reconfiguration resumes a definite ${point} failure without duplicate or secret changes`, async () => {
    const f = await reinstallationFixture(); f.failAt(point);
    await assert.rejects(f.enroll.reconfigure!(f.update, '127.0.0.1'), EnrollmentError);
    assert.equal(f.isGuarded(), false); f.failAt('');
    await f.enroll.reconfigure!(f.update, '127.0.0.1');
    assert.equal(f.rows.get('enrollment_tokens/enroll-new')!.use_count, 1);
    assert.equal(f.rows.get(`devices/${f.first.deviceId}`)!.display_name, f.update.displayName);
    assert.equal(f.rows.get(`device_tokens/${f.first.deviceId}`)!.token_hash, hashToken(f.first.deviceToken));
  });
}

test('reconfiguration shares heartbeat exclusion and leaves an uncertain write guarded', async () => {
  const { IndeterminateEnrollmentWrite } = await import('../repositories/enrollment.ts');
  const f = await reinstallationFixture();
  await f.guard.beginHeartbeatGuard();
  await assert.rejects(f.enroll.reconfigure!(f.update, '127.0.0.1'), EnrollmentError);
  assert.equal(f.calls.filter((call) => call.startsWith('write:')).length, 0);
  await f.guard.endHeartbeatGuard();
  const write = f.repo.write;
  f.repo.write = async (kind, ...args) => { if (kind === 'devices') throw new IndeterminateEnrollmentWrite(); await write(kind, ...args); };
  await assert.rejects(f.enroll.reconfigure!(f.update, '127.0.0.1'), EnrollmentError);
  assert.equal(f.isGuarded(), true); assert.equal(f.rows.get('enrollment_tokens/enroll-new')!.active, false);
  await assert.rejects(f.enroll.reconfigure!(f.update, '127.0.0.1'), EnrollmentError);
});

test('generic installer enrollment locks user-typed displayName with [nome_editado:1] while preserving silent config.ini datadivas metadata', async () => {
  const { extractDataDivasFromNotes, extractDeviceAccessPolicy } = await import('@appremoto/contracts');
  const f = fixture();
  const genericEnroll = createEnrollmentService({
    repository: f.repo,
    reconfigurationGuard: f.guard,
    audit: { record: async () => {}, remove: async () => {} },
    encryptionKey: key,
    keyVersion: 2,
    now: () => now,
    genericPassword: async (tok) => (tok.generic_installer_id ? 'SharedInstallerPass#2026' : undefined),
  });
  const genericTok = f.rows.get('enrollment_tokens/enroll-1')!;
  genericTok.generic_installer_id = 'installer-xpoint-1';
  genericTok.bootstrap_request_hash = 'a'.repeat(64);
  f.rows.set('enrollment_tokens/enroll-1', genericTok);

  const res = await genericEnroll(
    {
      ...request,
      displayName: 'Padaria Estrela - Caixa 01',
      datadivas: {
        cnpj: '12.345.678/0001-95',
        razaoSocial: 'SISTEMA DEMO LTDA',
        nomeFantasia: 'SISTEMA DEMO',
        ipDataDivas: '192.168.1.10',
        serial: 'DD-8871',
      },
    },
    '127.0.0.1',
  );

  const storedDevice = f.rows.get(`devices/${res.deviceId}`)!;
  assert.equal(storedDevice.display_name, 'Padaria Estrela - Caixa 01');
  assert.equal(typeof storedDevice.notes, 'string');
  const policy = extractDeviceAccessPolicy(storedDevice.notes as string);
  assert.equal(policy.customDisplayName, true);
  const { datadivas } = extractDataDivasFromNotes(storedDevice.notes as string);
  assert.equal(datadivas?.cnpj, '12.345.678/0001-95');
  assert.equal(datadivas?.nomeFantasia, 'SISTEMA DEMO');
  assert.equal(datadivas?.ipDataDivas, '192.168.1.10');
  assert.equal(datadivas?.serial, 'DD-8871');
});
