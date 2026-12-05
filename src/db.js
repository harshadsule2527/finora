import { createClient } from '@libsql/client';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

let _client = null;
let _schemaReady = false;

/**
 * Returns a singleton libSQL client.
 * Uses TURSO_DATABASE_URL in production (free Turso cloud SQLite)
 * or a local SQLite file (./data/finora.db) for zero-config development.
 */
export function getDb() {
  if (_client) return _client;
  let url = (
    process.env.TURSO_DATABASE_URL ||
    process.env.STORAGE_TURSO_DATABASE_URL ||
    process.env.LIBSQL_URL ||
    ''
  ).trim();
  if (!url) {
    if (process.env.VERCEL) {
      throw new Error('Turso URL not configured (expected TURSO_DATABASE_URL or STORAGE_TURSO_DATABASE_URL).');
    }
    url = `file:${resolve(process.cwd(), 'data', 'finora.db')}`;
  }
  if (url.startsWith('file:')) {
    const filePath = url.slice(5);
    mkdirSync(dirname(filePath), { recursive: true });
  }
  _client = createClient({
    url,
    authToken: (
      process.env.TURSO_AUTH_TOKEN ||
      process.env.STORAGE_TURSO_AUTH_TOKEN ||
      process.env.LIBSQL_AUTH_TOKEN ||
      ''
    ).trim() || undefined
  });
  return _client;
}

/**
 * Allows tests to swap in an isolated temporary database.
 */
export function resetDbForTest(customUrl) {
  if (_client) {
    try { _client.close(); } catch { }
  }
  _client = createClient({ url: customUrl });
  _schemaReady = false;
}

export function closeDb() {
  if (_client) {
    try { _client.close(); } catch { }
    _client = null;
    _schemaReady = false;
  }
}

/**
 * Ensures all tables and indexes exist (idempotent, runs once per cold start).
 * Includes AI-ready tables (ai_insights, ai_conversations) for upcoming AI features.
 */
export async function ensureSchema() {
  if (_schemaReady) return;
  const db = getDb();
  await db.batch([
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      avatar TEXT NOT NULL DEFAULT '✦',
      pass_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('income', 'expense', 'transfer')),
      amount REAL NOT NULL,
      tx_currency TEXT NOT NULL DEFAULT 'INR',
      date TEXT NOT NULL,
      category TEXT NOT NULL,
      account_id TEXT,
      to_account_id TEXT,
      description TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      splits_json TEXT,
      recurring INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tx_user_date ON transactions(user_id, date DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tx_user_updated ON transactions(user_id, updated_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ai_insights (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      period_ym TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS ai_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      meta_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`
  ], 'write');
  _schemaReady = true;
}

export function rowToTx(row) {
  let tags = [];
  let splits;
  try { tags = JSON.parse(row.tags_json || '[]'); } catch { tags = []; }
  try { splits = row.splits_json ? JSON.parse(row.splits_json) : undefined; } catch { splits = undefined; }
  return {
    id: row.id,
    type: row.type,
    amount: Number(row.amount),
    txCurrency: row.tx_currency || 'INR',
    date: row.date,
    category: row.category,
    accountId: row.account_id || undefined,
    toAccountId: row.to_account_id || undefined,
    description: row.description,
    tags: Array.isArray(tags) ? tags : [],
    splits: Array.isArray(splits) && splits.length ? splits : undefined,
    recurring: Boolean(row.recurring),
    notes: row.notes || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
