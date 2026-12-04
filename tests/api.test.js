import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/app.js';
import { resetDbForTest, closeDb } from '../src/db.js';

resetDbForTest(':memory:');

test.after(() => {
  closeDb();
});

async function req(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  const res = await app.request(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test('root serves Finora HTML UI', async () => {
  const res = await app.request('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('<title>Finora'));
});

test('health endpoint returns ok', async () => {
  const r = await req('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.db, 'connected');
});

test('multi-user registration, login, isolation, sync, and AI endpoints', async () => {
  // 1. Register Alice
  const regA = await req('/api/auth/register', {
    method: 'POST',
    body: { displayName: 'Alice', username: 'alice', password: 'secret', avatar: '🦊' }
  });
  assert.equal(regA.status, 201);
  assert.ok(regA.json.token);
  assert.equal(regA.json.user.username, 'alice');

  // 2. Duplicate username fails
  const dup = await req('/api/auth/register', {
    method: 'POST',
    body: { displayName: 'Alice 2', username: 'alice', password: 'secret' }
  });
  assert.equal(dup.status, 409);

  // 3. Push transaction for Alice
  const txId = 'tx-alice-1';
  const pushA = await req('/api/sync/push', {
    method: 'POST',
    token: regA.json.token,
    body: {
      settings: { currency: 'INR', budget: 30000 },
      upserts: [{
        id: txId,
        type: 'expense',
        amount: 450,
        txCurrency: 'INR',
        date: '2026-12-04',
        category: 'Food & dining',
        description: 'Alice Specialty Coffee',
        tags: ['work'],
        recurring: false
      }]
    }
  });
  assert.equal(pushA.status, 200);

  // 4. Register Bob and confirm Bob sees zero of Alice's data
  const regB = await req('/api/auth/register', {
    method: 'POST',
    body: { displayName: 'Bob', username: 'bob', password: 'password2', avatar: '🦁' }
  });
  assert.equal(regB.status, 201);

  const pullB = await req('/api/sync/pull', { token: regB.json.token });
  assert.equal(pullB.status, 200);
  assert.equal(pullB.json.records.length, 0);

  // 5. Bob cannot overwrite or delete Alice's transaction ID
  await req('/api/sync/push', {
    method: 'POST',
    token: regB.json.token,
    body: { deleteIds: [txId] }
  });

  const pullA = await req('/api/sync/pull', { token: regA.json.token });
  assert.equal(pullA.status, 200);
  assert.equal(pullA.json.records.length, 1);
  assert.equal(pullA.json.records[0].description, 'Alice Specialty Coffee');
  assert.equal(pullA.json.settings.budget, 30000);

  // 6. Delta sync since timestamp
  const t0 = pullA.json.serverTime;
  const pushA2 = await req('/api/sync/push', {
    method: 'POST',
    token: regA.json.token,
    body: {
      upserts: [{
        id: 'tx-alice-2',
        type: 'income',
        amount: 50000,
        date: '2026-12-01',
        category: 'Salary',
        description: 'Monthly Payroll'
      }],
      deleteIds: [txId]
    }
  });
  assert.equal(pushA2.status, 200);

  const deltaA = await req(`/api/sync/pull?since=${encodeURIComponent(t0)}`, { token: regA.json.token });
  assert.equal(deltaA.status, 200);
  assert.equal(deltaA.json.full, false);
  assert.equal(deltaA.json.upserted.length, 1);
  assert.equal(deltaA.json.upserted[0].id, 'tx-alice-2');
  assert.deepEqual(deltaA.json.deletedIds, [txId]);

  // 7. AI chat endpoint works on Alice's ledger
  const aiRes = await req('/api/ai/chat', {
    method: 'POST',
    token: regA.json.token,
    body: { question: 'What is my savings rate?', ym: '2026-12' }
  });
  assert.equal(aiRes.status, 200);
  assert.ok(aiRes.json.reply.includes('100.0%'));

  const hist = await req('/api/ai/history', { token: regA.json.token });
  assert.equal(hist.status, 200);
  assert.equal(hist.json.messages.length, 2);

  // 8. Profile password change + re-login
  const patchProf = await req('/api/auth/profile', {
    method: 'PATCH',
    token: regA.json.token,
    body: { displayName: 'Alice Updated', currentPassword: 'secret', newPassword: 'newsecret' }
  });
  assert.equal(patchProf.status, 200);
  assert.equal(patchProf.json.user.displayName, 'Alice Updated');

  const loginNew = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: 'newsecret' }
  });
  assert.equal(loginNew.status, 200);
  assert.ok(loginNew.json.token);

  // 9. Delete Bob's account
  const delB = await req('/api/auth/account', { method: 'DELETE', token: regB.json.token });
  assert.equal(delB.status, 200);
  const meB = await req('/api/auth/me', { token: regB.json.token });
  assert.equal(meB.status, 401);
});
