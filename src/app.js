import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSchema, getDb, rowToTx } from './db.js';
import { hashPassword, verifyPassword, signToken, verifyToken, normalizeUsername } from './auth.js';
import { aiParseEntry, aiAnswerQuestion, isAiConfigured } from './ai.js';

export const app = new Hono();

const __dirname = dirname(fileURLToPath(import.meta.url));
let cachedHtml = null;
function getIndexHtml() {
  if (!process.env.VERCEL || !cachedHtml) {
    const p1 = join(__dirname, 'ui.html');
    const p2 = join(process.cwd(), 'src', 'ui.html');
    cachedHtml = readFileSync(existsSync(p1) ? p1 : p2, 'utf8');
  }
  return cachedHtml;
}

app.get('/', (c) => {
  if (!process.env.VERCEL) c.header('Cache-Control', 'no-store');
  return c.html(getIndexHtml());
});
app.get('/favicon.ico', (c) => c.body(null, 204));

app.use('/api/*', async (c, next) => {
  await ensureSchema();
  await next();
});

function sanitizeUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatar: row.avatar || '✦',
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at
  };
}

function validDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function sanitizeTx(r) {
  if (!r || typeof r !== 'object') return null;
  const id = String(r.id || '').trim() || randomUUID();
  const type = r.type;
  const amount = Math.round(Number(r.amount) * 100) / 100;
  const date = r.date;
  const category = String(r.category || '').trim();
  const description = String(r.description || '').trim();
  if (!['income', 'expense', 'transfer'].includes(type)) return null;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (!validDateStr(date) || !category || !description) return null;

  const tags = Array.isArray(r.tags)
    ? [...new Set(r.tags.map(t => String(t).replace(/^#+/, '').trim().toLowerCase()).filter(Boolean))]
    : [];
  const splits = Array.isArray(r.splits) && r.splits.length
    ? r.splits
        .filter(s => s && typeof s.category === 'string' && Number(s.amount) > 0)
        .map(s => ({ category: s.category.trim(), amount: Math.round(Number(s.amount) * 100) / 100 }))
    : null;

  return {
    id,
    type,
    amount,
    txCurrency: String(r.txCurrency || 'INR').slice(0, 6),
    date,
    category: category.slice(0, 64),
    accountId: r.accountId ? String(r.accountId).slice(0, 64) : null,
    toAccountId: r.toAccountId ? String(r.toAccountId).slice(0, 64) : null,
    description: description.slice(0, 140),
    tagsJson: JSON.stringify(tags),
    splitsJson: splits && splits.length ? JSON.stringify(splits) : null,
    recurring: r.recurring ? 1 : 0,
    notes: String(r.notes || '').slice(0, 500),
    createdAt: r.createdAt || new Date().toISOString(),
    updatedAt: r.updatedAt || new Date().toISOString()
  };
}

async function requireAuth(c, next) {
  const authHeader = c.req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const payload = verifyToken(token);
  if (!payload?.sub) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const db = getDb();
  const res = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [payload.sub] });
  if (!res.rows.length) {
    return c.json({ error: 'Account not found' }, 401);
  }
  c.set('user', res.rows[0]);
  await next();
}

app.onError((err, c) => {
  console.error('[Finora API Error]', err);
  if (c.req.path.startsWith('/api/')) {
    return c.json({ ok: false, error: err?.message || 'Internal server error' }, 500);
  }
  return c.text('Internal Server Error', 500);
});

app.get('/api/health', async (c) => {
  const tursoConfigured = Boolean(
    process.env.TURSO_DATABASE_URL ||
    process.env.STORAGE_TURSO_DATABASE_URL ||
    process.env.LIBSQL_URL
  );
  try {
    const db = getDb();
    await db.execute('SELECT 1');
    return c.json({
      ok: true,
      db: 'connected',
      tursoConfigured,
      jwtConfigured: Boolean(process.env.JWT_SECRET),
      aiConfigured: isAiConfigured(),
      time: new Date().toISOString()
    });
  } catch (err) {
    return c.json({
      ok: false,
      db: 'error',
      tursoConfigured,
      jwtConfigured: Boolean(process.env.JWT_SECRET),
      error: err?.message || 'Database connection failed'
    }, 500);
  }
});

/* ---------- Authentication ---------- */
app.post('/api/auth/register', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const displayName = String(body.displayName || '').trim().slice(0, 40);
  const username = normalizeUsername(body.username).slice(0, 32);
  const password = String(body.password || '');
  const avatar = String(body.avatar || '✦').slice(0, 8) || '✦';

  if (!displayName) return c.json({ error: 'Display name is required.' }, 400);
  if (username.length < 2) return c.json({ error: 'Username must be at least 2 letters or numbers.' }, 400);
  if (password.length < 4) return c.json({ error: 'Password must be at least 4 characters.' }, 400);

  const db = getDb();
  const existing = await db.execute({ sql: 'SELECT id FROM users WHERE username = ?', args: [username] });
  if (existing.rows.length) {
    return c.json({ error: `Username "@${username}" is already taken.` }, 409);
  }

  const userId = randomUUID();
  const now = new Date().toISOString();
  const { salt, passHash } = await hashPassword(password);

  const stmts = [
    {
      sql: `INSERT INTO users (id, username, display_name, avatar, pass_hash, salt, created_at, last_login_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [userId, username, displayName, avatar, passHash, salt, now, now]
    }
  ];

  if (body.settings && typeof body.settings === 'object') {
    stmts.push({
      sql: `INSERT INTO user_settings (user_id, settings_json, updated_at) VALUES (?, ?, ?)`,
      args: [userId, JSON.stringify(body.settings), now]
    });
  }

  if (Array.isArray(body.records)) {
    for (const raw of body.records) {
      const tx = sanitizeTx(raw);
      if (!tx) continue;
      stmts.push({
        sql: `INSERT OR REPLACE INTO transactions
              (id, user_id, type, amount, tx_currency, date, category, account_id, to_account_id,
               description, tags_json, splits_json, recurring, notes, created_at, updated_at, deleted_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        args: [
          tx.id, userId, tx.type, tx.amount, tx.txCurrency, tx.date, tx.category,
          tx.accountId, tx.toAccountId, tx.description, tx.tagsJson, tx.splitsJson,
          tx.recurring, tx.notes, tx.createdAt, tx.updatedAt
        ]
      });
    }
  }

  await db.batch(stmts, 'write');
  const userRow = {
    id: userId, username, display_name: displayName, avatar, created_at: now, last_login_at: now
  };
  const token = signToken({ sub: userId, username });
  return c.json({ token, user: sanitizeUser(userRow) }, 201);
});

app.post('/api/auth/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const username = normalizeUsername(body.username);
  const password = String(body.password || '');

  if (!username || !password) {
    return c.json({ error: 'Username and password are required.' }, 400);
  }

  const db = getDb();
  const res = await db.execute({ sql: 'SELECT * FROM users WHERE username = ?', args: [username] });
  if (!res.rows.length) {
    return c.json({ error: 'Invalid username or password.' }, 401);
  }

  const user = res.rows[0];
  const ok = await verifyPassword(password, user.salt, user.pass_hash);
  if (!ok) {
    return c.json({ error: 'Invalid username or password.' }, 401);
  }

  const now = new Date().toISOString();
  await db.execute({ sql: 'UPDATE users SET last_login_at = ? WHERE id = ?', args: [now, user.id] });
  user.last_login_at = now;

  const token = signToken({ sub: user.id, username: user.username });
  return c.json({ token, user: sanitizeUser(user) });
});

app.post('/api/auth/demo', async (c) => {
  const db = getDb();
  const res = await db.execute({ sql: 'SELECT * FROM users WHERE username = ?', args: ['demo'] });
  let user = res.rows[0];
  let isNew = false;

  if (!user) {
    isNew = true;
    const id = randomUUID();
    const now = new Date().toISOString();
    const { salt, passHash } = await hashPassword('demo');
    await db.execute({
      sql: `INSERT INTO users (id, username, display_name, avatar, pass_hash, salt, created_at, last_login_at)
            VALUES (?, 'demo', 'Demo User', '✦', ?, ?, ?, ?)`,
      args: [id, passHash, salt, now, now]
    });
    user = { id, username: 'demo', display_name: 'Demo User', avatar: '✦', created_at: now, last_login_at: now };
  }

  const token = signToken({ sub: user.id, username: user.username });
  return c.json({ token, user: sanitizeUser(user), isNew });
});

app.get('/api/auth/me', requireAuth, async (c) => {
  return c.json({ user: sanitizeUser(c.get('user')) });
});

app.patch('/api/auth/profile', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const displayName = String(body.displayName || user.display_name).trim().slice(0, 40);
  const avatar = String(body.avatar || user.avatar || '✦').slice(0, 8) || '✦';
  if (!displayName) return c.json({ error: 'Display name cannot be empty.' }, 400);

  const db = getDb();
  if (body.newPassword) {
    const newPass = String(body.newPassword);
    const curPass = String(body.currentPassword || '');
    if (newPass.length < 4) return c.json({ error: 'New password must be at least 4 characters.' }, 400);
    const valid = await verifyPassword(curPass, user.salt, user.pass_hash);
    if (!valid) return c.json({ error: 'Current password is incorrect.' }, 403);
    const { salt, passHash } = await hashPassword(newPass);
    await db.execute({
      sql: 'UPDATE users SET display_name = ?, avatar = ?, pass_hash = ?, salt = ? WHERE id = ?',
      args: [displayName, avatar, passHash, salt, user.id]
    });
  } else {
    await db.execute({
      sql: 'UPDATE users SET display_name = ?, avatar = ? WHERE id = ?',
      args: [displayName, avatar, user.id]
    });
  }

  const updated = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [user.id] });
  return c.json({ user: sanitizeUser(updated.rows[0]) });
});

app.delete('/api/auth/account', requireAuth, async (c) => {
  const user = c.get('user');
  const db = getDb();
  await db.batch([
    { sql: 'DELETE FROM ai_messages WHERE user_id = ?', args: [user.id] },
    { sql: 'DELETE FROM ai_insights WHERE user_id = ?', args: [user.id] },
    { sql: 'DELETE FROM transactions WHERE user_id = ?', args: [user.id] },
    { sql: 'DELETE FROM user_settings WHERE user_id = ?', args: [user.id] },
    { sql: 'DELETE FROM users WHERE id = ?', args: [user.id] }
  ], 'write');
  return c.json({ ok: true });
});

/* ---------- High-Speed Sync & Transactions ---------- */
app.get('/api/sync/pull', requireAuth, async (c) => {
  const user = c.get('user');
  const since = c.req.query('since');
  const db = getDb();
  const serverTime = new Date().toISOString();

  const setRes = await db.execute({
    sql: 'SELECT settings_json, updated_at FROM user_settings WHERE user_id = ?',
    args: [user.id]
  });
  let settings = null;
  if (setRes.rows.length) {
    try { settings = JSON.parse(setRes.rows[0].settings_json); } catch { settings = null; }
  }

  if (since) {
    const upRes = await db.execute({
      sql: `SELECT * FROM transactions WHERE user_id = ? AND updated_at > ? AND deleted_at IS NULL ORDER BY date DESC`,
      args: [user.id, since]
    });
    const delRes = await db.execute({
      sql: `SELECT id FROM transactions WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at > ?`,
      args: [user.id, since]
    });
    return c.json({
      full: false,
      serverTime,
      settings,
      upserted: upRes.rows.map(rowToTx),
      deletedIds: delRes.rows.map(r => r.id)
    });
  }

  const txRes = await db.execute({
    sql: `SELECT * FROM transactions WHERE user_id = ? AND deleted_at IS NULL ORDER BY date DESC, created_at DESC`,
    args: [user.id]
  });
  return c.json({
    full: true,
    serverTime,
    settings,
    records: txRes.rows.map(rowToTx)
  });
});

app.post('/api/sync/push', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const db = getDb();
  const now = new Date().toISOString();
  const stmts = [];

  if (body.replaceAll && Array.isArray(body.records)) {
    stmts.push({
      sql: 'UPDATE transactions SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL',
      args: [now, user.id]
    });
    for (const raw of body.records) {
      const tx = sanitizeTx(raw);
      if (!tx) continue;
      stmts.push({
        sql: `INSERT INTO transactions
              (id, user_id, type, amount, tx_currency, date, category, account_id, to_account_id,
               description, tags_json, splits_json, recurring, notes, created_at, updated_at, deleted_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
              ON CONFLICT(id) DO UPDATE SET
                type = excluded.type,
                amount = excluded.amount,
                tx_currency = excluded.tx_currency,
                date = excluded.date,
                category = excluded.category,
                account_id = excluded.account_id,
                to_account_id = excluded.to_account_id,
                description = excluded.description,
                tags_json = excluded.tags_json,
                splits_json = excluded.splits_json,
                recurring = excluded.recurring,
                notes = excluded.notes,
                updated_at = excluded.updated_at,
                deleted_at = NULL
              WHERE transactions.user_id = excluded.user_id`,
        args: [
          tx.id, user.id, tx.type, tx.amount, tx.txCurrency, tx.date, tx.category,
          tx.accountId, tx.toAccountId, tx.description, tx.tagsJson, tx.splitsJson,
          tx.recurring, tx.notes, tx.createdAt, now
        ]
      });
    }
  } else {
    if (Array.isArray(body.upserts)) {
      for (const raw of body.upserts) {
        const tx = sanitizeTx(raw);
        if (!tx) continue;
        stmts.push({
          sql: `INSERT INTO transactions
                (id, user_id, type, amount, tx_currency, date, category, account_id, to_account_id,
                 description, tags_json, splits_json, recurring, notes, created_at, updated_at, deleted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                ON CONFLICT(id) DO UPDATE SET
                  type = excluded.type,
                  amount = excluded.amount,
                  tx_currency = excluded.tx_currency,
                  date = excluded.date,
                  category = excluded.category,
                  account_id = excluded.account_id,
                  to_account_id = excluded.to_account_id,
                  description = excluded.description,
                  tags_json = excluded.tags_json,
                  splits_json = excluded.splits_json,
                  recurring = excluded.recurring,
                  notes = excluded.notes,
                  updated_at = excluded.updated_at,
                  deleted_at = NULL
                WHERE transactions.user_id = excluded.user_id`,
          args: [
            tx.id, user.id, tx.type, tx.amount, tx.txCurrency, tx.date, tx.category,
            tx.accountId, tx.toAccountId, tx.description, tx.tagsJson, tx.splitsJson,
            tx.recurring, tx.notes, tx.createdAt, now
          ]
        });
      }
    }

    if (Array.isArray(body.deleteIds)) {
      for (const id of body.deleteIds) {
        if (typeof id !== 'string' || !id) continue;
        stmts.push({
          sql: 'UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?',
          args: [now, now, id, user.id]
        });
      }
    }
  }

  if (body.settings && typeof body.settings === 'object') {
    stmts.push({
      sql: `INSERT INTO user_settings (user_id, settings_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      args: [user.id, JSON.stringify(body.settings), now]
    });
  }

  if (stmts.length) {
    await db.batch(stmts, 'write');
  }

  return c.json({ ok: true, serverTime: now, ops: stmts.length });
});

/* ---------- AI-Ready Endpoints ---------- */
app.get('/api/ai/status', requireAuth, (c) => {
  return c.json({ llmEnabled: isAiConfigured() });
});

app.post('/api/ai/parse', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const text = String(body.text || '').trim();
  if (!text) return c.json({ error: 'Text is required.' }, 400);
  try {
    const result = await aiParseEntry({
      text,
      currency: body.currency || 'INR',
      categories: Array.isArray(body.categories) ? body.categories : [],
      accounts: Array.isArray(body.accounts) ? body.accounts : [],
      today: body.today || new Date().toISOString().slice(0, 10)
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err.message }, 502);
  }
});

app.post('/api/ai/chat', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const question = String(body.question || '').trim().slice(0, 500);
  const ym = /^\d{4}-\d{2}$/.test(body.ym) ? body.ym : new Date().toISOString().slice(0, 7);
  if (!question) return c.json({ error: 'Question is required.' }, 400);

  const db = getDb();
  const setRes = await db.execute({ sql: 'SELECT settings_json FROM user_settings WHERE user_id = ?', args: [user.id] });
  let currency = 'INR';
  if (setRes.rows.length) {
    try { currency = JSON.parse(setRes.rows[0].settings_json)?.currency || 'INR'; } catch { }
  }

  const txRes = await db.execute({
    sql: `SELECT type, amount, tx_currency, date, category, description, recurring
          FROM transactions
          WHERE user_id = ? AND deleted_at IS NULL AND date LIKE ?
          ORDER BY date DESC`,
    args: [user.id, `${ym}%`]
  });

  let income = 0;
  let expense = 0;
  let recurringMonthly = 0;
  const catMap = {};
  for (const r of txRes.rows) {
    const amt = Number(r.amount) || 0;
    if (r.type === 'income') income += amt;
    else if (r.type === 'expense') {
      expense += amt;
      catMap[r.category] = (catMap[r.category] || 0) + amt;
      if (r.recurring) recurringMonthly += amt;
    }
  }
  const topCategories = Object.entries(catMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([category, amount]) => ({ category, amount: Math.round(amount * 100) / 100 }));

  const context = {
    ym,
    currency,
    income: Math.round(income * 100) / 100,
    expense: Math.round(expense * 100) / 100,
    net: Math.round((income - expense) * 100) / 100,
    savingsRate: income > 0 ? ((income - expense) / income) * 100 : null,
    txCount: txRes.rows.length,
    recurringMonthly: Math.round(recurringMonthly * 100) / 100,
    topCategories,
    sample: txRes.rows.slice(0, 15).map(r => ({
      d: r.date, t: r.type, a: r.amount, c: r.category, desc: r.description
    }))
  };

  try {
    const ans = await aiAnswerQuestion({ question, context });
    const now = new Date().toISOString();
    await db.batch([
      {
        sql: `INSERT INTO ai_messages (id, user_id, role, content, meta_json, created_at) VALUES (?, ?, 'user', ?, ?, ?)`,
        args: [randomUUID(), user.id, question, JSON.stringify({ ym }), now]
      },
      {
        sql: `INSERT INTO ai_messages (id, user_id, role, content, meta_json, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)`,
        args: [randomUUID(), user.id, ans.reply, JSON.stringify({ provider: ans.provider, ym }), now]
      }
    ], 'write');
    return c.json(ans);
  } catch (err) {
    return c.json({ error: err.message }, 502);
  }
});

app.get('/api/ai/history', requireAuth, async (c) => {
  const user = c.get('user');
  const db = getDb();
  const res = await db.execute({
    sql: `SELECT id, role, content, meta_json, created_at FROM ai_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`,
    args: [user.id]
  });
  return c.json({ messages: [...res.rows].reverse() });
});

export default app;
