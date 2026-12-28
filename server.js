const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const qrcode = require('qrcode-generator');
const path = require('path');
const fs = require('fs');
const os = require('os');

require('dotenv').config();

const app = express();
// Trust the first proxy hop (for example Netlify) so req.ip and rate limits use the real client address.
app.set('trust proxy', 1);
const server = http.createServer(app);
// On Netlify, set CLIENT_URL to the site address (for example https://stakearena.netlify.app).
// When CLIENT_URL is not set, allow same-origin use on any host (local, Netlify preview, custom domain).
const SOCKET_ORIGINS = String(process.env.CLIENT_URL || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const io = new Server(server, { cors: { origin: SOCKET_ORIGINS.length > 0 ? SOCKET_ORIGINS : true } });

// The login token secret must be set. A weak or empty secret lets anyone make a fake login.
const JWT_SECRET = String(process.env.JWT_SECRET || '');
if (JWT_SECRET.length < 32) {
  console.error('JWT_SECRET is missing or too short. Set a random JWT_SECRET of at least 32 characters in .env. On Netlify, add JWT_SECRET in Site configuration > Environment variables (scope: Functions), then redeploy.');
  process.exit(1);
}

// Check that the rest of the settings look sane. Missing values only warn, they do not stop the server.
function checkEnv() {
  const checks = [
    { name: 'CLIENT_URL', needed: 'recommended for CORS and mobile-money redirect URLs', test: (v) => v.length > 0 },
    { name: 'ADMIN_KEY', needed: 'needed for the support admin page', test: (v) => v.length >= 8 },
  ];
  for (const c of checks) {
    const v = String(process.env[c.name] || '').trim();
    if (!c.test(v)) console.warn(`[env] ${c.name} is missing or weak - ${c.needed}.`);
  }
  const flw = String(process.env.FLW_SECRET_KEY || '').trim();
  if (!flw) console.warn('[env] FLW_SECRET_KEY is empty - mobile money is off.');
  const mava = String(process.env.MAVA_API_KEY || '').trim();
  if (!mava) console.warn('[env] MAVA_API_KEY is empty - crypto payments are off.');
}
checkEnv();

// Folder with index.html and the other page files.
// Local use: the folder of server.js. Netlify Server bundle: the bundle root, two folders above netlify/server.
function findStaticRoot() {
  for (const dir of [__dirname, path.resolve(__dirname, '..', '..')]) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return __dirname;
}
const STATIC_ROOT = findStaticRoot();
const PUBLIC_DIR = path.join(STATIC_ROOT, 'public');

// Database file. Use DB_PATH when set. Otherwise use the code folder if it can be written,
// and the temp folder when it cannot (for example on Netlify, where the code folder is read-only).
// The temp folder is cleared when the server stops.
function pickDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  try {
    fs.accessSync(__dirname, fs.constants.W_OK);
    return path.join(__dirname, 'stakearena.db');
  } catch (e) {
    return path.join(os.tmpdir(), 'stakearena.db');
  }
}
const DB_PATH = pickDbPath();
const db = new sqlite3(DB_PATH);
console.log(`Database file: ${DB_PATH}${DB_PATH.startsWith(os.tmpdir()) ? ' (temporary, cleared when the server stops)' : ''}`);

// Migration: add missing columns to an existing users table. A new database starts empty.
const cols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (cols.length > 0) {
  if (!cols.includes('avatar')) db.exec("ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT '😀'");
  if (!cols.includes('avatar_color')) db.exec("ALTER TABLE users ADD COLUMN avatar_color TEXT DEFAULT '#f7c948'");
  if (!cols.includes('last_login')) db.exec('ALTER TABLE users ADD COLUMN last_login INTEGER DEFAULT 0');
  if (!cols.includes('login_streak')) db.exec('ALTER TABLE users ADD COLUMN login_streak INTEGER DEFAULT 0');
  if (!cols.includes('referral_code')) db.exec('ALTER TABLE users ADD COLUMN referral_code TEXT');
  if (!cols.includes('referred_by')) db.exec('ALTER TABLE users ADD COLUMN referred_by TEXT');
  if (!cols.includes('total_wins')) db.exec('ALTER TABLE users ADD COLUMN total_wins INTEGER DEFAULT 0');
  if (!cols.includes('total_games')) db.exec('ALTER TABLE users ADD COLUMN total_games INTEGER DEFAULT 0');
  if (!cols.includes('elo_rating')) db.exec('ALTER TABLE users ADD COLUMN elo_rating INTEGER DEFAULT 1000');
}

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE,
    password_hash TEXT,
    firebase_uid TEXT,
    avatar TEXT DEFAULT '😀',
    avatar_color TEXT DEFAULT '#f7c948',
    main_balance INTEGER DEFAULT 1000,
    stake_balance INTEGER DEFAULT 0,
    last_login INTEGER DEFAULT 0,
    login_streak INTEGER DEFAULT 0,
    referral_code TEXT,
    referred_by TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    is_admin INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    type TEXT,
    amount INTEGER,
    description TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS challenges (
    id TEXT PRIMARY KEY,
    from_id TEXT,
    to_id TEXT,
    game TEXT,
    stake INTEGER,
    status TEXT,
    room_code TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    game TEXT,
    from_id TEXT,
    to_id TEXT,
    stake INTEGER,
    status TEXT,
    turn INTEGER DEFAULT 0,
    winner TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
  CREATE TABLE IF NOT EXISTS game_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    game_id TEXT,
    game TEXT,
    result TEXT,
    stake INTEGER,
    opponent TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS friends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    friend_id TEXT,
    status TEXT DEFAULT 'pending',
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(user_id, friend_id)
  );
  CREATE TABLE IF NOT EXISTS achievements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    achievement_key TEXT,
    unlocked_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(user_id, achievement_key)
  );
  CREATE TABLE IF NOT EXISTS private_rooms (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE,
    host_id TEXT,
    game TEXT,
    stake INTEGER,
    password TEXT,
    status TEXT DEFAULT 'waiting',
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
  CREATE TABLE IF NOT EXISTS single_games (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    game TEXT,
    stake INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    dice_json TEXT,
    players INTEGER DEFAULT 2,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS referral_codes (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    code TEXT UNIQUE,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    uses INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS referral_bonuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_id TEXT,
    referee_id TEXT,
    amount INTEGER DEFAULT 25,
    claimed INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
  CREATE TABLE IF NOT EXISTS tournaments (
    id TEXT PRIMARY KEY,
    name TEXT,
    game TEXT,
    entry_fee INTEGER,
    max_players INTEGER,
    status TEXT DEFAULT 'open',
    prize_pool INTEGER DEFAULT 0,
    winner_id TEXT,
    created_by TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    starts_at INTEGER,
    ends_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS tournament_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT,
    user_id TEXT,
    score INTEGER DEFAULT 0,
    games_played INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(tournament_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS daily_challenges (
    id TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    target INTEGER,
    reward INTEGER,
    game TEXT,
    challenge_type TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    expires_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS user_challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    challenge_id TEXT,
    progress INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    claimed INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(user_id, challenge_id)
  );
`);

// Migration: rebuild newer tables when they lack a UNIQUE constraint or a clean created_at default
function fixNewTable(tableName, createSql, columns, isFixed) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  if (!row || isFixed(row.sql)) return;
  // Copy only columns that exist in the old table; newer columns start as NULL
  const existing = db.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name);
  const tmp = tableName + '_fix';
  const colList = columns.join(', ');
  const selectList = columns.map(c => {
    const has = existing.includes(c);
    if (c === 'created_at') {
      return has
        ? "COALESCE(created_at, CAST(strftime('%s','now') AS INTEGER))"
        : "CAST(strftime('%s','now') AS INTEGER)";
    }
    return has ? c : `NULL AS ${c}`;
  }).join(', ');
  db.transaction(() => {
    db.exec(createSql.replace(tableName, tmp));
    db.exec(`INSERT OR IGNORE INTO ${tmp} (${colList}) SELECT ${selectList} FROM ${tableName}`);
    db.exec(`DROP TABLE ${tableName}`);
    db.exec(`ALTER TABLE ${tmp} RENAME TO ${tableName}`);
  })();
}
const hasCleanDate = sql => /strftime\('%s'/.test(sql);
fixNewTable('tournaments', `CREATE TABLE tournaments (
    id TEXT PRIMARY KEY,
    name TEXT,
    game TEXT,
    entry_fee INTEGER,
    max_players INTEGER,
    status TEXT DEFAULT 'open',
    prize_pool INTEGER DEFAULT 0,
    winner_id TEXT,
    created_by TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    starts_at INTEGER,
    ends_at INTEGER
  );`, ['id', 'name', 'game', 'entry_fee', 'max_players', 'status', 'prize_pool', 'winner_id', 'created_by', 'created_at', 'starts_at', 'ends_at'], hasCleanDate);
fixNewTable('tournament_entries', `CREATE TABLE tournament_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT,
    user_id TEXT,
    score INTEGER DEFAULT 0,
    games_played INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(tournament_id, user_id)
  );`, ['id', 'tournament_id', 'user_id', 'score', 'games_played', 'created_at'], sql => /UNIQUE/i.test(sql) && hasCleanDate(sql));
fixNewTable('daily_challenges', `CREATE TABLE daily_challenges (
    id TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    target INTEGER,
    reward INTEGER,
    game TEXT,
    challenge_type TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    expires_at INTEGER
  );`, ['id', 'title', 'description', 'target', 'reward', 'game', 'challenge_type', 'created_at', 'expires_at'], hasCleanDate);
fixNewTable('user_challenges', `CREATE TABLE user_challenges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    challenge_id TEXT,
    progress INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    claimed INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(user_id, challenge_id)
  );`, ['id', 'user_id', 'challenge_id', 'progress', 'completed', 'claimed', 'created_at'], sql => /UNIQUE/i.test(sql) && hasCleanDate(sql));

// Migration: remember who created each tournament
const tournamentCols = db.prepare('PRAGMA table_info(tournaments)').all().map(c => c.name);
if (!tournamentCols.includes('created_by')) db.exec('ALTER TABLE tournaments ADD COLUMN created_by TEXT');

// Migration: add dice_json column to single_games if missing
const singleGameCols = db.prepare('PRAGMA table_info(single_games)').all().map(c => c.name);
if (!singleGameCols.includes('dice_json')) db.exec('ALTER TABLE single_games ADD COLUMN dice_json TEXT');
if (!singleGameCols.includes('players')) db.exec('ALTER TABLE single_games ADD COLUMN players INTEGER DEFAULT 2');

// Migration: two-factor authentication (TOTP) columns on users
const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
if (!userCols.includes('totp_secret')) db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
if (!userCols.includes('totp_enabled')) db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER DEFAULT 0');
if (!userCols.includes('totp_last_step')) db.exec('ALTER TABLE users ADD COLUMN totp_last_step INTEGER DEFAULT 0');
  if (!userCols.includes('totp_waived')) db.exec('ALTER TABLE users ADD COLUMN totp_waived INTEGER DEFAULT 0');
  if (!userCols.includes('is_admin')) db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0');
  if (!userCols.includes('firebase_uid')) db.exec('ALTER TABLE users ADD COLUMN firebase_uid TEXT');
// Migration: rename old 'loss' transactions to 'stake_loss' so they count toward the daily loss limit.
db.prepare("UPDATE transactions SET type = 'stake_loss' WHERE type = 'loss'").run();
// Migration: responsible gaming limits
if (!userCols.includes('daily_loss_limit')) db.exec('ALTER TABLE users ADD COLUMN daily_loss_limit INTEGER DEFAULT 0');
if (!userCols.includes('first_deposit_bonus_claimed')) db.exec('ALTER TABLE users ADD COLUMN first_deposit_bonus_claimed INTEGER DEFAULT 0');
if (!userCols.includes('self_excluded')) db.exec('ALTER TABLE users ADD COLUMN self_excluded INTEGER DEFAULT 0');
if (!userCols.includes('self_excluded_until')) db.exec('ALTER TABLE users ADD COLUMN self_excluded_until INTEGER DEFAULT 0');

db.exec(`CREATE TABLE IF NOT EXISTS two_factor_backup_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
)`);

// Mobile Money Uganda: deposits and withdrawals through Flutterwave
db.exec(`
  CREATE TABLE IF NOT EXISTS mobile_money_deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    tx_ref TEXT NOT NULL UNIQUE,
    coins INTEGER NOT NULL,
    amount_ugx INTEGER NOT NULL,
    phone TEXT NOT NULL,
    network TEXT NOT NULL,
    status TEXT DEFAULT 'new',
    flw_id TEXT,
    reason TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    paid_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS mobile_money_withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    coins INTEGER NOT NULL,
    fee_coins INTEGER NOT NULL,
    net_coins INTEGER NOT NULL,
    amount_ugx INTEGER NOT NULL,
    phone TEXT NOT NULL,
    network TEXT NOT NULL,
    backup_code_hash TEXT,
    status TEXT DEFAULT 'new',
    flw_id TEXT,
    reason TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    updated_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);

// Mobile Money: allow some users to use a phone number that many accounts use.
const depCols = db.prepare('PRAGMA table_info(mobile_money_deposits)').all().map((c) => c.name);
if (!depCols.includes('checked_at')) db.exec('ALTER TABLE mobile_money_deposits ADD COLUMN checked_at INTEGER');
db.exec(`CREATE TABLE IF NOT EXISTS mobile_money_phone_allow (
  phone TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  PRIMARY KEY (phone, user_id)
)`);

// Track processed webhook IDs to prevent double-crediting.
db.exec(`
  CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id TEXT PRIMARY KEY,
    event_type TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);
// Migration: older databases created this table with an 'id' column instead of 'event_id'.
try { db.prepare('SELECT event_id FROM processed_webhooks LIMIT 1').get(); }
catch (e) { db.exec('DROP TABLE IF EXISTS processed_webhooks; CREATE TABLE processed_webhooks (event_id TEXT PRIMARY KEY, event_type TEXT, created_at INTEGER DEFAULT (CAST(strftime("%s","now") AS INTEGER)))'); }

// Crypto (USDT) deposits and withdrawals via Mavapay.
db.exec(`
  CREATE TABLE IF NOT EXISTS crypto_deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    address TEXT NOT NULL,
    network TEXT NOT NULL,
    reference TEXT NOT NULL,
    coins INTEGER NOT NULL,
    usdt_amount REAL NOT NULL,
    status TEXT DEFAULT 'pending',
    tx_id TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS crypto_withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    address TEXT NOT NULL,
    network TEXT NOT NULL,
    reference TEXT NOT NULL,
    coins INTEGER NOT NULL,
    usdt_amount REAL NOT NULL,
    status TEXT DEFAULT 'pending',
    tx_id TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    updated_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);
// Indexes for the background check and history queries.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_mm_deposits_status_created ON mobile_money_deposits(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_mm_deposits_user ON mobile_money_deposits(user_id);
  CREATE INDEX IF NOT EXISTS idx_mm_withdrawals_status_created ON mobile_money_withdrawals(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_mm_withdrawals_user ON mobile_money_withdrawals(user_id);
`);
// One user account per Firebase account.
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase_uid ON users(firebase_uid)');

// Webhook dedupe: stop the same Flutterwave event from being handled twice.
db.exec(`
  CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id TEXT PRIMARY KEY,
    event_type TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);

// Chat reports for moderation.
db.exec(`
  CREATE TABLE IF NOT EXISTS chat_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id TEXT,
    reported_user TEXT,
    game_id TEXT,
    message TEXT,
    reason TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);

// Admin audit log: who did what and when.
db.exec(`
  CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    details TEXT,
    ip TEXT,
    created_at INTEGER DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  );
`);

function logAdmin(action, details, req) {
  try {
    db.prepare('INSERT INTO admin_audit (action, details, ip) VALUES (?, ?, ?)').run(
      String(action || '').slice(0, 64),
      details ? String(details).slice(0, 500) : null,
      req ? clientIp(req) : null
    );
  } catch (e) { /* never block */ }
}

// Helper: get user from DB
function getUser(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

// Helper: add transaction
function addTransaction(userId, type, amount, description) {
  const stmt = db.prepare(
    'INSERT INTO transactions (user_id, type, amount, description) VALUES (?, ?, ?, ?)'
  );
  stmt.run(userId, type, amount, description);
}


// Helper: send a receipt to the user. Uses Resend if RESEND_API_KEY is set, else a webhook, else the log.
async function sendReceipt(user, subject, text) {
  try {
    console.log('[Receipt] ' + (user && user.username ? user.username : '?') + ' | ' + subject + ' | ' + text);
    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey) {
      const to = (user && user.email) ? user.email : null;
      if (to) {
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: process.env.RECEIPT_FROM || 'StakeArena <noreply@stakearena.app>', to, subject, text }),
        }).catch(() => {});
      }
      return;
    }
    const url = process.env.RECEIPT_WEBHOOK_URL;
    if (!url) return;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: user && user.username, subject, text }),
    }).catch(() => {});
  } catch (e) { /* never block */ }
}

// Helper: check responsible-gaming limits. Returns an error text or null.
function responsibleGamingError(user, amountCoins) {
  if (!user) return null;
  const now = Math.floor(Date.now() / 1000);
  if (user.self_excluded && (user.self_excluded_until || 0) > now) {
    return 'Your account is self-excluded until ' + new Date(user.self_excluded_until * 1000).toISOString().slice(0, 10) + '. You cannot play or withdraw now.';
  }
  const limit = Number(user.daily_loss_limit) || 0;
  if (limit > 0 && amountCoins > 0) {
    const since = now - 86400;
    const lost = db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM transactions WHERE user_id = ? AND type IN ('stake_loss','loss','withdrawal_request') AND created_at >= ?").get(user.id, since).t;
    if (Number(lost) + amountCoins > limit) {
      return 'This passes your daily loss limit of ' + limit + ' coins. You can lose ' + Math.max(0, limit - Number(lost)) + ' more coins today.';
    }
  }
  return null;
}

// Helper: check and unlock achievements
function checkAchievements(userId) {
  const user = getUser(userId);
  if (!user) return;
  const stats = {
    gamesPlayed: db.prepare('SELECT COUNT(*) as c FROM game_history WHERE user_id = ?').get(userId).c,
    gamesWon: db.prepare("SELECT COUNT(*) as c FROM game_history WHERE user_id = ? AND result = 'win'").get(userId).c,
    totalBalance: user.main_balance + user.stake_balance,
  };
  const achList = [
    { key: 'first_game', condition: stats.gamesPlayed >= 1 },
    { key: 'first_win', condition: stats.gamesWon >= 1 },
    { key: 'five_wins', condition: stats.gamesWon >= 5 },
    { key: 'ten_games', condition: stats.gamesPlayed >= 10 },
    { key: 'high_roller', condition: stats.totalBalance >= 2000 },
  ];
  for (const ach of achList) {
    if (ach.condition) {
      try {
        db.prepare('INSERT INTO achievements (user_id, achievement_key) VALUES (?, ?)').run(userId, ach.key);
      } catch (e) { /* already exists */ }
    }
  }
}

// Helper: update daily challenge progress after a finished game
// Only games that the server checked itself may change challenge progress
function updateChallengeProgress(userId, game, result, verified) {
  if (!verified) return;
  const now = Math.floor(Date.now() / 1000);
  const rows = db.prepare(`
    SELECT uc.id, uc.progress, c.target, c.challenge_type, c.game
    FROM user_challenges uc
    JOIN daily_challenges c ON c.id = uc.challenge_id
    WHERE uc.user_id = ? AND uc.claimed = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)
  `).all(userId, now);
  for (const r of rows) {
    if (r.game && r.game !== game) continue;
    if (r.challenge_type === 'wins' && result !== 'win') continue;
    const target = r.target || 1;
    const progress = Math.min((r.progress || 0) + 1, target);
    db.prepare('UPDATE user_challenges SET progress = ?, completed = ? WHERE id = ?')
      .run(progress, progress >= target ? 1 : 0, r.id);
  }
}

// Helper: update tournament entry score and settle the tournament when it is done
function updateTournamentProgress(userId, game, result, verified) {
  // Only games that the server checked itself may change tournament scores
  if (!verified) return;
  const entries = db.prepare(`
    SELECT e.id, e.tournament_id
    FROM tournament_entries e
    JOIN tournaments t ON t.id = e.tournament_id
    WHERE e.user_id = ? AND t.game = ? AND t.winner_id IS NULL AND t.status IN ('open', 'full')
  `).all(userId, game);
  for (const e of entries) {
    const inc = result === 'win' ? 1 : 0;
    db.prepare('UPDATE tournament_entries SET score = score + ?, games_played = games_played + 1 WHERE id = ?').run(inc, e.id);
  }
  for (const e of entries) settleTournament(e.tournament_id);
}

function settleTournament(tournamentId) {
  const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tournamentId);
  if (!t || t.winner_id || (t.status !== 'open' && t.status !== 'full')) return;
  const entries = db.prepare('SELECT * FROM tournament_entries WHERE tournament_id = ?').all(t.id);
  if (!entries.length) return;
  const now = Math.floor(Date.now() / 1000);
  const timeUp = t.ends_at && t.ends_at <= now;
  const allPlayed = entries.length >= (t.max_players || 2) && entries.every(e => e.games_played >= 1);
  if (!timeUp && !allPlayed) return;
  // Only a player with at least one counted game may win
  const eligible = entries.filter(e => e.games_played >= 1);
  if (!eligible.length) {
    // Nobody played a counted game: give every entry fee back
    db.transaction(() => {
      const upd = db.prepare("UPDATE tournaments SET status = 'refunded', prize_pool = 0 WHERE id = ? AND winner_id IS NULL AND status IN ('open', 'full')").run(t.id);
      if (upd.changes !== 1) return;
      const fee = t.entry_fee || 0;
      if (fee > 0) {
        for (const e of entries) {
          db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(fee, e.user_id);
          addTransaction(e.user_id, 'tournament_refund', fee, 'Tournament refund: ' + t.name);
        }
      }
    })();
    return;
  }
  const best = eligible.slice().sort((a, b) => (b.score - a.score) || (a.id - b.id))[0];
  db.prepare("UPDATE tournaments SET winner_id = ?, status = 'finished' WHERE id = ? AND winner_id IS NULL").run(best.user_id, t.id);
}

// Settle tournaments whose end time has passed, even when no game finishes
function settleDueTournaments() {
  try {
    const now = Math.floor(Date.now() / 1000);
    const rows = db.prepare("SELECT id FROM tournaments WHERE winner_id IS NULL AND status IN ('open', 'full') AND ends_at IS NOT NULL AND ends_at <= ?").all(now);
    for (const r of rows) settleTournament(r.id);
  } catch (err) {
    console.error('Tournament settle error:', err);
  }
}
settleDueTournaments();

// Today's daily challenges. Created once per UTC day, on startup and on the game tick.
const DAILY_CHALLENGES = [
  {
    title: 'Play 3 games',
    description: 'Finish 3 online games today. Solo games do not count.',
    target: 3,
    reward: 50,
    challengeType: 'games',
  },
  {
    title: 'Win 2 Ludo games',
    description: 'Win 2 online Ludo games today.',
    target: 2,
    reward: 75,
    game: 'ludo',
    challengeType: 'wins',
  },
  {
    title: 'Win 3 games',
    description: 'Win 3 online games today in any game.',
    target: 3,
    reward: 100,
    challengeType: 'wins',
  },
];

// Add any of today's challenges that are missing. Safe to call often.
function ensureDailyChallenges() {
  try {
    const now = Math.floor(Date.now() / 1000);
    // Challenges end at the next midnight UTC
    const endOfDay = (Math.floor(now / 86400) + 1) * 86400;
    const exists = db.prepare('SELECT 1 FROM daily_challenges WHERE title = ? AND expires_at = ?');
    const insert = db.prepare('INSERT INTO daily_challenges (id, title, description, target, reward, game, challenge_type, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    let added = 0;
    db.transaction(() => {
      for (const c of DAILY_CHALLENGES) {
        if (exists.get(c.title, endOfDay)) continue;
        const id = 'dc-' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        insert.run(id, c.title, c.description, c.target, c.reward, c.game || null, c.challengeType, endOfDay);
        added++;
      }
    })();
    if (added > 0) console.log('Added ' + added + ' daily challenges for today');
  } catch (err) {
    console.error('Daily challenge setup error:', err);
  }
}
ensureDailyChallenges();

// Helper: save a finished game for a player and update achievements
// verified is true only when the server checked the result itself
function recordGameResult(userId, game, result, stake, opponent, verified) {
  db.prepare('INSERT INTO game_history (user_id, game, result, stake, opponent) VALUES (?, ?, ?, ?, ?)').run(
    userId, game, result, stake, opponent
  );
  checkAchievements(userId);
  updateChallengeProgress(userId, game, result, verified === true);
  updateTournamentProgress(userId, game, result, verified === true);
}

// Wager limits and single-player game rules
const MIN_STAKE = Number(process.env.MIN_STAKE) || 10;
const MAX_STAKE = Number(process.env.MAX_STAKE) || 1000;
const SINGLE_GAME_TTL = (Number(process.env.SINGLE_GAME_TTL) || 3600) * 1000;
const SINGLE_GAME_CHECK_MS = Number(process.env.SINGLE_GAME_CHECK_MS) || 60000;
const GAME_LABELS = { matatu: 'Matatu', chess: 'Chess', ludo: 'Ludo' };

function userBalances(user) {
  return { main_balance: user.main_balance, stake_balance: user.stake_balance };
}

// Refund an active single-player session and close it
function refundSingleSession(session) {
  const upd = db.prepare("UPDATE single_games SET status = 'expired' WHERE id = ? AND status = 'active'").run(session.id);
  if (upd.changes === 1) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(session.stake, session.user_id);
}

// Refund staked single-player games that were left unfinished for too long
function expireStaleSingleGames() {
  const cutoff = Math.floor(Date.now() / 1000) - Math.floor(SINGLE_GAME_TTL / 1000);
  const rows = db.prepare("SELECT * FROM single_games WHERE status = 'active' AND created_at <= ?").all(cutoff);
  if (!rows.length) return;
  db.transaction(() => { for (const s of rows) refundSingleSession(s); })();
}
expireStaleSingleGames();
setInterval(expireStaleSingleGames, SINGLE_GAME_CHECK_MS);

// --- Auth Routes ---

// The caller address, used to limit repeated tries.
function clientIp(req) {
  return String((req && req.ip) || 'unknown');
}

app.post('/api/register', express.json(), async (req, res) => {
  const waitReg = moneyRateWait('register:' + clientIp(req), 20, 60 * 60 * 1000);
  if (waitReg) return res.status(429).json({ error: `Too many new accounts from this place. Please wait ${waitReg} seconds.` });
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }
  if (!/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3 to 24 letters, numbers, dots, dashes or underscores' });
  }
  if (password.length < 6 || password.length > 200) {
    return res.status(400).json({ error: 'Password must be 6 to 200 characters' });
  }
  try {
    const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(username);
    if (exists) return res.status(400).json({ error: 'That username is already taken' });
    const hashed = await bcrypt.hash(password, 10);
    const id = 'user-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    db.prepare('INSERT INTO users (id, username, password_hash, main_balance, stake_balance) VALUES (?, ?, ?, ?, ?)').run(
      id, username, hashed, 1000, 0
    );
    const token = jwt.sign({ id, username }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id, username, main_balance: 1000, stake_balance: 0, avatar: '😀', two_factor_enabled: false, two_factor_waived: false, daily_loss_limit: 0 } });
  } catch (err) {
    console.error('Register error:', err.message);
    res.status(500).json({ error: 'Could not create the account' });
  }
});

// --- Referral System ---

// Generate or get referral code for a user
app.get('/api/referral/code', (req, res) => {
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'No token' });
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  try {
    let row = db.prepare('SELECT code FROM referral_codes WHERE user_id = ?').get(decoded.id);
    if (!row) {
      const code = Math.random().toString(36).substr(2, 8).toUpperCase();
      db.prepare('INSERT INTO referral_codes (id, user_id, code) VALUES (?, ?, ?)').run('rc-' + decoded.id, decoded.id, code);
      db.prepare('UPDATE users SET referral_code = ? WHERE id = ?').run(code, decoded.id);
      row = { code };
    }
    res.json({ code: row.code });
  } catch (err) {
    console.error('Referral code error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Apply a referral code for the logged-in user
app.post('/api/referral/apply', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  const { code } = req.body || {};
  if (!code || typeof code !== 'string' || !code.trim()) return res.status(400).json({ error: 'Code required' });
  if (user.referred_by) return res.status(400).json({ error: 'Already referred' });
  const ref = db.prepare('SELECT * FROM referral_codes WHERE code = ?').get(code.trim().toUpperCase());
  if (!ref) return res.status(404).json({ error: 'Invalid referral code' });
  if (ref.user_id === userId) return res.status(400).json({ error: 'Cannot refer yourself' });
  db.prepare('UPDATE users SET referred_by = ? WHERE id = ?').run(ref.user_id, userId);
  db.prepare('INSERT INTO referral_bonuses (referrer_id, referee_id, amount) VALUES (?, ?, ?)').run(ref.user_id, userId, 25);
  db.prepare('UPDATE referral_codes SET uses = uses + 1 WHERE user_id = ?').run(ref.user_id);
  res.json({ success: true, bonus: 25 });
});

// Claim referral bonus for the logged-in user
app.post('/api/referral/claim', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  if (!user.referred_by) return res.status(400).json({ error: 'No referral to claim' });
  const bonus = db.prepare('SELECT * FROM referral_bonuses WHERE referee_id = ? AND claimed = 0').get(userId);
  if (!bonus) return res.status(400).json({ error: 'No unclaimed bonus' });
  const amount = bonus.amount;
  const done = db.transaction(() => {
    const upd = db.prepare('UPDATE referral_bonuses SET claimed = 1 WHERE id = ? AND claimed = 0').run(bonus.id);
    if (upd.changes !== 1) return false;
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(amount, userId);
    // Also reward the referrer
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(amount, user.referred_by);
    return true;
  })();
  if (!done) return res.status(400).json({ error: 'No unclaimed bonus' });
  res.json({ success: true, amount, user: userBalances(getUser(userId)) });
});

// Get referral stats
app.get('/api/referral/stats', (req, res) => {
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'No token' });
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  try {
    const userId = decoded.id;
    const code = db.prepare('SELECT code, uses FROM referral_codes WHERE user_id = ?').get(userId);
    const bonuses = db.prepare('SELECT COUNT(*) as count, SUM(amount) as total FROM referral_bonuses WHERE referrer_id = ?').get(userId);
    const unclaimed = db.prepare('SELECT amount FROM referral_bonuses WHERE referee_id = ? AND claimed = 0').get(userId);
    res.json({ code: code ? code.code : null, uses: code ? code.uses : 0, bonusCount: bonuses.count, totalBonus: bonuses.total || 0, unclaimedBonus: unclaimed ? unclaimed.amount : 0 });
  } catch (err) {
    console.error('Referral stats error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Firebase Authentication ---

let firebaseAuthInstance = null;
function firebaseAuth() {
  if (!firebaseAuthInstance) {
    const { initializeApp, getApps } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'stackarena-39c72' });
    firebaseAuthInstance = getAuth();
  }
  return firebaseAuthInstance;
}

function firebaseUsername(decoded) {
  let name = String(decoded.name || String(decoded.email || '').split('@')[0] || '')
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .slice(0, 24);
  if (!name) name = 'player';
  if (name.length < 3) name += 'player';
  return name;
}

function uniqueUsername(base) {
  let name = base;
  let n = 1;
  while (db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
    const suffix = String(n++);
    name = base.slice(0, 24 - suffix.length) + suffix;
  }
  return name;
}

function loginResponseFor(user) {
  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, {
    expiresIn: '7d',
  });
  // Daily bonus check
  const now = Date.now();
  const oneDay = 24 * 60 * 60 * 1000;
  let bonus = 0;
  let streak = user.login_streak || 0;
  if (now - (user.last_login || 0) > oneDay) {
    if (now - (user.last_login || 0) < 2 * oneDay) {
      streak++;
    } else {
      streak = 1;
    }
    bonus = 10 + (streak * 5);
    db.prepare('UPDATE users SET main_balance = main_balance + ?, last_login = ?, login_streak = ? WHERE id = ?').run(bonus, now, streak, user.id);
    addTransaction(user.id, 'daily_bonus', bonus, `Daily login bonus (day ${streak})`);
  } else {
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(now, user.id);
  }
  const updatedUser = getUser(user.id);
  return {
    token,
    user: {
      id: updatedUser.id,
      username: updatedUser.username,
      main_balance: updatedUser.main_balance,
      stake_balance: updatedUser.stake_balance,
      avatar: updatedUser.avatar,
      login_streak: updatedUser.login_streak,
      daily_bonus: bonus,
      two_factor_enabled: !!updatedUser.totp_enabled,
      two_factor_waived: !!updatedUser.totp_waived,
      daily_loss_limit: updatedUser.daily_loss_limit || 0,
    },
  };
}

app.post('/api/login', express.json(), async (req, res) => {
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) return res.status(400).json({ error: 'Wrong username or password' });
  const waitIp = moneyRateWait('login-ip:' + clientIp(req), 30, 15 * 60 * 1000);
  const waitUser = moneyRateWait('login-user:' + username.toLowerCase(), 10, 15 * 60 * 1000);
  if (waitIp || waitUser) return res.status(429).json({ error: `Too many login tries. Please wait ${waitIp || waitUser} seconds and try again.` });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !user.password_hash) return res.status(400).json({ error: 'Wrong username or password' });
  let valid = false;
  try { valid = await bcrypt.compare(password, user.password_hash); } catch (e) { valid = false; }
  if (!valid) return res.status(400).json({ error: 'Wrong username or password' });
  res.json(loginResponseFor(user));
});

app.post('/api/firebase-login', express.json(), async (req, res) => {
  const waitIp = moneyRateWait('firebase-login-ip:' + clientIp(req), 30, 15 * 60 * 1000);
  if (waitIp) return res.status(429).json({ error: `Too many login tries. Please wait ${waitIp} seconds and try again.` });
  const idToken = req.body && typeof req.body.idToken === 'string' ? req.body.idToken : '';
  if (!idToken) return res.status(400).json({ error: 'Sign-in failed. Please try again.' });
  let decoded;
  try {
    decoded = await firebaseAuth().verifyIdToken(idToken);
  } catch (err) {
    return res.status(401).json({ error: 'Sign-in failed. Please try again.' });
  }
  const uid = decoded.uid;
  try {
    let user = db.prepare('SELECT * FROM users WHERE firebase_uid = ?').get(uid);
    if (!user) {
      try {
        const id = 'user-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
        db.prepare('INSERT INTO users (id, username, password_hash, firebase_uid, main_balance, stake_balance) VALUES (?, ?, NULL, ?, ?, ?)')
          .run(id, uniqueUsername(firebaseUsername(decoded)), uid, 1000, 0);
        user = getUser(id);
      } catch (err) {
        // Another request made this account at the same moment. Use the account it made.
        user = db.prepare('SELECT * FROM users WHERE firebase_uid = ?').get(uid);
        if (!user) throw err;
      }
    }
    res.json(loginResponseFor(user));
  } catch (err) {
    console.error('Firebase login error:', err.message);
    res.status(500).json({ error: 'Could not complete sign-in. Please try again.' });
  }
});

app.get('/api/me', (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = getUser(decoded.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({
      user: {
        id: user.id,
        username: user.username,
        main_balance: user.main_balance,
        stake_balance: user.stake_balance,
        avatar: user.avatar,
        avatar_color: user.avatar_color,
        login_streak: user.login_streak,
        two_factor_enabled: !!user.totp_enabled,
        two_factor_waived: !!user.totp_waived,
        two_factor_recovery_left: user.totp_enabled ? countBackupCodes(user.id) : 0,
        is_admin: !!user.is_admin,
        daily_loss_limit: user.daily_loss_limit || 0,
        self_excluded: !!user.self_excluded,
        self_excluded_until: user.self_excluded_until || 0,
      },
      wagerLimits: { min: MIN_STAKE, max: MAX_STAKE },
      mobileMoney: { ugxPerCoin: UGX_PER_COIN, testMode: mobileMoneyTestMode(), limits: mobileMoneyLimits() },
    });
  } catch (err) {
    res.status(401).json({ error: 'Invalid token' });
  }
});

// Health check for uptime monitors and Netlify.
app.get('/api/health', (req, res) => {
  let dbOk = false;
  try { db.prepare('SELECT 1').get(); dbOk = true; } catch (e) { dbOk = false; }
  res.json({ status: 'ok', db: dbOk, time: Date.now(), uptime: Math.floor(process.uptime()) });
});

// --- Profile Update ---

app.post('/api/update-profile', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  const body = req.body || {};
  const avatar = typeof body.avatar === 'string' && body.avatar.length <= 16 ? body.avatar : '';
  const avatarColor = typeof body.avatar_color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(body.avatar_color) ? body.avatar_color : '';
  if (avatar) db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, userId);
  if (avatarColor) db.prepare('UPDATE users SET avatar_color = ? WHERE id = ?').run(avatarColor, userId);
  res.json({ success: true });
});

// --- Mobile Money Uganda (Flutterwave) ---
// Deposits use a Uganda mobile money charge (MTN or Airtel).
// Withdrawals use a mobile money transfer to the user's wallet.
// Flutterwave amounts are whole shillings (UGX). UGX_PER_COIN coins equal that many UGX.

const FLW_API_BASE = (process.env.FLW_API_BASE || 'https://api.flutterwave.com/v3').replace(/\/+$/, '');
const UGX_PER_COIN = Number(process.env.UGX_PER_COIN) > 0 ? Math.floor(Number(process.env.UGX_PER_COIN)) : 100;
const MOBILE_MONEY_NETWORKS = ['MTN', 'AIRTEL'];

// Test mode: use Flutterwave test keys and show "Test mode" in the wallet.
// Set MOBILE_MONEY_TEST_MODE=true in .env to turn it on.
function mobileMoneyTestMode() {
  return /^(1|true|yes)$/i.test(String(process.env.MOBILE_MONEY_TEST_MODE || '').trim());
}

// Say if a key is a Flutterwave test key, a live key, or not clear.
function flwKeyKind(key) {
  const k = String(key || '').trim();
  if (!k) return 'missing';
  if (/^FLWSECK_TEST-/i.test(k)) return 'test';
  if (/^FLWSECK-/i.test(k)) return 'live';
  return 'unclear';
}

// Return an error text when the Mobile Money settings do not match the mode.
// Test mode needs a test key, live mode needs a live key, and other keys are refused.
function mobileMoneyConfigError() {
  const key = String(process.env.FLW_SECRET_KEY || '').trim();
  if (!key) return 'Mobile Money is not set up yet.';
  const kind = flwKeyKind(key);
  if (kind === 'unclear') return 'FLW_SECRET_KEY is not a Flutterwave key. Use a test key that starts with FLWSECK_TEST- or a live key that starts with FLWSECK-.';
  if (mobileMoneyTestMode() && kind !== 'test') return 'Test mode is on, but FLW_SECRET_KEY is not a Flutterwave test key.';
  if (!mobileMoneyTestMode() && kind === 'test') return 'FLW_SECRET_KEY is a test key. Set MOBILE_MONEY_TEST_MODE=true to test, or use a live key.';
  return null;
}

// Limits for Mobile Money, in UGX. Change them in .env.
const MONEY_LIMIT_DEFAULTS = {
  MIN_DEPOSIT_UGX: 1000,
  MAX_DEPOSIT_UGX: 5000000,
  MIN_WITHDRAW_UGX: 1000,
  MAX_WITHDRAW_UGX: 2000000,
  DAILY_DEPOSIT_USER_UGX: 5000000,
  DAILY_DEPOSIT_PHONE_UGX: 5000000,
  DAILY_WITHDRAW_USER_UGX: 2000000,
  DAILY_WITHDRAW_PHONE_UGX: 2000000,
  PHONE_MAX_ACCOUNTS: 3,
};
const MONEY_DAY_SECONDS = 86400;

function moneyLimit(name) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : MONEY_LIMIT_DEFAULTS[name];
}

// Current Mobile Money limits, in UGX, for the wallet.
function mobileMoneyLimits() {
  return {
    minDepositUgx: moneyLimit('MIN_DEPOSIT_UGX'),
    maxDepositUgx: moneyLimit('MAX_DEPOSIT_UGX'),
    minWithdrawUgx: moneyLimit('MIN_WITHDRAW_UGX'),
    maxWithdrawUgx: moneyLimit('MAX_WITHDRAW_UGX'),
    dailyDepositUserUgx: moneyLimit('DAILY_DEPOSIT_USER_UGX'),
    dailyDepositPhoneUgx: moneyLimit('DAILY_DEPOSIT_PHONE_UGX'),
    dailyWithdrawUserUgx: moneyLimit('DAILY_WITHDRAW_USER_UGX'),
    dailyWithdrawPhoneUgx: moneyLimit('DAILY_WITHDRAW_PHONE_UGX'),
  };
}

// --- Mobile Money rate limits (for one user) ---
const checkMinEnv = Number(process.env.MOBILE_MONEY_CHECK_MIN_SECONDS);
const MONEY_CHECK_MIN_MS = (process.env.MOBILE_MONEY_CHECK_MIN_SECONDS !== undefined && process.env.MOBILE_MONEY_CHECK_MIN_SECONDS !== '' && Number.isFinite(checkMinEnv) && checkMinEnv >= 0 ? checkMinEnv : 3) * 1000;
const MONEY_CHECK_PER_MIN = Number(process.env.MOBILE_MONEY_CHECK_PER_MINUTE) > 0 ? Math.floor(Number(process.env.MOBILE_MONEY_CHECK_PER_MINUTE)) : 6;
// A pending deposit asks Flutterwave at most once per this many seconds. Other checks use the saved status.
const depGapEnv = Number(process.env.MOBILE_MONEY_DEPOSIT_CHECK_SECONDS);
const DEPOSIT_CHECK_GAP_SEC = (process.env.MOBILE_MONEY_DEPOSIT_CHECK_SECONDS !== undefined && process.env.MOBILE_MONEY_DEPOSIT_CHECK_SECONDS !== '' && Number.isFinite(depGapEnv) && depGapEnv >= 0) ? Math.floor(depGapEnv) : 15;
const MONEY_ACTION_MAX = Number(process.env.MOBILE_MONEY_ACTION_PER_10_MIN) > 0 ? Math.floor(Number(process.env.MOBILE_MONEY_ACTION_PER_10_MIN)) : 5;
const MONEY_ACTION_WINDOW_MS = 10 * 60 * 1000;
const moneyRateMap = new Map();

// Return 0 when allowed, or the seconds to wait when the rate limit is hit.
function moneyRateWait(key, max, windowMs, minWaitMs) {
  const now = Date.now();
  let b = moneyRateMap.get(key);
  if (!b) { b = { hits: [], last: 0 }; moneyRateMap.set(key, b); }
  if (minWaitMs && b.last && now - b.last < minWaitMs) return Math.max(1, Math.ceil((minWaitMs - (now - b.last)) / 1000));
  b.hits = b.hits.filter((t) => now - t < windowMs);
  if (b.hits.length >= max) return Math.max(1, Math.ceil((windowMs - (now - b.hits[0])) / 1000));
  b.hits.push(now);
  b.last = now;
  if (moneyRateMap.size > 2000) {
    for (const [k, v] of moneyRateMap) {
      v.hits = v.hits.filter((t) => now - t < windowMs);
      if (!v.hits.length && now - v.last > windowMs) moneyRateMap.delete(k);
    }
  }
  return 0;
}

function moneyRateMessage(waitSec) {
  return `Too many Mobile Money requests. Please wait ${waitSec} seconds and try again.`;
}

// Alert the operator about a Mobile Money problem. Uses ALERT_WEBHOOK_URL when set.
async function sendOperatorAlert(text) {
  console.warn('[Mobile Money alert] ' + text);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, content: text, message: text }),
    });
  } catch (err) {
    console.error('Operator alert failed:', err.message);
  }
}

// Return an error text when too many accounts already use this phone number.
// Support can allow a user on a phone from the admin page.
function phoneAccountLimitError(userId, phone) {
  const allowed = db.prepare('SELECT 1 FROM mobile_money_phone_allow WHERE phone = ? AND user_id = ?').get(phone, userId);
  if (allowed) return null;
  const mine = db.prepare("SELECT 1 FROM mobile_money_deposits WHERE user_id = ? AND phone = ? AND status != 'failed' UNION SELECT 1 FROM mobile_money_withdrawals WHERE user_id = ? AND phone = ? AND status != 'failed' LIMIT 1").get(userId, phone, userId, phone);
  if (mine) return null;
  const row = db.prepare("SELECT COUNT(*) AS n FROM (SELECT DISTINCT user_id FROM mobile_money_deposits WHERE phone = ? AND user_id != ? AND status != 'failed' UNION SELECT DISTINCT user_id FROM mobile_money_withdrawals WHERE phone = ? AND user_id != ? AND status != 'failed')").get(phone, userId, phone, userId);
  if (row && row.n >= moneyLimit('PHONE_MAX_ACCOUNTS')) {
    return 'This phone number is already used by too many accounts. Contact support to allow it for your account.';
  }
  return null;
}

// Print the Mobile Money mode and limits at start. Stop if the key state is not clear.
function checkMobileMoneyAtStartup() {
  const key = String(process.env.FLW_SECRET_KEY || '').trim();
  const testMode = mobileMoneyTestMode();
  const keyKind = flwKeyKind(key);
  if (!key) {
    console.log(`Mobile Money: OFF (FLW_SECRET_KEY is empty). Test mode is ${testMode ? 'on' : 'off'}.`);
    return;
  }
  const error = mobileMoneyConfigError();
  if (error) {
    console.error('Mobile Money startup error: ' + error);
    process.exit(1);
  }
  const limits = mobileMoneyLimits();
  console.log(`Mobile Money: ${testMode ? 'TEST MODE (no real money moves)' : 'LIVE MODE'} with a ${keyKind} key.`);
  console.log(`Mobile Money limits (UGX): deposit ${ugxText(limits.minDepositUgx)} to ${ugxText(limits.maxDepositUgx)}, withdrawal ${ugxText(limits.minWithdrawUgx)} to ${ugxText(limits.maxWithdrawUgx)} after the fee, daily deposit ${ugxText(limits.dailyDepositUserUgx)} per account and ${ugxText(limits.dailyDepositPhoneUgx)} per phone, daily withdrawal ${ugxText(limits.dailyWithdrawUserUgx)} per account and ${ugxText(limits.dailyWithdrawPhoneUgx)} per phone.`);
  console.log(`Mobile Money: at most ${moneyLimit('PHONE_MAX_ACCOUNTS')} accounts per phone number. Alerts: ${process.env.ALERT_WEBHOOK_URL ? 'webhook set' : 'server log only'}.`);
}
checkMobileMoneyAtStartup();

function ugxText(n) {
  return String(Math.floor(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Total UGX in the last 24 hours for one user and for one phone number.
// Failed payments do not count.
function dailyMoneyTotals(table, userId, phone, since) {
  const byUser = db.prepare(`SELECT COALESCE(SUM(amount_ugx), 0) AS total FROM ${table} WHERE user_id = ? AND status != 'failed' AND created_at >= ?`).get(userId, since).total;
  const byPhone = db.prepare(`SELECT COALESCE(SUM(amount_ugx), 0) AS total FROM ${table} WHERE phone = ? AND status != 'failed' AND created_at >= ?`).get(phone, since).total;
  return { byUser, byPhone };
}

// Return an error text when a deposit or withdrawal passes a daily limit, or null when it is allowed.
// word is 'deposit' or 'withdrawal'. dir is 'from' or 'to' for the phone number.
function dailyLimitError(word, table, userId, phone, ugx, userMax, phoneMax, dir) {
  const verb = word === 'deposit' ? 'deposit' : 'withdraw';
  const since = Math.floor(Date.now() / 1000) - MONEY_DAY_SECONDS;
  const totals = dailyMoneyTotals(table, userId, phone, since);
  if (totals.byUser + ugx > userMax) {
    const left = Math.max(0, userMax - totals.byUser);
    return left > 0
      ? `This ${word} passes your daily ${word} limit of ${ugxText(userMax)} UGX. You can ${verb} ${ugxText(left)} UGX more in the next 24 hours.`
      : `You have reached your daily ${word} limit of ${ugxText(userMax)} UGX. Try again later.`;
  }
  if (totals.byPhone + ugx > phoneMax) {
    const left = Math.max(0, phoneMax - totals.byPhone);
    return left > 0
      ? `This ${word} passes the daily ${word} limit for this phone number (${ugxText(phoneMax)} UGX). You can ${verb} ${ugxText(left)} UGX more ${dir} this number in the next 24 hours.`
      : `This phone number has reached its daily ${word} limit of ${ugxText(phoneMax)} UGX. Try again later.`;
  }
  return null;
}

// Return an error text when a deposit passes a limit, or null when it is allowed.
function depositLimitError(userId, phone, ugx) {
  const min = moneyLimit('MIN_DEPOSIT_UGX');
  const max = moneyLimit('MAX_DEPOSIT_UGX');
  if (ugx < min) return `The smallest deposit is ${ugxText(min)} UGX`;
  if (ugx > max) return `The most you can deposit at one time is ${ugxText(max)} UGX`;
  return dailyLimitError('deposit', 'mobile_money_deposits', userId, phone, ugx,
    moneyLimit('DAILY_DEPOSIT_USER_UGX'), moneyLimit('DAILY_DEPOSIT_PHONE_UGX'), 'from');
}

// Return an error text when a withdrawal passes a limit, or null when it is allowed.
// The amount is the UGX sent after the fee.
function withdrawLimitError(userId, phone, ugx) {
  const min = moneyLimit('MIN_WITHDRAW_UGX');
  const max = moneyLimit('MAX_WITHDRAW_UGX');
  if (ugx < min) return `The smallest withdrawal is ${ugxText(min)} UGX after the fee`;
  if (ugx > max) return `The most you can withdraw at one time is ${ugxText(max)} UGX after the fee`;
  return dailyLimitError('withdrawal', 'mobile_money_withdrawals', userId, phone, ugx,
    moneyLimit('DAILY_WITHDRAW_USER_UGX'), moneyLimit('DAILY_WITHDRAW_PHONE_UGX'), 'to');
}

class FlwError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.status = opts.status || 0;
    this.ambiguous = !!opts.ambiguous;
  }
}

// Make a Uganda number look like 2567XXXXXXXX. Returns null if it is not a mobile number.
function normalizeUgandaPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00256')) d = d.slice(2);
  if (d.startsWith('0')) d = '256' + d.slice(1);
  else if (/^7\d{8}$/.test(d)) d = '256' + d;
  if (!/^256[37]\d{8}$/.test(d)) return null;
  return d;
}

function mobileMoneyEmail(user) {
  const name = String(user.username || 'player').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) || 'player';
  return name + '.' + String(user.id).replace(/[^a-z0-9]/gi, '').slice(-6) + '@stakearena.app';
}

async function flwRequest(path, { method = 'GET', body } = {}) {
  const key = String(process.env.FLW_SECRET_KEY || '').trim();
  const configError = mobileMoneyConfigError();
  if (configError) throw new FlwError(configError, { status: 503 });
  let res, data = null;
  try {
    res = await fetch(FLW_API_BASE + path, {
      method,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    data = await res.json().catch(() => null);
  } catch (err) {
    throw new FlwError('Could not reach the mobile money service.', { ambiguous: true });
  }
  return { res, data };
}

async function flwChargeUganda({ txRef, amountUgx, phone, network, email, fullname, redirectUrl }) {
  const { res, data } = await flwRequest('/charges?type=mobile_money_uganda', {
    method: 'POST',
    body: {
      tx_ref: txRef,
      amount: amountUgx,
      currency: 'UGX',
      phone_number: phone,
      network,
      email,
      fullname,
      redirect_url: redirectUrl,
    },
  });
  if (res.ok && data && data.status === 'success') {
    const auth = (data.meta && data.meta.authorization) || {};
    return { redirect: auth.redirect || auth.redirecturl || null, flwId: data.data && data.data.id };
  }
  const msg = (data && (data.message || (data.data && data.data.message))) || 'Mobile money charge failed.';
  throw new FlwError(msg, { status: res.status, ambiguous: res.status >= 500 || !data });
}

async function flwVerifyTransactionById(id) {
  const { res, data } = await flwRequest('/transactions/' + encodeURIComponent(id) + '/verify');
  if (res.ok && data && data.status === 'success' && data.data) return data.data;
  if (res.status === 400 || res.status === 404 || (data && data.data === null)) return null;
  throw new FlwError('Could not verify the payment.', { status: res.status, ambiguous: true });
}

async function flwVerifyTransactionByRef(txRef) {
  const { res, data } = await flwRequest('/transactions/verify_by_reference?tx_ref=' + encodeURIComponent(txRef));
  if (res.ok && data && data.status === 'success' && data.data) return data.data;
  if (res.status === 400 || res.status === 404 || (data && data.data === null)) return null;
  throw new FlwError('Could not verify the payment.', { status: res.status, ambiguous: true });
}

async function flwCreateTransfer({ reference, amountUgx, phone, network, name, narration }) {
  const { res, data } = await flwRequest('/transfers', {
    method: 'POST',
    body: {
      account_bank: network,
      account_number: phone,
      amount: amountUgx,
      currency: 'UGX',
      beneficiary_name: name,
      narration: String(narration).slice(0, 100),
      reference,
    },
  });
  if (res.ok && data && data.status === 'success' && data.data && data.data.id) return data.data;
  const msg = (data && data.message) || 'Mobile money transfer failed.';
  throw new FlwError(msg, { status: res.status, ambiguous: res.status >= 500 || !data });
}

async function flwGetTransfer(id) {
  const { res, data } = await flwRequest('/transfers/' + encodeURIComponent(id));
  if (res.ok && data && data.status === 'success' && data.data) return data.data;
  throw new FlwError('Could not check the transfer.', { status: res.status, ambiguous: true });
}

// Look up a transfer by our own reference. Used when we have no transfer id.
async function flwGetTransferByRef(reference, createdSec) {
  const day = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
  const from = day((createdSec || Math.floor(Date.now() / 1000)) - 86400);
  const to = day(Math.floor(Date.now() / 1000) + 86400);
  const { res, data } = await flwRequest(
    '/transfers?reference=' + encodeURIComponent(reference) + '&from=' + from + '&to=' + to + '&page_size=50'
  );
  if (res.ok && data && data.status === 'success') {
    const list = Array.isArray(data.data) ? data.data : [];
    return list.find((t) => t && t.reference === reference) || null;
  }
  throw new FlwError('Could not check the transfer.', { status: res.status, ambiguous: true });
}

function getDepositByRef(txRef) {
  return db.prepare('SELECT * FROM mobile_money_deposits WHERE tx_ref = ?').get(txRef);
}

function getWithdrawalByRef(reference) {
  return db.prepare('SELECT * FROM mobile_money_withdrawals WHERE reference = ?').get(reference);
}

// Ask Flutterwave about one pending deposit, but only when it is time.
// The saved status comes from the database first. A live check happens at most once per
// DEPOSIT_CHECK_GAP_SEC for one deposit, and is rate limited per user.
// Always returns the saved row and never an error, so the 4-second waiting screen keeps working.
async function checkPendingDepositLive(row, userId) {
  if (!row || row.status !== 'pending') return row;
  if (mobileMoneyConfigError()) return row;
  const nowSec = Math.floor(Date.now() / 1000);
  // Claim the one live check for this deposit with an atomic update.
  const claimed = db.prepare(
    "UPDATE mobile_money_deposits SET checked_at = ? WHERE id = ? AND status = 'pending' AND (checked_at IS NULL OR checked_at <= ?)"
  ).run(nowSec, row.id, nowSec - DEPOSIT_CHECK_GAP_SEC);
  if (claimed.changes !== 1) return getDepositByRef(row.tx_ref);
  // Rate limit the live Flutterwave calls for one user. Over the limit, the saved status is returned.
  if (moneyRateWait('deposit-live:' + userId, MONEY_CHECK_PER_MIN, 60000)) return getDepositByRef(row.tx_ref);
  try {
    const tx = await flwVerifyTransactionByRef(row.tx_ref);
    if (tx) settleDeposit(row, tx);
  } catch (err) {
    // A network problem leaves the deposit pending. The next check tries again after the gap.
  }
  return getDepositByRef(row.tx_ref);
}

// One Mobile Money payment or payout, in the shape the wallet history list uses.
function moneyHistoryItem(type, row) {
  return {
    type,
    ref: type === 'deposit' ? row.tx_ref : row.reference,
    coins: row.coins,
    feeCoins: type === 'withdrawal' ? row.fee_coins : 0,
    amountUgx: row.amount_ugx,
    phone: row.phone,
    network: row.network,
    status: row.status,
    createdAt: row.created_at,
  };
}

// Add coins for a verified payment. Each deposit is credited only one time.

function awardFirstDepositBonus(userId) {
  try {
    const depUser = db.prepare('SELECT referred_by, first_deposit_bonus_claimed FROM users WHERE id = ?').get(userId);
    if (!depUser || !depUser.referred_by || depUser.first_deposit_bonus_claimed) return;
    const bonus = Number(process.env.REFERRAL_DEPOSIT_BONUS) > 0 ? Number(process.env.REFERRAL_DEPOSIT_BONUS) : 50;
    db.prepare('UPDATE users SET main_balance = main_balance + ?, first_deposit_bonus_claimed = 1 WHERE id = ?').run(bonus, userId);
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(bonus, depUser.referred_by);
    addTransaction(userId, 'referral_deposit_bonus', bonus, 'First deposit referral bonus');
    addTransaction(depUser.referred_by, 'referral_deposit_bonus', bonus, 'Referral first-deposit bonus');
  } catch (e) {}
}

function settleDeposit(row, tx) {
  if (!row || !tx || tx.tx_ref !== row.tx_ref) return row;
  if (row.status === 'paid' || row.status === 'review') return row;
  const flwId = tx.id != null ? String(tx.id) : null;
  const status = String(tx.status || '').toLowerCase();
  if (status === 'successful') {
    const correct = tx.currency === 'UGX' && Number(tx.amount) >= row.amount_ugx;
    if (!correct) {
      const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'review', flw_id = COALESCE(?, flw_id), reason = ? WHERE id = ? AND status NOT IN ('paid', 'review')")
        .run(flwId, `PAID ${tx.amount} ${tx.currency}`, row.id);
      if (upd.changes === 1) sendOperatorAlert(`Deposit needs check: ${row.tx_ref} (user ${row.user_id}) paid ${tx.amount} ${tx.currency}, expected ${row.amount_ugx} UGX. Open /admin.`);
      if (upd.changes === 1) { const u = getUser(row.user_id); if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'review', txRef: row.tx_ref, coins: row.coins, amountUgx: row.amount_ugx }); }
      return getDepositByRef(row.tx_ref);
    }
    db.transaction(() => {
      const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'paid', flw_id = COALESCE(?, flw_id), reason = NULL, paid_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('paid', 'review')")
        .run(flwId, row.id);
      if (upd.changes !== 1) return;
      db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(row.coins, row.user_id);
      addTransaction(row.user_id, 'deposit', row.coins, `Mobile Money deposit: ${row.amount_ugx} UGX (${row.network})`);
      awardFirstDepositBonus(row.user_id);
      const u = getUser(row.user_id);
      if (u) io.to(String(row.user_id)).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
      if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'paid', txRef: row.tx_ref, coins: row.coins, amountUgx: row.amount_ugx });
      if (u) sendReceipt(u, 'Deposit confirmed', row.coins + ' coins added to your wallet.');
    })();
  } else if (status === 'failed') {
    const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'failed', flw_id = COALESCE(?, flw_id), reason = ? WHERE id = ? AND status NOT IN ('paid', 'review')")
      .run(flwId, tx.processor_response || 'failed', row.id);
    if (upd.changes === 1) {
      const u = getUser(row.user_id);
      if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'failed', txRef: row.tx_ref, coins: row.coins, amountUgx: row.amount_ugx });
    }
  }
  return getDepositByRef(row.tx_ref);
}

// Give coins back for a failed withdrawal that was not refunded yet.
// Also give back a backup code that this withdrawal used.
// Support can also close a withdrawal in review (allowReview = true).
function refundWithdrawal(row, reason, flwId, allowReview) {
  const blocked = allowReview ? "('completed', 'failed')" : "('completed', 'failed', 'review')";
  return db.transaction(() => {
    const upd = db.prepare(
      `UPDATE mobile_money_withdrawals SET status = 'failed', reason = ?, flw_id = COALESCE(?, flw_id), updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ${blocked}`
    ).run(String(reason || 'failed').slice(0, 200), flwId || null, row.id);
    if (upd.changes !== 1) return false;
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(row.coins, row.user_id);
    addTransaction(row.user_id, 'withdrawal_refund', row.coins, `Mobile Money withdrawal failed, coins returned: ${row.coins}`);
    if (row.backup_code_hash) {
      db.prepare('UPDATE two_factor_backup_codes SET used = 0 WHERE user_id = ? AND code_hash = ? AND used = 1').run(row.user_id, row.backup_code_hash);
    }
    const u = getUser(row.user_id);
    if (u) io.to(String(row.user_id)).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
    if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'failed', ref: row.reference, coins: row.coins, amountUgx: row.amount_ugx, refunded: true });
    return true;
  })();
}

// Apply a Flutterwave transfer to a saved withdrawal.
function settleWithdrawal(row, transfer, flwId) {
  if (!row || !transfer) return row;
  if (transfer.reference && transfer.reference !== row.reference) return row;
  if (['completed', 'failed', 'review'].includes(row.status)) return row;
  const id = transfer.id != null ? String(transfer.id) : (flwId || row.flw_id || null);
  const wrongAmount = (transfer.amount != null && Number(transfer.amount) !== row.amount_ugx) || (transfer.currency && transfer.currency !== 'UGX');
  if (wrongAmount) {
    const upd = db.prepare("UPDATE mobile_money_withdrawals SET status = 'review', flw_id = COALESCE(?, flw_id), reason = ?, updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('completed', 'failed', 'review')")
      .run(id, `TRANSFER ${transfer.amount} ${transfer.currency}`, row.id);
    if (upd.changes === 1) sendOperatorAlert(`Withdrawal needs check: ${row.reference} (user ${row.user_id}) transfer ${transfer.amount} ${transfer.currency}, expected ${row.amount_ugx} UGX. Open /admin.`);
    if (upd.changes === 1) { const u = getUser(row.user_id); if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'review', ref: row.reference, coins: row.coins, amountUgx: row.amount_ugx }); }
    return getWithdrawalByRef(row.reference);
  }
  const status = String(transfer.status || '').toUpperCase();
  if (status === 'SUCCESSFUL') {
    const upd = db.prepare("UPDATE mobile_money_withdrawals SET status = 'completed', flw_id = COALESCE(?, flw_id), reason = NULL, updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('completed', 'failed', 'review')")
      .run(id, row.id);
    if (upd.changes === 1) { const u = getUser(row.user_id); if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'completed', ref: row.reference, coins: row.coins, amountUgx: row.amount_ugx }); if (u) sendReceipt(u, 'Withdrawal sent', row.coins + ' coins sent to your mobile money wallet.'); }
    return getWithdrawalByRef(row.reference);
  }
  if (status === 'FAILED') {
    refundWithdrawal(row, transfer.complete_message || 'Mobile money transfer failed', id);
    return getWithdrawalByRef(row.reference);
  }
  const updPend = db.prepare("UPDATE mobile_money_withdrawals SET status = 'pending', flw_id = COALESCE(?, flw_id), updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('completed', 'failed', 'review')")
    .run(id, row.id);
  if (updPend.changes === 1) { const u = getUser(row.user_id); if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'pending', ref: row.reference, coins: row.coins, amountUgx: row.amount_ugx }); }
  return getWithdrawalByRef(row.reference);
}

// Ask Flutterwave about one pending withdrawal and settle it.
// A withdrawal with no transfer id and no transfer at Flutterwave is refunded after 30 minutes.
async function refreshWithdrawal(row, nowSec) {
  if (!row) return row;
  if (['completed', 'failed', 'review'].includes(row.status)) return row;
  const transfer = row.flw_id
    ? await flwGetTransfer(row.flw_id)
    : await flwGetTransferByRef(row.reference, row.created_at);
  if (transfer) {
    settleWithdrawal(row, transfer, row.flw_id || (transfer.id != null ? String(transfer.id) : null));
  } else if (!row.flw_id && row.updated_at <= nowSec - 1800) {
    // Flutterwave has no transfer with this reference. The payout was never made. Give the coins back.
    refundWithdrawal(row, 'NOT_FOUND', null);
  }
  return getWithdrawalByRef(row.reference);
}

// --- Background check for mobile money left pending ---
// A missed webhook must not leave a payment or payout pending.
// Each run asks Flutterwave about pending deposits and withdrawals, then settles them.

const MOBILE_MONEY_CHECK_MS = Number(process.env.MOBILE_MONEY_CHECK_MS) > 0 ? Number(process.env.MOBILE_MONEY_CHECK_MS) : 60000;
const MOBILE_MONEY_CHECK_BATCH = 50;
// The job looks at deposits that are at least this old. New ones are handled by the webhook and the waiting screen.
const MOBILE_MONEY_DEPOSIT_MIN_AGE_SEC = 120;
// A deposit still open after this long goes to review. A withdrawal still unclear after this long goes to review.
const depReviewEnv = Number(process.env.MOBILE_MONEY_DEPOSIT_REVIEW_SECONDS);
const MOBILE_MONEY_DEPOSIT_REVIEW_SEC = Number.isFinite(depReviewEnv) && depReviewEnv > 0 ? Math.floor(depReviewEnv) : 10800;
const wdReviewEnv = Number(process.env.MOBILE_MONEY_WITHDRAWAL_REVIEW_SECONDS);
const MOBILE_MONEY_WITHDRAWAL_REVIEW_SEC = Number.isFinite(wdReviewEnv) && wdReviewEnv > 0 ? Math.floor(wdReviewEnv) : 1800;
let mobileMoneyCheckRunning = false;

async function checkPendingMobileMoney() {
  if (mobileMoneyCheckRunning) return;
  if (mobileMoneyConfigError()) return;
  mobileMoneyCheckRunning = true;
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    // Deposits: look up each old pending payment by our own reference.
    const deposits = db.prepare(
      "SELECT * FROM mobile_money_deposits WHERE status IN ('new', 'pending') AND created_at <= ? ORDER BY id LIMIT ?"
    ).all(nowSec - MOBILE_MONEY_DEPOSIT_MIN_AGE_SEC, MOBILE_MONEY_CHECK_BATCH);
    for (const dep of deposits) {
      let status = dep.status;
      try {
        const tx = await flwVerifyTransactionByRef(dep.tx_ref);
        if (tx) {
          const settled = settleDeposit(dep, tx);
          if (settled) status = settled.status;
        } else if (dep.created_at <= nowSec - 3600) {
          // No payment exists at Flutterwave after one hour. Close the deposit.
          const updNoTx = db.prepare("UPDATE mobile_money_deposits SET status = 'failed', reason = 'NO_TRANSACTION' WHERE id = ? AND status IN ('new', 'pending')").run(dep.id);
          if (updNoTx.changes === 1) { const u = getUser(dep.user_id); if (u) io.to(String(dep.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'failed', txRef: dep.tx_ref, coins: dep.coins, amountUgx: dep.amount_ugx }); }
          continue;
        }
      } catch (err) {
        // No clear answer from Flutterwave. Keep the deposit open and try again next run.
      }
      // A deposit still open long after it was made needs a person to look.
      if ((status === 'new' || status === 'pending') && dep.created_at <= nowSec - MOBILE_MONEY_DEPOSIT_REVIEW_SEC) {
        const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'review', reason = COALESCE(reason, 'STILL_PENDING') WHERE id = ? AND status IN ('new', 'pending')").run(dep.id);
        if (upd.changes === 1) sendOperatorAlert(`Deposit is still pending: ${dep.tx_ref} (user ${dep.user_id}), ${dep.amount_ugx} UGX. Moved to review. Open /admin.`);
        if (upd.changes === 1) { const u = getUser(dep.user_id); if (u) io.to(String(dep.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'review', txRef: dep.tx_ref, coins: dep.coins, amountUgx: dep.amount_ugx }); }
      }
    }
    // Withdrawals still marked new were never sent. Give the coins back.
    const unsent = db.prepare(
      "SELECT * FROM mobile_money_withdrawals WHERE status = 'new' AND created_at <= ? ORDER BY id LIMIT ?"
    ).all(nowSec - 60, MOBILE_MONEY_CHECK_BATCH);
    for (const wd of unsent) refundWithdrawal(wd, 'Not sent', null);
    // A withdrawal left in sending may have reached Flutterwave. The job looks it up by our reference from now on.
    db.prepare("UPDATE mobile_money_withdrawals SET status = 'unknown', reason = 'NO_RESPONSE', updated_at = ? WHERE status = 'sending' AND updated_at <= ?")
      .run(nowSec, nowSec - 180);
    // Withdrawals: look up each payout at Flutterwave, by transfer id or by our reference.
    const withdrawals = db.prepare(
      "SELECT * FROM mobile_money_withdrawals WHERE status IN ('pending', 'unknown') ORDER BY id LIMIT ?"
    ).all(MOBILE_MONEY_CHECK_BATCH);
    for (const wd of withdrawals) {
      try {
        await refreshWithdrawal(wd, nowSec);
      } catch (err) {
        // Flutterwave is not reachable or gave no clear answer. Try again on the next run.
      }
    }
    // A withdrawal still pending or unclear long after the request needs a person to look.
    const staleWd = db.prepare(
      "SELECT * FROM mobile_money_withdrawals WHERE status IN ('pending', 'unknown') AND created_at <= ? ORDER BY id LIMIT ?"
    ).all(nowSec - MOBILE_MONEY_WITHDRAWAL_REVIEW_SEC, MOBILE_MONEY_CHECK_BATCH);
    for (const wd of staleWd) {
      const upd = db.prepare("UPDATE mobile_money_withdrawals SET status = 'review', updated_at = ? WHERE id = ? AND status IN ('pending', 'unknown')").run(nowSec, wd.id);
      if (upd.changes === 1) sendOperatorAlert(`Withdrawal is still unclear: ${wd.reference} (user ${wd.user_id}), ${wd.amount_ugx} UGX to ${wd.phone}. Moved to review. Open /admin.`);
      if (upd.changes === 1) { const u = getUser(wd.user_id); if (u) io.to(String(wd.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'review', ref: wd.reference, coins: wd.coins, amountUgx: wd.amount_ugx }); }
    }
  } finally {
    mobileMoneyCheckRunning = false;
  }
}

setTimeout(() => { checkPendingMobileMoney().catch(() => {}); }, 5000);
setInterval(() => { checkPendingMobileMoney().catch(() => {}); }, MOBILE_MONEY_CHECK_MS);

// Start a deposit. The user approves it on the phone, then Flutterwave confirms it.
app.post('/api/mobile-money/deposit', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const configError = mobileMoneyConfigError();
  if (configError) return res.status(503).json({ error: configError });
  const { amountUgx, phone, network } = req.body || {};
  const ugx = Number(amountUgx);
  if (!Number.isInteger(ugx) || ugx <= 0) return res.status(400).json({ error: 'Enter a valid amount in UGX' });
  if (ugx < UGX_PER_COIN) {
    const minDeposit = Math.max(UGX_PER_COIN, moneyLimit('MIN_DEPOSIT_UGX'));
    return res.status(400).json({ error: `The smallest deposit is ${ugxText(minDeposit)} UGX` });
  }
  if (ugx % UGX_PER_COIN !== 0) {
    const lower = Math.floor(ugx / UGX_PER_COIN) * UGX_PER_COIN;
    return res.status(400).json({ error: `Enter an amount in whole coins. 1 coin = ${UGX_PER_COIN} UGX, so the nearest amounts are ${ugxText(lower)} and ${ugxText(lower + UGX_PER_COIN)} UGX` });
  }
  const coins = ugx / UGX_PER_COIN;
  const net = String(network || '').toUpperCase();
  if (!MOBILE_MONEY_NETWORKS.includes(net)) return res.status(400).json({ error: 'Choose MTN or Airtel Money' });
  const msisdn = normalizeUgandaPhone(phone);
  if (!msisdn) return res.status(400).json({ error: 'Enter a Uganda mobile money number, for example 0772123456' });
  // Check the limits before a payment starts or any coins are added.
  const limitError = depositLimitError(user.id, msisdn, ugx);
  if (limitError) return res.status(400).json({ error: limitError });
  const phoneError = phoneAccountLimitError(user.id, msisdn);
  if (phoneError) return res.status(400).json({ error: phoneError });
  const waitSec = moneyRateWait('deposit:' + user.id, MONEY_ACTION_MAX, MONEY_ACTION_WINDOW_MS);
  if (waitSec) return res.status(429).json({ error: moneyRateMessage(waitSec) });
  const txRef = 'sa-dep-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  db.prepare("INSERT INTO mobile_money_deposits (user_id, tx_ref, coins, amount_ugx, phone, network, status) VALUES (?, ?, ?, ?, ?, ?, 'new')")
    .run(user.id, txRef, coins, ugx, msisdn, net);
  const redirectUrl = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '') + '/';
  try {
    const charge = await flwChargeUganda({
      txRef,
      amountUgx: ugx,
      phone: msisdn,
      network: net,
      email: mobileMoneyEmail(user),
      fullname: user.username,
      redirectUrl,
    });
    db.prepare("UPDATE mobile_money_deposits SET status = 'pending', flw_id = ? WHERE tx_ref = ? AND status = 'new'")
      .run(charge.flwId != null ? String(charge.flwId) : null, txRef);
    res.json({ success: true, txRef, redirect: charge.redirect, coins, amountUgx: ugx });
  } catch (err) {
    if (err instanceof FlwError && !err.ambiguous) {
      db.prepare("UPDATE mobile_money_deposits SET status = 'failed', reason = ? WHERE tx_ref = ? AND status = 'new'").run(err.message, txRef);
      return res.status(err.status === 503 ? 503 : 400).json({ error: err.message });
    }
    // No clear answer. Keep the deposit pending. The webhook or the background check can still credit it.
    db.prepare("UPDATE mobile_money_deposits SET status = 'pending' WHERE tx_ref = ? AND status = 'new'").run(txRef);
    res.json({ success: true, txRef, redirect: null, coins, amountUgx: ugx });
  }
});

// Check one deposit. The saved status is read first. Flutterwave is asked only when it is time.
app.get('/api/mobile-money/deposit/:txRef', async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  let row = getDepositByRef(req.params.txRef);
  if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'Deposit not found' });
  if (row.status === 'pending') {
    row = await checkPendingDepositLive(row, user.id);
  }
  res.json({
    status: row.status,
    coins: row.coins,
    amountUgx: row.amount_ugx,
    user: userBalances(getUser(user.id)),
  });
});

// UGX left in the last 24 hours for the user's account and for a phone number.
app.get('/api/mobile-money/remaining', (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const since = Math.floor(Date.now() / 1000) - MONEY_DAY_SECONDS;
  const phone = normalizeUgandaPhone(req.query && req.query.phone);
  const dep = dailyMoneyTotals('mobile_money_deposits', user.id, phone || '', since);
  const wd = dailyMoneyTotals('mobile_money_withdrawals', user.id, phone || '', since);
  const left = (limit, used) => Math.max(0, limit - used);
  res.json({
    phone: phone || null,
    depositUserLeftUgx: left(moneyLimit('DAILY_DEPOSIT_USER_UGX'), dep.byUser),
    depositPhoneLeftUgx: phone ? left(moneyLimit('DAILY_DEPOSIT_PHONE_UGX'), dep.byPhone) : null,
    withdrawUserLeftUgx: left(moneyLimit('DAILY_WITHDRAW_USER_UGX'), wd.byUser),
    withdrawPhoneLeftUgx: phone ? left(moneyLimit('DAILY_WITHDRAW_PHONE_UGX'), wd.byPhone) : null,
  });
});

// Mobile Money history for the wallet: deposits and withdrawals, newest first.
app.get('/api/mobile-money/history', (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const deposits = db.prepare('SELECT * FROM mobile_money_deposits WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50')
    .all(user.id).map((row) => moneyHistoryItem('deposit', row));
  const withdrawals = db.prepare('SELECT * FROM mobile_money_withdrawals WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50')
    .all(user.id).map((row) => moneyHistoryItem('withdrawal', row));
  const items = deposits.concat(withdrawals).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
  res.json({ items });
});

// Check one pending Mobile Money payment or payout with Flutterwave now.
// type is 'deposit' or 'withdrawal'. ref is tx_ref or reference.
app.post('/api/mobile-money/check', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const type = String((req.body && req.body.type) || '');
  const ref = String((req.body && req.body.ref) || '');
  if (type !== 'deposit' && type !== 'withdrawal') return res.status(400).json({ error: 'Unknown payment type' });
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    if (type === 'deposit') {
      let row = getDepositByRef(ref);
      if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'Deposit not found' });
      // Same rule as the waiting screen: saved status first, Flutterwave at most every 15 seconds.
      row = await checkPendingDepositLive(row, user.id);
      return res.json({
        success: true,
        item: moneyHistoryItem('deposit', getDepositByRef(row.tx_ref)),
        user: userBalances(getUser(user.id)),
      });
    }
    let row = getWithdrawalByRef(ref);
    if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'Withdrawal not found' });
    if (!['completed', 'failed', 'review'].includes(row.status)) {
      const waitSec = moneyRateWait('check:' + user.id, MONEY_CHECK_PER_MIN, 60000, MONEY_CHECK_MIN_MS);
      if (waitSec) return res.status(429).json({ error: `Please wait ${waitSec} seconds before you check again.` });
      const configError = mobileMoneyConfigError();
      if (configError) return res.status(503).json({ error: configError });
      row = await refreshWithdrawal(row, nowSec);
    }
    res.json({
      success: true,
      item: moneyHistoryItem('withdrawal', getWithdrawalByRef(row.reference)),
      user: userBalances(getUser(user.id)),
    });
  } catch (err) {
    if (err instanceof FlwError && !err.ambiguous) return res.status(err.status || 502).json({ error: err.message });
    res.status(502).json({ error: 'Could not check this payment. Try again.' });
  }
});

// --- Admin: Mobile Money support page ---

// Support page key check. Five wrong keys from one place block that place for 15 minutes.
const adminFailures = new Map();
const ADMIN_MAX_FAILS = 5;
const ADMIN_FAIL_WINDOW_MS = 15 * 60 * 1000;

function adminLockedSeconds(ip) {
  const now = Date.now();
  const b = adminFailures.get(ip);
  if (!b) return 0;
  b.fails = b.fails.filter((t) => now - t < ADMIN_FAIL_WINDOW_MS);
  if (!b.fails.length) { adminFailures.delete(ip); return 0; }
  if (b.fails.length < ADMIN_MAX_FAILS) return 0;
  return Math.max(1, Math.ceil((ADMIN_FAIL_WINDOW_MS - (now - b.fails[0])) / 1000));
}

function adminRecordFail(ip) {
  const now = Date.now();
  const b = adminFailures.get(ip) || { fails: [] };
  b.fails = b.fails.filter((t) => now - t < ADMIN_FAIL_WINDOW_MS);
  b.fails.push(now);
  adminFailures.set(ip, b);
  if (adminFailures.size > 1000) {
    for (const [k, v] of adminFailures) {
      v.fails = v.fails.filter((t) => now - t < ADMIN_FAIL_WINDOW_MS);
      if (!v.fails.length) adminFailures.delete(k);
    }
  }
}

function adminAuth(req, res) {
  const expected = String(process.env.ADMIN_KEY || '');
  if (!expected) { res.status(503).json({ error: 'Admin key is not set' }); return false; }
  const ip = clientIp(req);
  const locked = adminLockedSeconds(ip);
  if (locked) { res.status(429).json({ error: `Too many wrong admin keys. Please wait ${locked} seconds.` }); return false; }
  const given = String(req.headers['x-admin-key'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    adminRecordFail(ip);
    res.status(401).json({ error: 'Wrong admin key' });
    return false;
  }
  return true;
}

// Support marks a reviewed deposit as paid. Coins are added only one time.
function adminMarkDepositPaid(row) {
  return db.transaction(() => {
    const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'paid', reason = NULL, paid_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('paid', 'failed')").run(row.id);
    if (upd.changes !== 1) return false;
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(row.coins, row.user_id);
    addTransaction(row.user_id, 'deposit', row.coins, `Mobile Money deposit approved by support: ${row.amount_ugx} UGX (${row.network})`);
    const u = getUser(row.user_id);
    if (u) io.to(String(row.user_id)).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
    if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'deposit', status: 'paid', txRef: row.tx_ref, coins: row.coins, amountUgx: row.amount_ugx });
    return true;
  })();
}

function adminMarkDepositFailed(row) {
  const upd = db.prepare("UPDATE mobile_money_deposits SET status = 'failed', reason = ? WHERE id = ? AND status NOT IN ('paid', 'failed')").run('Closed by support', row.id);
  return upd.changes === 1;
}

app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  res.sendFile(path.join(STATIC_ROOT, 'admin.html'));
});

// Payments that need a person to look, and allowed phones, for the support page.
app.get('/api/admin/audit', (req, res) => {
  if (!adminAuth(req, res)) return;
  const rows = db.prepare('SELECT id, action, details, ip, created_at FROM admin_audit ORDER BY id DESC LIMIT 200').all();
  res.json({ rows });
});

app.get('/api/admin/mobile-money', (req, res) => {
  if (!adminAuth(req, res)) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const deposits = db.prepare("SELECT d.*, u.username FROM mobile_money_deposits d LEFT JOIN users u ON u.id = d.user_id WHERE d.status = 'review' OR (d.status = 'pending' AND d.created_at <= ?) ORDER BY d.id DESC LIMIT 100").all(nowSec - 3600);
  const withdrawals = db.prepare("SELECT w.*, u.username FROM mobile_money_withdrawals w LEFT JOIN users u ON u.id = w.user_id WHERE w.status = 'review' OR w.status = 'unknown' OR (w.status IN ('new', 'sending') AND w.updated_at <= ?) ORDER BY w.id DESC LIMIT 100").all(nowSec - 600);
  const allowedPhones = db.prepare('SELECT a.phone, a.user_id, a.created_at, u.username FROM mobile_money_phone_allow a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 100').all();
  const item = (type, row) => Object.assign(moneyHistoryItem(type, row), {
    username: row.username || row.user_id,
    reason: row.reason || '',
    flwId: row.flw_id || '',
    updatedAt: type === 'withdrawal' ? row.updated_at : row.paid_at,
  });
  res.json({
    deposits: deposits.map((r) => item('deposit', r)),
    withdrawals: withdrawals.map((r) => item('withdrawal', r)),
    allowedPhones,
  });
});

// Support closes a reviewed payment or payout.
app.post('/api/admin/mobile-money/resolve', express.json(), (req, res) => {
  if (!adminAuth(req, res)) return;
  const type = String((req.body && req.body.type) || '');
  const ref = String((req.body && req.body.ref) || '');
  const action = String((req.body && req.body.action) || '');
  if (type === 'deposit') {
    const row = getDepositByRef(ref);
    if (!row) return res.status(404).json({ error: 'Deposit not found' });
    if (action === 'mark_paid') {
      logAdmin('deposit_mark_paid', ref, req);
      if (row.status === 'paid') return res.status(409).json({ error: 'This deposit is already paid' });
      if (row.status === 'failed') return res.status(409).json({ error: 'A failed deposit cannot be marked paid' });
      if (!adminMarkDepositPaid(row)) return res.status(409).json({ error: 'This deposit cannot be marked paid' });
      return res.json({ success: true, status: 'paid' });
    }
    if (action === 'mark_failed') {
      logAdmin('deposit_mark_failed', ref, req);
      if (row.status === 'paid') return res.status(409).json({ error: 'A paid deposit cannot be marked failed' });
      if (row.status === 'failed') return res.status(409).json({ error: 'This deposit is already failed' });
      if (!adminMarkDepositFailed(row)) return res.status(409).json({ error: 'This deposit cannot be marked failed' });
      return res.json({ success: true, status: 'failed' });
    }
    return res.status(400).json({ error: 'Unknown action for a deposit' });
  }
  if (type === 'withdrawal') {
    const row = getWithdrawalByRef(ref);
    if (!row) return res.status(404).json({ error: 'Withdrawal not found' });
    if (action === 'mark_completed') {
      logAdmin('withdrawal_mark_completed', ref, req);
      if (row.status === 'completed') return res.status(409).json({ error: 'This withdrawal is already sent' });
      if (row.status === 'failed') return res.status(409).json({ error: 'A failed withdrawal cannot be marked sent' });
      const upd = db.prepare("UPDATE mobile_money_withdrawals SET status = 'completed', reason = NULL, updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status NOT IN ('completed', 'failed')").run(row.id);
      if (upd.changes !== 1) return res.status(409).json({ error: 'This withdrawal cannot be marked sent' });
      const u = getUser(row.user_id);
      if (u) io.to(String(row.user_id)).emit('mobile_money_update', { type: 'withdrawal', status: 'completed', ref: row.reference, coins: row.coins, amountUgx: row.amount_ugx });
      return res.json({ success: true, status: 'completed' });
    }
    if (action === 'mark_failed') {
      logAdmin('withdrawal_mark_failed', ref, req);
      if (row.status === 'completed') return res.status(409).json({ error: 'A sent withdrawal cannot be refunded' });
      if (row.status === 'failed') return res.status(409).json({ error: 'This withdrawal is already failed and its coins were returned' });
      const done = refundWithdrawal(row, 'Closed by support', row.flw_id, row.status === 'review');
      if (!done) return res.status(409).json({ error: 'This withdrawal cannot be refunded' });
      return res.json({ success: true, status: 'failed' });
    }
    return res.status(400).json({ error: 'Unknown action for a withdrawal' });
  }
  return res.status(400).json({ error: 'Unknown payment type' });
});

// Support allows one user to use a phone number that has many accounts.
app.post('/api/admin/mobile-money/allow', express.json(), (req, res) => {
  if (!adminAuth(req, res)) return;
  logAdmin('phone_allow', (req.body && req.body.username) + ' ' + (req.body && req.body.phone), req);
  const username = String((req.body && req.body.username) || '').trim();
  const phone = normalizeUgandaPhone((req.body && req.body.phone) || '');
  if (!username) return res.status(400).json({ error: 'Enter a username' });
  if (!phone) return res.status(400).json({ error: 'Enter a Uganda mobile money number, for example 0772123456' });
  const target = db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (!target) return res.status(404).json({ error: 'User not found' });
  db.prepare("INSERT OR REPLACE INTO mobile_money_phone_allow (phone, user_id, created_at) VALUES (?, ?, CAST(strftime('%s','now') AS INTEGER))").run(phone, target.id);
  res.json({ success: true, phone, userId: target.id, username: target.username });
});

app.post('/api/admin/mobile-money/unallow', express.json(), (req, res) => {
  if (!adminAuth(req, res)) return;
  logAdmin('phone_unallow', (req.body && req.body.userId) + ' ' + (req.body && req.body.phone), req);
  const userId = String((req.body && req.body.userId) || '');
  const phone = normalizeUgandaPhone((req.body && req.body.phone) || '');
  if (!userId || !phone) return res.status(400).json({ error: 'Need phone and userId' });
  const upd = db.prepare('DELETE FROM mobile_money_phone_allow WHERE phone = ? AND user_id = ?').run(phone, userId);
  if (!upd.changes) return res.status(404).json({ error: 'Allowed phone not found' });
  res.json({ success: true });
});

// Flutterwave webhook. The body is not trusted: each payment is checked with Flutterwave.
function flutterwaveHashOk(given) {
  const expected = process.env.FLW_SECRET_HASH || '';
  if (!expected) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/flutterwave/webhook', express.json({ limit: '1mb' }), async (req, res) => {
  if (!process.env.FLW_SECRET_HASH) return res.status(503).json({ error: 'Webhook is not set up' });
  if (!flutterwaveHashOk(req.headers['verif-hash'])) return res.status(401).json({ error: 'Invalid signature' });
  const event = req.body || {};
  const data = event.data || {};
  // Idempotency: skip events we already handled.
  const eventId = (event.event || '') + ':' + (data.id != null ? data.id : (data.reference || ''));
  try {
    const seen = db.prepare('SELECT 1 FROM processed_webhooks WHERE event_id = ?').get(eventId);
    if (seen) return res.json({ received: true, duplicate: true });
  } catch (e) {}
  try {
    if (event.event === 'charge.completed' && data.id != null) {
      const tx = await flwVerifyTransactionById(data.id);
      if (tx && tx.tx_ref) {
        const row = getDepositByRef(tx.tx_ref);
        if (row) {
          settleDeposit(row, tx);
          const u = getUser(row.user_id);
          if (u) sendReceipt(u, 'Deposit update', 'Your deposit of ' + row.coins + ' coins is ' + (getDepositByRef(row.tx_ref).status) + '.');
        }
      }
    } else if (event.event === 'transfer.completed' && data.id != null && data.reference) {
      const row = getWithdrawalByRef(String(data.reference));
      if (row && (!row.flw_id || String(row.flw_id) === String(data.id))) {
        const transfer = await flwGetTransfer(data.id);
        settleWithdrawal(row, transfer, String(data.id));
      }
    }
    try { db.prepare('INSERT OR IGNORE INTO processed_webhooks (event_id, event_type) VALUES (?, ?)').run(eventId, event.event || ''); } catch (e) {}
    res.json({ received: true });
  } catch (err) {
    res.status(500).json({ error: 'Webhook not processed' });
  }
});

// --- Two-factor authentication (TOTP, RFC 6238) ---

const TOTP_PERIOD = 30;

function base32Encode(buf) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totpForStep(secret, step) {
  const key = base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 1000000).padStart(6, '0');
}

// Backup codes: 8 one-time codes per user, stored only as hashes.
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BACKUP_CODE_COUNT = 8;

function normalizeBackupCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashBackupCode(code) {
  return crypto.createHash('sha256').update(normalizeBackupCode(code)).digest('hex');
}

function countBackupCodes(userId) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM two_factor_backup_codes WHERE user_id = ? AND used = 0').get(userId);
  return row ? row.n : 0;
}

function generateBackupCodes(userId) {
  const codes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    let raw = '';
    for (let j = 0; j < 12; j++) raw += BACKUP_ALPHABET[crypto.randomInt(BACKUP_ALPHABET.length)];
    codes.push(raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12));
  }
  db.transaction(() => {
    db.prepare('DELETE FROM two_factor_backup_codes WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO two_factor_backup_codes (user_id, code_hash) VALUES (?, ?)');
    for (const c of codes) ins.run(userId, hashBackupCode(c));
  })();
  return codes;
}

function consumeBackupCode(userId, code) {
  const norm = normalizeBackupCode(code);
  if (!/^[A-Z2-9]{12}$/.test(norm)) return false;
  const hash = hashBackupCode(norm);
  const row = db.prepare('SELECT id FROM two_factor_backup_codes WHERE user_id = ? AND code_hash = ? AND used = 0').get(userId, hash);
  if (!row) return false;
  const upd = db.prepare('UPDATE two_factor_backup_codes SET used = 1 WHERE id = ? AND used = 0').run(row.id);
  return upd.changes === 1;
}

// Check a 6-digit code for the current, previous or next 30-second step.
// A code can be used only once.
function verifyTotp(user, code) {
  if (!user || !user.totp_secret) return false;
  code = String(code || '').trim();
  if (!/^\d{6}$/.test(code)) return false;
  const nowStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD);
  const lastStep = user.totp_last_step || 0;
  for (const step of [nowStep - 1, nowStep, nowStep + 1]) {
    if (step <= lastStep) continue;
    const expected = totpForStep(user.totp_secret, step);
    if (crypto.timingSafeEqual(Buffer.from(code), Buffer.from(expected))) {
      db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, user.id);
      return true;
    }
  }
  return false;
}

// Build the setup data (secret, key URL and QR image) for a new authenticator app key
function buildTwoFaSetup(user, secret) {
  const label = encodeURIComponent('StakeArena:' + user.username);
  const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=StakeArena&digits=6&period=30`;
  let qrSvg = '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(otpauthUrl);
    qr.make();
    qrSvg = qr.createSvgTag({ cellSize: 4, margin: 2 });
  } catch (e) {
    qrSvg = '';
  }
  return { secret, otpauthUrl, qrSvg };
}

// Check the account password. This never touches backup codes.
async function verifyAccountPassword(user, password) {
  if (!password) return 'Enter your account password';
  let okPw = false;
  try { okPw = await bcrypt.compare(String(password), user.password_hash || ''); } catch (e) { okPw = false; }
  if (!okPw) return 'Wrong password';
  return null;
}

// Start 2FA setup: make a new secret for the user's authenticator app
app.post('/api/2fa/setup', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  if (user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is already on' });
  const secret = base32Encode(crypto.randomBytes(20));
  db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0 WHERE id = ?').run(secret, user.id);
  res.json(buildTwoFaSetup(user, secret));
});

// Turn on 2FA after the user proves the app gives the right code
app.post('/api/2fa/enable', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  if (user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is already on' });
  if (!user.totp_secret) return res.status(400).json({ error: 'Start 2FA setup first' });
  const code = String((req.body && req.body.code) || '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app' });
  if (!verifyTotp(user, code)) return res.status(400).json({ error: 'Wrong or expired code' });
  db.prepare('UPDATE users SET totp_enabled = 1, totp_waived = 0 WHERE id = ?').run(user.id);
  const recoveryCodes = generateBackupCodes(user.id);
  const fresh = getUser(user.id);
  res.json({
    success: true,
    recoveryCodes,
    user: Object.assign(userBalances(fresh), { two_factor_enabled: true, two_factor_waived: false, two_factor_recovery_left: countBackupCodes(user.id) }),
  });
});

// Make a new set of backup codes. Needs a code from the authenticator app.
// Old backup codes stop working.
app.post('/api/2fa/backup-codes', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  if (!user.totp_enabled) return res.status(400).json({ error: 'Turn on two-factor authentication first' });
  const code = String((req.body && req.body.code) || '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app' });
  if (!verifyTotp(user, code)) return res.status(400).json({ error: 'Wrong or expired code' });
  const recoveryCodes = generateBackupCodes(user.id);
  res.json({ success: true, recoveryCodes, two_factor_recovery_left: countBackupCodes(user.id) });
});

// Turn off 2FA with the account password and one backup code.
// The account can then withdraw without a code until 2FA is turned on again.
app.post('/api/2fa/disable', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  if (!user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is off' });
  const { password, code } = req.body || {};
  // A wrong password does not use up a backup code.
  const pwErr = await verifyAccountPassword(user, password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  // Use the backup code and change the account in one transaction.
  const done = db.transaction(() => {
    if (!consumeBackupCode(user.id, code)) return false;
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = 0, totp_waived = 1 WHERE id = ?').run(user.id);
    db.prepare('DELETE FROM two_factor_backup_codes WHERE user_id = ?').run(user.id);
    return true;
  })();
  if (!done) return res.status(400).json({ error: 'Wrong or used backup code' });
  const fresh = getUser(user.id);
  res.json({
    success: true,
    user: Object.assign(userBalances(fresh), { two_factor_enabled: false, two_factor_waived: true, two_factor_recovery_left: 0 }),
  });
});

// Reset 2FA with the account password and one backup code.
// Makes a new key and QR code. Old backup codes stop working.
app.post('/api/2fa/reset', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  if (!user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is off' });
  const { password, code } = req.body || {};
  // A wrong password does not use up a backup code.
  const pwErr = await verifyAccountPassword(user, password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  const secret = base32Encode(crypto.randomBytes(20));
  // Use the backup code and change the account in one transaction.
  const done = db.transaction(() => {
    if (!consumeBackupCode(user.id, code)) return false;
    db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0, totp_waived = 1 WHERE id = ?').run(secret, user.id);
    db.prepare('DELETE FROM two_factor_backup_codes WHERE user_id = ?').run(user.id);
    return true;
  })();
  if (!done) return res.status(400).json({ error: 'Wrong or used backup code' });
  res.json(Object.assign({ success: true }, buildTwoFaSetup(user, secret)));
});

// --- Withdrawal to Mobile Money Uganda ---

app.post('/api/withdraw', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const configError = mobileMoneyConfigError();
  if (configError) return res.status(503).json({ error: configError });
  const { amount, code, phone, network } = req.body || {};
  const rgErr = responsibleGamingError(user, 0);
  if (rgErr) return res.status(400).json({ error: rgErr });
  // 2FA is needed for new users. If the user turned 2FA off with a backup code, no code is needed.
  if (!user.totp_enabled && !user.totp_waived) return res.status(400).json({ error: 'Set up two-factor authentication before you withdraw' });
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt <= 0) return res.status(400).json({ error: 'Invalid amount' });
  const rawCode = String(code || '').trim();
  if (user.totp_enabled && !rawCode) return res.status(400).json({ error: 'Enter your authenticator code or a backup code' });
  const net = String(network || '').toUpperCase();
  if (!MOBILE_MONEY_NETWORKS.includes(net)) return res.status(400).json({ error: 'Choose MTN or Airtel Money' });
  const msisdn = normalizeUgandaPhone(phone);
  if (!msisdn) return res.status(400).json({ error: 'Enter a Uganda mobile money number, for example 0772123456' });
  const fee = Math.floor(amt * 0.05);
  const netAmount = amt - fee;
  const amountUgx = netAmount * UGX_PER_COIN;
  if (amountUgx < 1) return res.status(400).json({ error: 'The amount is too small to send' });
  // Check the limits before coins are held, a code is used, or a payout starts.
  const limitError = withdrawLimitError(user.id, msisdn, amountUgx);
  if (limitError) return res.status(400).json({ error: limitError });
  const phoneError = phoneAccountLimitError(user.id, msisdn);
  if (phoneError) return res.status(400).json({ error: phoneError });
  const waitSec = moneyRateWait('withdraw:' + user.id, MONEY_ACTION_MAX, MONEY_ACTION_WINDOW_MS);
  if (waitSec) return res.status(429).json({ error: moneyRateMessage(waitSec) });
  // Do not start a second payout while an earlier one is still unclear at Flutterwave.
  // The user could get paid twice if the first transfer did go through.
  const unclear = db.prepare("SELECT 1 FROM mobile_money_withdrawals WHERE user_id = ? AND status IN ('new', 'sending', 'unknown') AND flw_id IS NULL LIMIT 1").get(user.id);
  if (unclear) return res.status(409).json({ error: 'Your last withdrawal is still being checked. Please wait before you withdraw again.' });
  const reference = 'sa-wd-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const isBackup = user.totp_enabled && !/^\d{6}$/.test(rawCode);
  const backupHash = isBackup ? hashBackupCode(rawCode) : null;
  // Check the code, take the coins and save the withdrawal in one transaction.
  // A failed check does not use up a backup code and does not take coins.
  let withdrawError = null;
  const done = db.transaction(() => {
    const row = db.prepare('SELECT main_balance FROM users WHERE id = ?').get(user.id);
    if (!row || row.main_balance < amt) { withdrawError = 'Not enough main balance'; return false; }
    if (user.totp_enabled) {
      // A 6-digit code is checked against the authenticator app.
      // Any other code is checked against the one-time backup codes.
      const codeOk = /^\d{6}$/.test(rawCode) ? verifyTotp(user, rawCode) : consumeBackupCode(user.id, rawCode);
      if (!codeOk) { withdrawError = 'Wrong or expired code'; return false; }
    }
    const upd = db.prepare('UPDATE users SET main_balance = main_balance - ? WHERE id = ? AND main_balance >= ?').run(amt, user.id, amt);
    if (upd.changes !== 1) { withdrawError = 'Not enough main balance'; return false; }
    db.prepare("INSERT INTO mobile_money_withdrawals (user_id, reference, coins, fee_coins, net_coins, amount_ugx, phone, network, backup_code_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')")
      .run(user.id, reference, amt, fee, netAmount, amountUgx, msisdn, net, backupHash);
    addTransaction(user.id, 'withdrawal_request', amt, `Mobile Money withdrawal: ${amt} coins (fee: ${fee}, net: ${netAmount} coins = ${amountUgx} UGX)`);
    return true;
  })();
  if (!done) return res.status(400).json({ error: withdrawError || 'Withdrawal failed' });
  // Mark the withdrawal as sending before the network call, so it is never sent twice.
  db.prepare("UPDATE mobile_money_withdrawals SET status = 'sending', updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE reference = ? AND status = 'new'").run(reference);
  const row = getWithdrawalByRef(reference);
  let resultRow = row;
  let status = 'pending';
  let message = 'Withdrawal is being sent to your mobile money wallet.';
  try {
    const transfer = await flwCreateTransfer({
      reference,
      amountUgx,
      phone: msisdn,
      network: net,
      name: user.username,
      narration: 'StakeArena withdrawal',
    });
    resultRow = settleWithdrawal(row, transfer, String(transfer.id));
    if (resultRow.status === 'failed') {
      const fresh = getUser(user.id);
      return res.status(400).json({ error: 'Mobile money transfer failed: ' + (resultRow.reason || 'try again') + '. Your coins were returned.', two_factor_recovery_left: countBackupCodes(user.id), user: userBalances(fresh) });
    }
    if (resultRow.status === 'completed') message = 'Withdrawal sent to your mobile money wallet.';
  } catch (err) {
    if (err instanceof FlwError && !err.ambiguous) {
      refundWithdrawal(row, err.message, null);
      resultRow = getWithdrawalByRef(reference);
      if (resultRow.status === 'failed') {
        const fresh = getUser(user.id);
        return res.status(400).json({ error: 'Mobile Money: ' + err.message + ' Your coins were returned.', two_factor_recovery_left: countBackupCodes(user.id), user: userBalances(fresh) });
      }
    } else {
      // No clear answer. Coins stay held. The webhook or the background check settles it later.
      db.prepare("UPDATE mobile_money_withdrawals SET status = 'unknown', reason = 'NO_RESPONSE', updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE reference = ? AND status = 'sending'").run(reference);
      message = 'Withdrawal is being processed. Check your mobile money wallet and your balance again in a few minutes.';
    }
  }
  const fresh = getUser(user.id);
  res.json({ success: true, message, fee, netAmount, amountUgx, two_factor_recovery_left: countBackupCodes(user.id), user: userBalances(fresh) });
});

// --- Move Coins Between Main and Stake ---

app.post('/api/transfer', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  const { from, to, amount } = req.body || {};
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt <= 0) return res.status(400).json({ error: 'Invalid amount' });
  const valid = (from === 'main' && to === 'stake') || (from === 'stake' && to === 'main');
  if (!valid) return res.status(400).json({ error: 'Invalid transfer' });
  const done = db.transaction(() => {
    const upd = from === 'main'
      ? db.prepare('UPDATE users SET main_balance = main_balance - ?, stake_balance = stake_balance + ? WHERE id = ? AND main_balance >= ?').run(amt, amt, userId, amt)
      : db.prepare('UPDATE users SET stake_balance = stake_balance - ?, main_balance = main_balance + ? WHERE id = ? AND stake_balance >= ?').run(amt, amt, userId, amt);
    if (upd.changes !== 1) return false;
    addTransaction(userId, from === 'main' ? 'move_in' : 'move_out', amt, from === 'main' ? 'Moved to stake balance' : 'Moved to main balance');
    return true;
  })();
  if (!done) return res.status(400).json({ error: from === 'main' ? 'Not enough main balance' : 'Not enough stake balance' });
  res.json({ success: true, user: userBalances(getUser(userId)) });
});

// --- Responsible gaming endpoints ---
app.get('/api/responsible-gaming', (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  res.json({
    dailyLossLimit: user.daily_loss_limit || 0,
    selfExcluded: !!user.self_excluded,
    selfExcludedUntil: user.self_excluded_until || 0,
  });
});

app.post('/api/responsible-gaming', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const body = req.body || {};
  if (body.dailyLossLimit !== undefined) {
    const n = Number(body.dailyLossLimit);
    if (!Number.isInteger(n) || n < 0 || n > 1000000) return res.status(400).json({ error: 'Invalid daily loss limit' });
    db.prepare('UPDATE users SET daily_loss_limit = ? WHERE id = ?').run(n, user.id);
  }
  if (body.selfExcludeDays !== undefined) {
    const days = Number(body.selfExcludeDays);
    if (!Number.isInteger(days) || days < 0 || days > 365) return res.status(400).json({ error: 'Invalid self-exclusion length' });
    if (days > 0) {
      const until = Math.floor(Date.now() / 1000) + days * 86400;
      db.prepare('UPDATE users SET self_excluded = 1, self_excluded_until = ? WHERE id = ?').run(until, user.id);
    } else {
      db.prepare('UPDATE users SET self_excluded = 0, self_excluded_until = 0 WHERE id = ?').run(user.id);
    }
  }
  const fresh = getUser(user.id);
  res.json({ dailyLossLimit: fresh.daily_loss_limit || 0, selfExcluded: !!fresh.self_excluded, selfExcludedUntil: fresh.self_excluded_until || 0 });
});

// --- Chat moderation: report a message ---
app.post('/api/chat/report', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const { gameId, reportedUser, message, reason } = req.body || {};
  if (!message || typeof message !== 'string') return res.status(400).json({ error: 'Message required' });
  db.prepare('INSERT INTO chat_reports (reporter_id, reported_user, game_id, message, reason) VALUES (?, ?, ?, ?, ?)').run(
    user.id, reportedUser || null, gameId || null, String(message).slice(0, 500), String(reason || '').slice(0, 200)
  );
  res.json({ success: true });
});


// --- Single-Player Games (server keeps balances and holds the stake) ---

app.post('/api/single-game/start', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  const { game, stake } = req.body || {};
  const players = Math.max(2, Math.min(4, Number.isInteger(req.body && req.body.players) ? req.body.players : 2));
  const rgErr = responsibleGamingError(user, Number(stake) || 0);
  if (rgErr) return res.status(400).json({ error: rgErr });
  if (!GAME_LABELS[game]) return res.status(400).json({ error: 'Invalid game' });
  const amount = Number(stake);
  // Matatu and Chess are free-only to avoid fake payouts
  if ((game === 'matatu' || game === 'chess') && amount !== 0) {
    return res.status(400).json({ error: 'Matatu and Chess are free-only' });
  }
  if (amount === 0) {
    // Free game: no stake, no session needed
    return res.json({ gameId: null, stake: 0, user: userBalances(user) });
  }
  if (!Number.isInteger(amount) || amount < MIN_STAKE || amount > MAX_STAKE) {
    return res.status(400).json({ error: `Stake must be between ${MIN_STAKE} and ${MAX_STAKE} coins` });
  }
  const gameId = 'sp' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  const err = db.transaction(() => {
    // Refund any earlier unfinished single-player stake for this user
    const actives = db.prepare("SELECT * FROM single_games WHERE user_id = ? AND status = 'active'").all(userId);
    for (const s of actives) refundSingleSession(s);
    const upd = db.prepare('UPDATE users SET stake_balance = stake_balance - ? WHERE id = ? AND stake_balance >= ?').run(amount, userId, amount);
    if (upd.changes !== 1) return 'Not enough stake balance';
    db.prepare('INSERT INTO single_games (id, user_id, game, stake, status, players) VALUES (?, ?, ?, ?, ?, ?)').run(gameId, userId, game, amount, 'active', game === 'ludo' ? players : 2);
    return null;
  })();
  if (err) return res.status(400).json({ error: err });
    res.json({ gameId, stake: amount, user: userBalances(getUser(userId)) });
});

// Serve a new server-generated dice roll for a paid solo Ludo game and save it
app.post('/api/single-game/dice', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const { gameId } = req.body || {};
  if (!gameId) return res.status(400).json({ error: 'Game ID required' });
  const session = db.prepare('SELECT * FROM single_games WHERE id = ? AND user_id = ?').get(gameId, user.id);
  if (!session) return res.status(404).json({ error: 'Game not found' });
  if (session.status !== 'active') return res.status(409).json({ error: 'Game not active' });
  const dice = Math.floor(Math.random() * 6) + 1;
  let arr = [];
  if (session.dice_json) {
    try { arr = JSON.parse(session.dice_json) || []; } catch (e) { arr = []; }
  }
  arr.push(dice);
  db.prepare('UPDATE single_games SET dice_json = ? WHERE id = ?').run(JSON.stringify(arr), gameId);
  res.json({ dice });
});

app.post('/api/single-game/finish', express.json(), (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const userId = user.id;
  const { game, result, gameId, moveLog } = req.body || {};
  if (!GAME_LABELS[game]) return res.status(400).json({ error: 'Invalid game' });
  if (!['win', 'lose', 'draw'].includes(result)) return res.status(400).json({ error: 'Invalid result' });
  // Solo Ludo results are verified from the move log instead of trusting the client.
  if (game === 'ludo') {
    let players = 2;
    let paidSession = null;
    if (gameId) {
      const sg = db.prepare('SELECT user_id, game, players, stake, created_at FROM single_games WHERE id = ?').get(gameId);
      if (sg && sg.user_id !== userId) return res.status(404).json({ error: 'Game not found' });
      if (sg && sg.game === 'ludo') { players = Math.max(2, Math.min(4, sg.players || 2)); paidSession = sg; }
    } else if (Number.isInteger(req.body && req.body.players)) {
      players = Math.max(2, Math.min(4, req.body.players));
    }
    // A paid game must use the saved server dice and cannot claim time-up before the quickest game time.
    const winner = replayLudoResult(moveLog, gameId, players, paidSession, Math.floor(Date.now() / 1000));
    if (winner === null) return res.status(400).json({ error: 'Invalid game record' });
    const verified = winner === 'draw' ? 'draw' : (winner === 0 ? 'win' : 'lose');
    if (verified !== result) return res.status(400).json({ error: 'Result does not match game' });
  }
  if (!gameId) {
    // Free single-player game: record history and achievements only
    // The result comes from the browser, so it is not checked for challenges or tournaments
    recordGameResult(userId, game, result, 0, null, false);
    return res.json({ success: true, stake: 0, user: userBalances(getUser(userId)) });
  }
  const session = db.prepare('SELECT * FROM single_games WHERE id = ?').get(gameId);
  if (!session || session.user_id !== userId || session.game !== game) return res.status(404).json({ error: 'Game not found' });
  if (session.status !== 'active') return res.status(409).json({ error: 'Game already finished' });
  const payout = result === 'win' ? session.stake * 2 : result === 'draw' ? session.stake : 0;
  const done = db.transaction(() => {
    const upd = db.prepare("UPDATE single_games SET status = 'finished' WHERE id = ? AND status = 'active'").run(session.id);
    if (upd.changes !== 1) return false;
    const netPayout = result === 'win' ? Math.floor(payout * 0.95) : payout;
    if (payout > 0) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(netPayout, userId);
    // Solo results come from a client move log, so they do not count as checked
    recordGameResult(userId, game, result, session.stake, null, false);
    if (session.stake > 0 && result !== 'draw') {
      if (result === 'win') {
        addTransaction(userId, 'win', netPayout, `Won ${GAME_LABELS[game]} game (stake: ${session.stake}, fee: ${payout - netPayout}, net: ${netPayout})`);
      } else {
        addTransaction(userId, 'stake_loss', session.stake, `Lost ${GAME_LABELS[game]} game`);
      }
    }
    return true;
  })();
  if (!done) return res.status(409).json({ error: 'Game already finished' });
  res.json({ success: true, stake: session.stake, user: userBalances(getUser(userId)) });
});

// --- Friends ---

app.get('/api/friends', (req, res) => {
  const userId = req.query.userId;
  const friends = db.prepare(`
    SELECT u.id, u.username, u.avatar, u.avatar_color, f.status
    FROM friends f
    JOIN users u ON (u.id = f.friend_id OR u.id = f.user_id)
    WHERE (f.user_id = ? OR f.friend_id = ?) AND u.id != ?
  `).all(userId, userId, userId);
  res.json({ friends });
});

app.post('/api/friend-request', express.json(), (req, res) => {
  const { fromId, toUsername } = req.body;
  const toUser = db.prepare('SELECT * FROM users WHERE username = ?').get(toUsername);
  if (!toUser) return res.status(404).json({ error: 'User not found' });
  if (toUser.id === fromId) return res.status(400).json({ error: 'Cannot add yourself' });
  try {
    db.prepare('INSERT INTO friends (user_id, friend_id, status) VALUES (?, ?, ?)').run(fromId, toUser.id, 'pending');
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: 'Friend request already sent' });
  }
});

app.post('/api/friend-accept', express.json(), (req, res) => {
  const { userId, friendId } = req.body;
  db.prepare("UPDATE friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ?").run(friendId, userId);
  res.json({ success: true });
});

// --- Leaderboard ---

app.get('/api/leaderboard', (req, res) => {
  const leaders = db.prepare(`
    SELECT u.username, u.avatar, u.avatar_color,
      (SELECT COUNT(*) FROM game_history WHERE user_id = u.id AND result = 'win') as wins,
      (SELECT COUNT(*) FROM game_history WHERE user_id = u.id) as games,
      (u.main_balance + u.stake_balance) as total_balance
    FROM users u
    ORDER BY wins DESC, total_balance DESC
    LIMIT 20
  `).all();
  res.json({ leaders });
});

// --- Game History ---

app.get('/api/game-history', (req, res) => {
  const userId = req.query.userId;
  const history = db.prepare('SELECT * FROM game_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').all(userId);
  res.json({ history });
});

// --- Achievements ---

app.get('/api/achievements', (req, res) => {
  const userId = req.query.userId;
  const ach = db.prepare('SELECT achievement_key, unlocked_at FROM achievements WHERE user_id = ?').all(userId);
  const achDefs = {
    first_game: 'Play your first game',
    first_win: 'Win your first game',
    five_wins: 'Win 5 games',
    ten_games: 'Play 10 games',
    high_roller: 'Reach 2000 total balance',
  };
  const result = Object.keys(achDefs).map(key => ({
    key,
    description: achDefs[key],
    unlocked: ach.some(a => a.achievement_key === key),
    unlocked_at: ach.find(a => a.achievement_key === key)?.unlocked_at,
  }));
  res.json({ achievements: result });
});

// --- Private Rooms ---

app.post('/api/create-room', express.json(), (req, res) => {
  const { userId, game, stake, password } = req.body;
  const code = Math.random().toString(36).substr(2, 6).toUpperCase();
  const roomId = 'room-' + Date.now();
  db.prepare('INSERT INTO private_rooms (id, code, host_id, game, stake, password) VALUES (?, ?, ?, ?, ?, ?)').run(
    roomId, code, userId, game, stake, password || null
  );
  res.json({ roomId, code });
});

app.post('/api/join-room', express.json(), (req, res) => {
  const { code, password } = req.body;
  const room = db.prepare('SELECT * FROM private_rooms WHERE code = ? AND status = ?').get(code, 'waiting');
  if (!room) return res.status(404).json({ error: 'Room not found or already started' });
  if (room.password && room.password !== password) {
    return res.status(403).json({ error: 'Wrong password' });
  }
  res.json({ room });
});

// --- Tournaments ---

// Helper: get the user id from the Authorization token, or send 401
function authUserId(req, res) {
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'No token' });
    return null;
  }
  try {
    return jwt.verify(token, JWT_SECRET).id;
  } catch (err) {
    res.status(401).json({ error: 'Invalid token' });
    return null;
  }
}

// Helper: get the user from the token, or send 401 / 404
function authUser(req, res) {
  const userId = authUserId(req, res);
  if (!userId) return null;
  const user = getUser(userId);
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return null;
  }
  return user;
}

// Helper: read an optional unix time in seconds. Returns null if absent, NaN if bad.
function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}

// Helper: read the user id from an optional token. Returns null if the token is absent or bad.
function optionalUserId(req) {
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET).id;
  } catch (err) {
    return null;
  }
}

app.get('/api/tournaments', (req, res) => {
  try {
    const userId = optionalUserId(req);
    const rows = db.prepare(`
      SELECT t.*,
        (SELECT COUNT(*) FROM tournament_entries e WHERE e.tournament_id = t.id) AS players
      FROM tournaments t
      ORDER BY t.created_at DESC
    `).all();
    const mine = userId
      ? db.prepare('SELECT tournament_id, score, games_played FROM tournament_entries WHERE user_id = ?').all(userId)
      : [];
    const byId = new Map(mine.map(e => [e.tournament_id, e]));
    const tournaments = rows.map(t => {
      const e = byId.get(t.id);
      return { ...t, joined: !!e, my_score: e ? e.score : 0, my_games_played: e ? e.games_played : 0 };
    });
    res.json({ tournaments });
  } catch (err) {
    console.error('Tournament list error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/tournaments/create', express.json(), (req, res) => {
  try {
    const user = authUser(req, res);
    if (!user) return;
    const { name, game, entryFee, maxPlayers, startsAt, endsAt } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Name required' });
    if (name.trim().length > 60) return res.status(400).json({ error: 'Name too long' });
    if (!GAME_LABELS[game]) return res.status(400).json({ error: 'Invalid game' });
    const fee = Number(entryFee ?? 0);
    if (!Number.isInteger(fee) || fee < 0 || fee > MAX_STAKE) return res.status(400).json({ error: `Entry fee must be between 0 and ${MAX_STAKE}` });
    if (fee > 0 && (game === 'matatu' || game === 'chess')) return res.status(400).json({ error: 'Matatu and Chess tournaments must be free' });
    const max = Number(maxPlayers ?? 8);
    if (!Number.isInteger(max) || max < 2 || max > 64) return res.status(400).json({ error: 'maxPlayers must be between 2 and 64' });
    const starts = parseTimestamp(startsAt);
    const ends = parseTimestamp(endsAt);
    if (Number.isNaN(starts)) return res.status(400).json({ error: 'Invalid startsAt' });
    if (Number.isNaN(ends)) return res.status(400).json({ error: 'Invalid endsAt' });
    if (ends === null) return res.status(400).json({ error: 'endsAt required' });
    const now = Math.floor(Date.now() / 1000);
    if (ends <= now) return res.status(400).json({ error: 'endsAt must be in the future' });
    if (starts !== null && starts >= ends) return res.status(400).json({ error: 'startsAt must be before endsAt' });
    // Limit one player to 5 active tournaments
    const active = db.prepare("SELECT COUNT(*) AS c FROM tournaments WHERE created_by = ? AND status IN ('open', 'full') AND (ends_at IS NULL OR ends_at > ?)").get(user.id, now).c;
    if (active >= 5) return res.status(400).json({ error: 'Too many active tournaments' });
    const id = 'tour-' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    db.prepare('INSERT INTO tournaments (id, name, game, entry_fee, max_players, status, prize_pool, starts_at, ends_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, name.trim(), game, fee, max, 'open', 0, starts, ends, user.id
    );
    const tournament = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
    res.json({ success: true, tournament });
  } catch (err) {
    console.error('Tournament create error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/tournaments/join', express.json(), (req, res) => {
  try {
    const user = authUser(req, res);
    if (!user) return;
    const userId = user.id;
    const { tournamentId } = req.body || {};
    const t = db.prepare('SELECT id FROM tournaments WHERE id = ?').get(tournamentId);
    if (!t) return res.status(404).json({ error: 'Tournament not found' });
    const err = db.transaction(() => {
      // Tell a player who already joined before checking the status or the capacity
      const existing = db.prepare('SELECT 1 FROM tournament_entries WHERE tournament_id = ? AND user_id = ?').get(t.id, userId);
      if (existing) return 'Already joined';
      const cur = db.prepare('SELECT status, entry_fee, max_players, starts_at, ends_at FROM tournaments WHERE id = ?').get(t.id);
      if (cur.status !== 'open') return 'Tournament is not open';
      const now = Math.floor(Date.now() / 1000);
      if (cur.ends_at && cur.ends_at <= now) return 'Tournament ended';
      if (cur.starts_at && cur.starts_at > now) return 'Tournament not started';
      const count = db.prepare('SELECT COUNT(*) as c FROM tournament_entries WHERE tournament_id = ?').get(t.id).c;
      if (count >= cur.max_players) return 'Tournament is full';
      const fee = cur.entry_fee || 0;
      if (fee > 0) {
        const upd = db.prepare('UPDATE users SET main_balance = main_balance - ? WHERE id = ? AND main_balance >= ?').run(fee, userId, fee);
        if (upd.changes !== 1) return 'Not enough main balance';
      }
      db.prepare('INSERT INTO tournament_entries (tournament_id, user_id) VALUES (?, ?)').run(t.id, userId);
      db.prepare('UPDATE tournaments SET prize_pool = prize_pool + ? WHERE id = ?').run(fee, t.id);
      if (count + 1 >= cur.max_players) db.prepare("UPDATE tournaments SET status = 'full' WHERE id = ?").run(t.id);
      return null;
    })();
    if (err) return res.status(400).json({ error: err });
    res.json({ success: true, tournament: db.prepare('SELECT * FROM tournaments WHERE id = ?').get(t.id), user: userBalances(getUser(userId)) });
  } catch (err) {
    console.error('Tournament join error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/tournaments/claim', express.json(), (req, res) => {
  try {
    const user = authUser(req, res);
    if (!user) return;
    const userId = user.id;
    const { tournamentId } = req.body || {};
    const t = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(tournamentId);
    if (!t) return res.status(404).json({ error: 'Tournament not found' });
    if (t.status === 'refunded') return res.status(400).json({ error: 'Tournament refunded' });
    if (!t.winner_id) return res.status(400).json({ error: 'Winner not set' });
    if (t.winner_id !== userId) return res.status(403).json({ error: 'Not the winner' });
    if (t.status === 'paid') return res.status(400).json({ error: 'Prize already claimed' });
    if (t.status !== 'finished') return res.status(400).json({ error: 'Prize not ready' });
    const prize = t.prize_pool || 0;
    const done = db.transaction(() => {
      const upd = db.prepare("UPDATE tournaments SET status = 'paid' WHERE id = ? AND status = 'finished'").run(t.id);
      if (upd.changes !== 1) return false;
      if (prize > 0) {
        db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(prize, userId);
        addTransaction(userId, 'tournament_prize', prize, 'Tournament prize: ' + t.name);
      }
      return true;
    })();
    if (!done) return res.status(400).json({ error: 'Prize already claimed' });
    res.json({ success: true, amount: prize, user: userBalances(getUser(userId)) });
  } catch (err) {
    console.error('Tournament claim error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Tournament entries (for bracket/leaderboard view) ---
app.get('/api/tournaments/:id/entries', (req, res) => {
  try {
    const t = db.prepare('SELECT id, name, game, status, winner_id, prize_pool FROM tournaments WHERE id = ?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Tournament not found' });
    const entries = db.prepare('SELECT e.user_id, u.username, e.score, e.games_played FROM tournament_entries e LEFT JOIN users u ON u.id = e.user_id WHERE e.tournament_id = ? ORDER BY e.score DESC, e.games_played DESC').all(req.params.id);
    res.json({ tournament: t, entries });
  } catch (err) {
    console.error('Tournament entries error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Daily Challenges ---

app.get('/api/daily-challenges', (req, res) => {
  try {
    const userId = optionalUserId(req);
    const now = Math.floor(Date.now() / 1000);
    const rows = db.prepare('SELECT * FROM daily_challenges WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC').all(now);
    const mine = userId
      ? db.prepare('SELECT challenge_id, progress, completed, claimed FROM user_challenges WHERE user_id = ?').all(userId)
      : [];
    const byId = new Map(mine.map(u => [u.challenge_id, u]));
    const challenges = rows.map(c => {
      const u = byId.get(c.id);
      return {
        ...c,
        joined: !!u,
        my_progress: u ? u.progress : 0,
        my_completed: u ? u.completed : 0,
        my_claimed: u ? u.claimed : 0,
      };
    });
    res.json({ challenges });
  } catch (err) {
    console.error('Daily challenge list error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/daily-challenges/create', express.json(), (req, res) => {
  try {
    // Rewards add main balance, so only an admin may create a challenge
    if (!process.env.ADMIN_KEY || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) {
      return res.status(403).json({ error: 'Admin key required' });
    }
    logAdmin('daily_challenge_create', (req.body && req.body.title) || '', req);
    const { title, description, target, reward, game, challengeType, expiresAt } = req.body || {};
    if (!title || typeof title !== 'string' || !title.trim()) return res.status(400).json({ error: 'Title required' });
    if (title.trim().length > 100) return res.status(400).json({ error: 'Title too long' });
    if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 300)) {
      return res.status(400).json({ error: 'Invalid description' });
    }
    const tgt = Number(target);
    if (!Number.isInteger(tgt) || tgt < 1 || tgt > 1000) return res.status(400).json({ error: 'Target must be between 1 and 1000' });
    const rew = Number(reward ?? 0);
    if (!Number.isInteger(rew) || rew < 0 || rew > 10000) return res.status(400).json({ error: 'Reward must be between 0 and 10000' });
    if (game && !GAME_LABELS[game]) return res.status(400).json({ error: 'Invalid game' });
    const type = challengeType || 'games';
    if (type !== 'games' && type !== 'wins') return res.status(400).json({ error: 'Invalid challenge type' });
    const exp = parseTimestamp(expiresAt);
    if (Number.isNaN(exp)) return res.status(400).json({ error: 'Invalid expiresAt' });
    const id = 'dc-' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    db.prepare('INSERT INTO daily_challenges (id, title, description, target, reward, game, challenge_type, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, title.trim(), description || null, tgt, rew, game || null, type, exp
    );
    const challenge = db.prepare('SELECT * FROM daily_challenges WHERE id = ?').get(id);
    res.json({ success: true, challenge });
  } catch (err) {
    console.error('Daily challenge create error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/daily-challenges/join', express.json(), (req, res) => {
  try {
    const user = authUser(req, res);
    if (!user) return;
    const userId = user.id;
    const { challengeId } = req.body || {};
    const out = db.transaction(() => {
      const ch = db.prepare('SELECT * FROM daily_challenges WHERE id = ?').get(challengeId);
      if (!ch) return { status: 404, error: 'Challenge not found' };
      const existing = db.prepare('SELECT 1 FROM user_challenges WHERE user_id = ? AND challenge_id = ?').get(userId, ch.id);
      if (existing) return { status: 400, error: 'Already joined' };
      const now = Math.floor(Date.now() / 1000);
      if (ch.expires_at && ch.expires_at <= now) return { status: 400, error: 'Challenge expired' };
      db.prepare('INSERT INTO user_challenges (user_id, challenge_id) VALUES (?, ?)').run(userId, ch.id);
      return { challenge: ch };
    })();
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.json({ success: true, challenge: out.challenge });
  } catch (err) {
    console.error('Daily challenge join error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/daily-challenges/claim', express.json(), (req, res) => {
  try {
    const user = authUser(req, res);
    if (!user) return;
    const userId = user.id;
    const { challengeId } = req.body || {};
    const ch = db.prepare('SELECT * FROM daily_challenges WHERE id = ?').get(challengeId);
    if (!ch) return res.status(404).json({ error: 'Challenge not found' });
    const uc = db.prepare('SELECT * FROM user_challenges WHERE user_id = ? AND challenge_id = ?').get(userId, ch.id);
    if (!uc) return res.status(404).json({ error: 'Challenge not joined' });
    if (uc.claimed) return res.status(400).json({ error: 'Already claimed' });
    const now = Math.floor(Date.now() / 1000);
    if (ch.expires_at && ch.expires_at <= now) return res.status(400).json({ error: 'Challenge expired' });
    if ((uc.progress || 0) < (ch.target || 0)) return res.status(400).json({ error: 'Challenge not complete' });
    const reward = ch.reward || 0;
    const done = db.transaction(() => {
      const upd = db.prepare('UPDATE user_challenges SET completed = 1, claimed = 1 WHERE id = ? AND claimed = 0').run(uc.id);
      if (upd.changes !== 1) return false;
      if (reward > 0) {
        db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(reward, userId);
        addTransaction(userId, 'challenge_reward', reward, 'Daily challenge reward: ' + ch.title);
      }
      return true;
    })();
    if (!done) return res.status(400).json({ error: 'Already claimed' });
    res.json({ success: true, amount: reward, user: userBalances(getUser(userId)) });
  } catch (err) {
    console.error('Daily challenge claim error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Static Serving ---

// Only these public files can be fetched. Never serve the database, server code or settings.
const PUBLIC_FILES = new Set(['/', '/index.html', '/admin.html', '/socket.io.js', '/icon.svg', '/icon-matatu.svg', '/icon-chess.svg', '/icon-ludo.svg']);
// Locally hosted fonts: only fonts.css and the woff2 font files in the top folder.
const PUBLIC_FONT = /^\/(?:fonts\.css|(?:dmsans|fraunces)-\d+\.woff2)$/;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (PUBLIC_FILES.has(req.path) || PUBLIC_FONT.test(req.path) || req.path.startsWith('/api/')) return next();
  // Allow anything that exists in the public/ folder (Netlify CDN files).
  const pub = path.join(PUBLIC_DIR, req.path.replace(/^\/+/, ''));
  if (pub.startsWith(PUBLIC_DIR) && fs.existsSync(pub) && fs.statSync(pub).isFile()) return next();
  res.status(404).json({ error: 'Not found' });
});

app.use(express.static(STATIC_ROOT, {
  setHeaders: (res, path) => {
    if (/(?:fonts\.css|(?:dmsans|fraunces)-\d+\.woff2)$/.test(path)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
      return;
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
  }
}));
// Also serve files from public/ (Netlify's CDN folder) so legal pages and robots.txt work in local dev too.
if (fs.existsSync(PUBLIC_DIR)) app.use(express.static(PUBLIC_DIR, { setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store'); } }));

// --- Socket.io Game Logic ---

const nicknames = new Map();
const challenges = new Map();
const games = new Map();
const rooms = new Map();
const spectators = new Map();
const matchmakingQueues = new Map(); // key: game:stake -> array of {socketId, userId, username, joinedAt}

function getDbUser(socket) {
  if (socket.userId) return getUser(socket.userId);
  return null;
}

function socketUsername(socketId) {
  for (const [name, sid] of nicknames) if (sid === socketId) return name;
  return null;
}

// --- Ludo state (server is authoritative) ---
const LUDO_START = [0, 13, 26, 39];
const LUDO_SAFE = [0, 8, 13, 21, 26, 34, 39, 47];
const LUDO_HOME_POS = 56;
const LUDO_ONLINE_TIME = Number(process.env.LUDO_ONLINE_TIME) || 300; // seconds
const LUDO_TURN_TIME = Number(process.env.LUDO_TURN_TIME) || 15; // seconds
const BOARD_TURN_TIME = Number(process.env.BOARD_TURN_TIME) || 30; // seconds per turn (Matatu, Chess)

function newLudoState(players) {
  const count = Number.isInteger(players) ? Math.max(2, Math.min(4, players)) : 2;
  return {
    players: count,
    tokens: Array.from({ length: count }, () => [0, 0, 0, 0]),
    turn: 0,
    dice: 0,
    rolled: false,
    sixCount: 0,
    skips: new Array(count).fill(0),
    endsAt: Date.now() + LUDO_ONLINE_TIME * 1000,
    turnEndsAt: Date.now() + LUDO_TURN_TIME * 1000,
  };
}

function ludoAbs(player, pos) {
  return pos <= 50 ? (LUDO_START[player] + pos) % 52 : -1;
}

function ludoScore(st, player) {
  return st.tokens[player].reduce((a, b) => a + b, 0);
}

function ludoMoves(st, player) {
  const res = [];
  st.tokens[player].forEach((pos, token) => {
    if (pos < LUDO_HOME_POS && pos + st.dice <= LUDO_HOME_POS) res.push(token);
  });
  return res;
}

function ludoEndTurn(st) {
  let next = st.turn;
  for (let i = 0; i < st.players; i++) {
    next = (next + 1) % st.players;
    if ((st.skips[next] || 0) < 3) break;
  }
  st.turn = next;
  st.dice = 0;
  st.rolled = false;
  st.sixCount = 0;
  st.turnEndsAt = Date.now() + LUDO_TURN_TIME * 1000;
}

function ludoRoll(st, player, forcedValue) {
  const value = (Number.isInteger(forcedValue) && forcedValue >= 1 && forcedValue <= 6)
    ? forcedValue
    : Math.floor(Math.random() * 6) + 1;
  st.dice = value;
  st.sixCount = value === 6 ? st.sixCount + 1 : 0;
  st.rolled = st.sixCount < 3 && ludoMoves(st, player).length > 0;
  if (!st.rolled) ludoEndTurn(st);
  return { type: 'roll', value, player, turn: st.turn, rolled: st.rolled, sixCount: st.sixCount };
}

function ludoMove(st, player, token) {
  if (!Number.isInteger(token) || token < 0 || token > 3) return null;
  if (player !== st.turn || !st.rolled) return null;
  const from = st.tokens[player][token];
  const to = from + st.dice;
  if (from >= LUDO_HOME_POS || to > LUDO_HOME_POS) return null;
  const dice = st.dice;
  st.tokens[player][token] = to;
  let captured = false;
  if (to <= 50 && !LUDO_SAFE.includes(ludoAbs(player, to))) {
    const abs = ludoAbs(player, to);
    for (let op = 0; op < st.players; op++) {
      if (op === player) continue;
      st.tokens[op].forEach((pos, t) => {
        if (pos <= 50 && ludoAbs(op, pos) === abs) {
          st.tokens[op][t] = 0;
          captured = true;
        }
      });
    }
  }
  const reachedHome = to === LUDO_HOME_POS;
  const extraRoll = dice === 6 || captured || reachedHome;
  st.rolled = false;
  if (extraRoll) st.turnEndsAt = Date.now() + LUDO_TURN_TIME * 1000;
  else ludoEndTurn(st);
  return { type: 'move', player, token, newPos: to, captured, extraRoll, reachedHome, dice, turn: st.turn, rolled: false, sixCount: st.sixCount };
}

function ludoSkip(st, player) {
  st.skips[player]++;
  ludoEndTurn(st);
  return { type: 'skip', player, skips: st.skips.slice(), eliminated: st.skips[player] >= 3, turn: st.turn };
}

function ludoWinnerNoTime(st) {
  for (let p = 0; p < st.players; p++) {
    if (st.tokens[p].every(pos => pos === LUDO_HOME_POS)) return p;
  }
  const active = [];
  for (let p = 0; p < st.players; p++) if ((st.skips[p] || 0) < 3) active.push(p);
  if (active.length === 1) return active[0];
  return null;
}

function ludoTimeWinner(st) {
  let best = -1, who = 0, tie = false;
  for (let p = 0; p < st.players; p++) {
    const s = ludoScore(st, p);
    if (s > best) { best = s; who = p; tie = false; }
    else if (s === best) tie = true;
  }
  return tie ? 'draw' : who;
}

function ludoResult(game) {
  const st = game.ludo;
  if (!st) return null;
  const w = ludoWinnerNoTime(st);
  if (w !== null) return w;
  if (Date.now() < st.endsAt) return null;
  return ludoTimeWinner(st);
}

// Replay a solo Ludo move log on the server and return the winner (0, 1 or 'draw').
// Returns null when the log is invalid or does not produce a result.
// Simplified: only validates move log structure and server-generated dice.
// Time-up is accepted at any point (solo game, no opponent to exploit).
function replayLudoResult(moveLog, gameId, players, paidSession, nowSec) {
  if (!Array.isArray(moveLog) || moveLog.length === 0 || moveLog.length > 2000) return null;
  const st = newLudoState(players);
  // Load server-generated dice for this solo game, if any
  let storedDice = null;
  if (gameId) {
    const session = db.prepare('SELECT dice_json FROM single_games WHERE id = ?').get(gameId);
    if (session && session.dice_json) {
      try { storedDice = JSON.parse(session.dice_json); } catch (e) { storedDice = null; }
    }
  }
  // A paid game must replay on saved server dice. Client dice are never trusted for coins.
  const paid = !!(paidSession && paidSession.stake > 0);
  if (paid && (!Array.isArray(storedDice) || storedDice.length === 0)) return null;
  // A paid game can claim time-up only after the shortest game time (150 s), less a small margin.
  const paidTimeOk = !paid || !nowSec || !paidSession.created_at || (nowSec - paidSession.created_at >= 140);
  let diceIndex = 0;
  let winner = null;
  for (const a of moveLog) {
    if (winner !== null) return null; // moves after the game ended
    if (!a || typeof a !== 'object') return null;
    if (a.type === 'roll') {
      if (a.player !== st.turn) return null;
      let serverDice;
      if (storedDice && Array.isArray(storedDice)) {
        if (diceIndex >= storedDice.length) return null; // no more saved dice
        serverDice = storedDice[diceIndex++];
        // If the client sent a dice value, it must match the saved one
        if (a.dice !== undefined && a.dice !== serverDice) return null;
      } else {
        // No saved dice (free game or missing session): use the logged die, or roll one
        serverDice = (Number.isInteger(a.dice) && a.dice >= 1 && a.dice <= 6)
          ? a.dice : Math.floor(Math.random() * 6) + 1;
      }
      const out = ludoRoll(st, a.player, serverDice);
      if (!out) return null;
    } else if (a.type === 'move') {
      if (!Number.isInteger(a.token)) return null;
      const out = ludoMove(st, a.player, a.token);
      if (!out) return null;
      const r = ludoWinnerNoTime(st);
      if (r !== null) winner = r;
    } else if (a.type === 'skip') {
      if (!Number.isInteger(a.player) || a.player !== st.turn) return null;
      const out = ludoSkip(st, a.player);
      if (!out) return null;
      const r = ludoWinnerNoTime(st);
      if (r !== null) winner = r;
    } else if (a.type === 'timeup') {
      // Time-up is accepted for solo Ludo. A paid game must first reach the game time.
      if (paid && !paidTimeOk) return null;
      if (winner === null) winner = ludoTimeWinner(st);
    } else {
      return null;
    }
  }
  if (winner === null) {
    const r = ludoWinnerNoTime(st);
    if (r === null) return null;
    winner = r;
  }
  return winner;
}

function emitLudoMove(gameId, game, move, senderSocketId) {
  const targets = [...game.players, ...(spectators.get(gameId) || [])];
  for (const sid of targets) {
    if (sid === senderSocketId && move.type !== 'roll') continue;
    io.to(sid).emit('game_move', { gameId, move });
  }
}

// Start a turn timer for Matatu and Chess. The timer restarts on each turn change.
function startBoardTimer(gameId, game, turn) {
  game.turn = turn;
  game.turnEndsAt = Date.now() + BOARD_TURN_TIME * 1000;
  for (const sid of game.players) {
    io.to(sid).emit('turn_timer', { gameId, turn, timeLeft: BOARD_TURN_TIME });
  }
}

// Server clock: Ludo skips an idle player (3 skips = out). Matatu and Chess forfeit an idle player.
function gameTick() {
  const now = Date.now();
  for (const [gameId, game] of games) {
    if (game.status !== 'playing') continue;
    if (game.game === 'ludo') {
      if (!game.ludo) continue;
      const st = game.ludo;
      if (now >= st.endsAt) {
        const result = ludoResult(game);
        if (result !== null) finishGame(gameId, result);
        continue;
      }
      if (now < st.turnEndsAt) continue;
      const out = ludoSkip(st, st.turn);
      emitLudoMove(gameId, game, out, null);
      const result = ludoResult(game);
      if (result !== null) finishGame(gameId, result);
      continue;
    }
    if (game.game === 'matatu' || game.game === 'chess') {
      if (!game.turnEndsAt || now < game.turnEndsAt) continue;
      const idle = game.turn;
      if (idle !== 0 && idle !== 1) continue;
      finishGame(gameId, 1 - idle, 'timeout');
    }
  }
  // Also settle tournaments on this tick, so an ended tournament gets a winner without a new game
  settleDueTournaments();
  // And add today's challenges when a new UTC day starts
  ensureDailyChallenges();
}
setInterval(gameTick, 1000);

// --- Chess rules on the server ---
// The server keeps the board, checks every move and finds the result itself.
// These rules match the client so the game plays the same way.
const CHESS_BACK_RANK = ['R','N','B','Q','K','B','N','R'];
function newChessState() {
  const board = [];
  for (let r = 0; r < 8; r++) {
    const row = [];
    for (let c = 0; c < 8; c++) {
      if (r === 0) row.push('b' + CHESS_BACK_RANK[c]);
      else if (r === 1) row.push('bP');
      else if (r === 6) row.push('wP');
      else if (r === 7) row.push('w' + CHESS_BACK_RANK[c]);
      else row.push(null);
    }
    board.push(row);
  }
  return { board, turn: 'w' };
}
function chessInBounds(r, c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }
function chessAttacks(board, r, c, color) {
  const dir = color === 'w' ? -1 : 1;
  for (const dc of [-1, 1]) {
    const pr = r - dir, pc = c + dc;
    if (chessInBounds(pr, pc) && board[pr][pc] === color + 'P') return true;
  }
  for (const [dr, dc] of [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]]) {
    const nr = r + dr, nc = c + dc;
    if (chessInBounds(nr, nc) && board[nr][nc] === color + 'N') return true;
  }
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    if (dr === 0 && dc === 0) continue;
    const nr = r + dr, nc = c + dc;
    if (chessInBounds(nr, nc) && board[nr][nc] === color + 'K') return true;
  }
  const slides = [
    { d: [[-1,0],[1,0],[0,-1],[0,1]], t: ['R','Q'] },
    { d: [[-1,-1],[-1,1],[1,-1],[1,1]], t: ['B','Q'] },
  ];
  for (const { d, t } of slides) {
    for (const [dr, dc] of d) {
      let nr = r + dr, nc = c + dc;
      while (chessInBounds(nr, nc)) {
        const p = board[nr][nc];
        if (p) { if (p[0] === color && t.includes(p[1])) return true; break; }
        nr += dr; nc += dc;
      }
    }
  }
  return false;
}
function chessFindKing(board, color) {
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if (board[r][c] === color + 'K') return [r, c];
  return null;
}
function chessInCheck(board, color) {
  const k = chessFindKing(board, color);
  if (!k) return false;
  return chessAttacks(board, k[0], k[1], color === 'w' ? 'b' : 'w');
}
function chessGenMoves(board, r, c) {
  const p = board[r][c];
  if (!p) return [];
  const color = p[0], type = p[1];
  const moves = [];
  const add = (tr, tc) => {
    if (!chessInBounds(tr, tc)) return false;
    const t = board[tr][tc];
    if (t && t[0] === color) return false;
    moves.push({ r: tr, c: tc });
    return !t;
  };
  if (type === 'P') {
    const dir = color === 'w' ? -1 : 1;
    const start = color === 'w' ? 6 : 1;
    const nr = r + dir;
    if (chessInBounds(nr, c) && !board[nr][c]) {
      moves.push({ r: nr, c });
      if (r === start && !board[nr + dir][c]) moves.push({ r: nr + dir, c });
    }
    for (const dc of [-1, 1]) {
      const pr = r + dir, pc = c + dc;
      if (chessInBounds(pr, pc)) {
        const t = board[pr][pc];
        if (t && t[0] !== color) moves.push({ r: pr, c: pc });
      }
    }
  } else if (type === 'N') {
    for (const [dr, dc] of [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]]) add(r + dr, c + dc);
  } else if (type === 'K') {
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      add(r + dr, c + dc);
    }
  } else {
    const dirs = type === 'R' ? [[-1,0],[1,0],[0,-1],[0,1]]
      : type === 'B' ? [[-1,-1],[-1,1],[1,-1],[1,1]]
      : [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,-1],[1,1]];
    for (const [dr, dc] of dirs) {
      let nr = r + dr, nc = c + dc;
      while (chessInBounds(nr, nc)) { if (!add(nr, nc)) break; nr += dr; nc += dc; }
    }
  }
  const legal = [];
  for (const m of moves) {
    const nb = board.map(row => row.slice());
    nb[m.r][m.c] = nb[r][c];
    nb[r][c] = null;
    if (nb[m.r][m.c] && nb[m.r][m.c][1] === 'P' && (m.r === 0 || m.r === 7)) nb[m.r][m.c] = color + 'Q';
    if (!chessInCheck(nb, color)) legal.push(m);
  }
  return legal;
}
function chessAllLegalMoves(board, color) {
  const res = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    if (board[r][c] && board[r][c][0] === color) {
      for (const m of chessGenMoves(board, r, c)) res.push({ from: [r, c], to: m });
    }
  }
  return res;
}
// Apply one move from the player whose turn it is. Returns false when the move is not legal.
function chessApplyMove(st, from, to) {
  if (!Array.isArray(from) || !Array.isArray(to)) return false;
  const fr = Number(from[0]), fc = Number(from[1]), tr = Number(to[0]), tc = Number(to[1]);
  if (![fr, fc, tr, tc].every(Number.isInteger)) return false;
  if (!chessInBounds(fr, fc) || !chessInBounds(tr, tc)) return false;
  const piece = st.board[fr][fc];
  if (!piece || piece[0] !== st.turn) return false;
  if (!chessGenMoves(st.board, fr, fc).some(m => m.r === tr && m.c === tc)) return false;
  st.board[tr][tc] = piece;
  st.board[fr][fc] = null;
  if (piece[1] === 'P' && (tr === 0 || tr === 7)) st.board[tr][tc] = piece[0] + 'Q';
  st.turn = st.turn === 'w' ? 'b' : 'w';
  return true;
}
// Result from the board: 0 (white wins), 1 (black wins), 'draw', or null when play goes on.
function chessResult(st) {
  if (!st || st.turn !== 'w' && st.turn !== 'b') return null;
  const moves = chessAllLegalMoves(st.board, st.turn);
  if (moves.length > 0) return null;
  if (chessInCheck(st.board, st.turn)) return st.turn === 'w' ? 1 : 0;
  return 'draw';
}

// --- Matatu rules on the server ---
// The server keeps both hands, the stock and the discard pile. It checks every play and finds the result.
const MATATU_SUITS = ['\u2665','\u2666','\u2663','\u2660'];
const MATATU_RANKS = ['A','2','3','4','5','6','7','8','9','10','J','Q','K'];
function matatuIsAttack(c) { return !!c && (c.rank === '2' || c.rank === '3' || !!c.joker); }
function matatuAttackValue(c) { if (c.joker) return 5; if (c.rank === '2') return 2; if (c.rank === '3') return 3; return 0; }
function matatuCutValue(c) {
  if (c.joker) return 50;
  if (c.rank === 'A' && c.suit === '\u2660') return 60;
  if (c.rank === '2') return 20;
  if (c.rank === '3') return 30;
  if (c.rank === 'J' || c.rank === 'Q' || c.rank === 'K') return 10;
  if (c.rank === 'A') return 1;
  const n = parseInt(c.rank);
  return isNaN(n) ? 0 : n;
}
function matatuHandValue(st, p) { return st.hands[p].reduce((s, c) => s + matatuCutValue(c), 0); }
function matatuLegal(st, card) {
  const top = st.discard[st.discard.length - 1];
  const eff = st.currentSuit || (top ? top.suit : null);
  if (st.pending > 0) return matatuIsAttack(card) || (card.rank === 'A' && card.suit === '\u2660');
  if (!top) return true;
  if (card.rank === 'A') return true;
  if (card.joker) return true;
  if (card.suit === eff) return true;
  if (card.rank === top.rank) return true;
  return false;
}
function matatuShuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// Give cards to one hand. Refill the stock from the discard pile when it runs out.
function matatuDrawCards(st, p, n) {
  const cards = [];
  for (let i = 0; i < n; i++) {
    if (!st.stock.length) {
      const top = st.discard.pop();
      st.stock = matatuShuffle(st.discard.slice());
      st.discard = top ? [top] : [];
      if (!st.stock.length) break;
    }
    const card = st.stock.pop();
    st.hands[p].push(card);
    cards.push(card);
  }
  return cards;
}
function newMatatuState() {
  const deck = matatuShuffle(MATATU_SUITS.flatMap(s => MATATU_RANKS.map(r => ({ rank: r, suit: s }))));
  const hands = [[], []];
  for (let i = 0; i < 7; i++) { hands[0].push(deck.pop()); hands[1].push(deck.pop()); }
  const cutter = deck.pop();
  let starter = deck.pop();
  while (starter.rank === 'A') { deck.unshift(starter); starter = deck.pop(); }
  return { hands, stock: deck, discard: [starter], cutterSuit: cutter.suit,
    turn: Math.random() < 0.5 ? 0 : 1, pending: 0, currentSuit: starter.suit, matatu: [false, false] };
}
// Winner of a cut: the lower hand value wins. On a tie the player who cut wins.
function matatuCutWinner(st, cutter) {
  const vc = matatuHandValue(st, cutter);
  const vo = matatuHandValue(st, 1 - cutter);
  return vc <= vo ? cutter : 1 - cutter;
}
// Check and apply one Matatu move. Sends the move to the other player and finishes the game when it ends.
function handleMatatuMove(gameId, game, socket, move) {
  const st = game.matatu;
  if (!st || !move) return;
  const p = game.players.indexOf(socket.id);
  if (p !== 0 && p !== 1) return;
  const otherPlayer = game.players[1 - p];
  const specs = spectators.get(gameId) || [];
  const relay = (m) => {
    if (otherPlayer) io.to(otherPlayer).emit('game_move', { gameId, move: m });
    for (const sid of specs) io.to(sid).emit('game_move', { gameId, move: m });
  };
  const type = move.type;

  if (type === 'draw') {
    if (p !== st.turn) return;
    if (move._silent) {
      // Draw after a missed "Matatu": 1 or 2 cards go to the player and the turn stays.
      const count = Math.max(1, Math.min(2, parseInt(move.count) || 1));
      const cards = matatuDrawCards(st, p, count);
      startBoardTimer(gameId, game, p);
      socket.emit('matatu_draw', { gameId, cards, stockCount: st.stock.length, turn: 1 - p });
      return;
    }
    const count = st.pending > 0 ? st.pending : 1;
    st.pending = 0;
    const cards = matatuDrawCards(st, p, count);
    const nextTurn = 1 - p;
    st.turn = nextTurn;
    startBoardTimer(gameId, game, nextTurn);
    socket.emit('matatu_draw', { gameId, cards, stockCount: st.stock.length, turn: nextTurn });
    relay({ type: 'draw', count: cards.length, stockCount: st.stock.length, turn: nextTurn });
    return;
  }

  if (type === 'matatu') {
    if (p !== st.turn || st.hands[p].length !== 1) return;
    st.matatu[p] = true;
    relay({ type: 'matatu' });
    return;
  }

  if (type !== 'play' && type !== 'cut') return;
  if (p !== st.turn) return;
  const card = move.card;
  if (!card || typeof card.rank !== 'string' || typeof card.suit !== 'string') return;
  const isCut = type === 'cut';
  if (isCut && !(card.rank === '7' && card.suit === st.cutterSuit)) return;
  const idx = st.hands[p].findIndex(c => c.rank === card.rank && c.suit === card.suit && !!c.joker === !!card.joker);
  if (idx < 0) return;
  const played = st.hands[p][idx];
  if (!matatuLegal(st, played)) return;
  // An Ace needs a valid suit choice before the card leaves the hand.
  let suitChoice = null;
  if (played.rank === 'A') {
    if (!MATATU_SUITS.includes(move.suitChoice)) return;
    suitChoice = move.suitChoice;
  }
  st.hands[p].splice(idx, 1);
  st.discard.push(played);

  // A 7 of the cutter suit ends the game at once (the "cut").
  if (played.rank === '7' && played.suit === st.cutterSuit) {
    st.matatu[p] = false;
    const winner = matatuCutWinner(st, p);
    relay({ type: 'cut', card: played, suitChoice, handValue: matatuHandValue(st, p), stockCount: st.stock.length });
    finishGame(gameId, winner, 'cut');
    return;
  }
  if (isCut) return; // only a cutter card may use the cut move

  const hadPending = st.pending > 0;
  if (hadPending) {
    if (matatuIsAttack(played)) st.pending += matatuAttackValue(played);
    else if (played.rank === 'A' && played.suit === '\u2660') st.pending = 0;
  } else if (matatuIsAttack(played)) {
    st.pending = matatuAttackValue(played);
  }
  st.currentSuit = played.rank === 'A' ? suitChoice : played.suit;

  // Empty hand: with "Matatu!" called the player wins. Without it the player draws 2 and plays on.
  if (st.hands[p].length === 0) {
    if (st.matatu[p]) {
      relay({ type: 'play', card: played, suitChoice, penaltyDraw: 0, turn: p, stockCount: st.stock.length });
      finishGame(gameId, p, 'empty hand');
      return;
    }
    matatuDrawCards(st, p, 2);
    const nextTurn = (played.rank === '8' || played.rank === 'J') ? p : 1 - p;
    st.matatu[p] = false;
    st.turn = nextTurn;
    startBoardTimer(gameId, game, nextTurn);
    relay({ type: 'play', card: played, suitChoice, penaltyDraw: 2, turn: nextTurn, stockCount: st.stock.length });
    return;
  }

  const movePenalty = [0, 1, 2].includes(move.penaltyDraw) ? move.penaltyDraw : 0;
  const nextTurn = (played.rank === '8' || played.rank === 'J') ? p : 1 - p;
  st.matatu[p] = false;
  st.turn = nextTurn;
  startBoardTimer(gameId, game, nextTurn);
  relay({ type: 'play', card: played, suitChoice, penaltyDraw: movePenalty, turn: nextTurn, stockCount: st.stock.length });
}

// The server's own result for a running game. Matatu is finished in handleMatatuMove, so only Ludo and Chess check here.
function checkedWinner(game) {
  if (game.game === 'ludo') return ludoResult(game);
  if (game.game === 'chess') return game.chess ? chessResult(game.chess) : null;
  return null;
}

function finishGame(gameId, winner, reason) {
  const game = games.get(gameId);
  if (!game || game.status !== 'playing') return;
  if (winner !== 0 && winner !== 1 && winner !== 'draw') return;
  game.status = 'finished';
  game.turnEndsAt = null;
  const names = game.playerNames || game.players.map(socketUsername);
  const p0User = names[0] ? db.prepare('SELECT * FROM users WHERE username = ?').get(names[0]) : null;
  const p1User = names[1] ? db.prepare('SELECT * FROM users WHERE username = ?').get(names[1]) : null;
  if (winner === 'draw') {
    if (p0User) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(game.stake, p0User.id);
    if (p1User) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(game.stake, p1User.id);
  } else {
    const winnerUser = winner === 0 ? p0User : p1User;
    if (winnerUser) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(Math.floor(game.stake * 2 * 0.95), winnerUser.id);
  }
  const updatedP0 = p0User ? getUser(p0User.id) : null;
  const updatedP1 = p1User ? getUser(p1User.id) : null;
  if (updatedP0) io.to(game.players[0]).emit('balance_update', { stake_balance: updatedP0.stake_balance, main_balance: updatedP0.main_balance });
  if (updatedP1) io.to(game.players[1]).emit('balance_update', { stake_balance: updatedP1.stake_balance, main_balance: updatedP1.main_balance });
  for (let i = 0; i < 2; i++) {
    const user = i === 0 ? p0User : p1User;
    const result = winner === 'draw' ? 'draw' : (winner === i ? 'win' : 'lose');
    if (user) recordGameResult(user.id, game.game, result, game.stake, names[1 - i] || null, true);
    if (user && result === 'lose' && game.stake > 0) addTransaction(user.id, 'stake_loss', game.stake, `Lost ${GAME_LABELS[game.game] || game.game} game`);
    io.to(game.players[i]).emit('game_over', { gameId, winner, result, reason: reason || null });
  }
  const specs = spectators.get(gameId) || [];
  specs.forEach(sid => io.to(sid).emit('game_over', { gameId, winner, result: 'spectator', reason: reason || null }));
}

// Bind a socket to the logged-in user. The login token must be valid.
// A client cannot choose its name, and guests cannot join as other users.
function socketRegister(socket, name, token) {
  let decoded = null;
  try { decoded = token ? jwt.verify(String(token), JWT_SECRET) : null; } catch (e) { decoded = null; }
  const dbUser = decoded ? getUser(decoded.id) : null;
  if (!dbUser) { socket.emit('auth_error', 'Log in to join online games.'); return; }
  if (socket.nickname && nicknames.get(socket.nickname) === socket.id) nicknames.delete(socket.nickname);
  const realName = dbUser.username;
  socket.userId = dbUser.id;
  socket.username = realName;
  socket.nickname = realName;
  nicknames.set(realName, socket.id);
  try { socket.join(String(dbUser.id)); } catch (e) {}
  // Reconnect to any game still running for this user.
  try {
    for (const [gid, g] of games) {
      if (g.status !== 'playing') continue;
      const idx = (g.playerNames || []).indexOf(realName);
      if (idx === -1) continue;
      const oldSid = g.players[idx];
      if (oldSid && oldSid !== socket.id) g.players[idx] = socket.id;
      if (g.game === 'matatu' && g.matatu) {
        const st = g.matatu;
        const oppIdx = 1 - idx;
        socket.emit('game_rejoined', { gameId: gid, game: 'matatu', idx, isCreator: idx === 0, opponent: g.playerNames[oppIdx], stake: g.stake, hand: st.hands[idx], opponentHandCount: st.hands[oppIdx].length, stockCount: st.stock.length, discard: st.discard.slice(), cutterSuit: st.cutterSuit, turn: st.turn, pending: st.pending || 0, currentSuit: st.currentSuit, turnEndsAt: g.turnEndsAt });
      } else if (g.game === 'chess' && g.chess) {
        const st = g.chess;
        const oppIdx = 1 - idx;
        socket.emit('game_rejoined', { gameId: gid, game: 'chess', idx, isCreator: idx === 0, opponent: g.playerNames[oppIdx], stake: g.stake, board: st.board, turn: st.turn, turnEndsAt: g.turnEndsAt });
      } else if (g.game === 'ludo' && g.ludo) {
        const st = g.ludo;
        socket.emit('game_rejoined', { gameId: gid, game: 'ludo', idx, isCreator: idx === 0, opponent: g.playerNames[1 - idx], stake: g.stake, state: st });
      }
      break;
    }
  } catch (e) {}
  socket.emit('registered', { nickname: realName, balance: dbUser.stake_balance, main_balance: dbUser.main_balance, stake_balance: dbUser.stake_balance });
  io.emit('user_list', Array.from(nicknames.keys()));
  socket.emit('challenges_list', Array.from(challenges.values()).filter(c => c.status === 'open' && (!c.to || c.to === realName)));
}

io.on('connection', (socket) => {
  socket.on('register', (nickname, token) => {
    socketRegister(socket, nickname, token);
  });
  socket.on('logout', () => {
    if (socket.nickname) {
      if (nicknames.get(socket.nickname) === socket.id) {
        nicknames.delete(socket.nickname);
        io.emit('user_list', Array.from(nicknames.keys()));
      }
      // Return any open challenge stake that this user still holds.
      for (const [id, c] of challenges) {
        if (c.fromId === socket.id && c.status === 'open') {
          const cUser = db.prepare('SELECT * FROM users WHERE username = ?').get(c.from);
          if (cUser) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(c.stake, cUser.id);
          challenges.delete(id); io.emit('challenge_removed', id);
        }
      }
    }
    try { if (socket.userId) socket.leave(String(socket.userId)); } catch (e) {}
    socket.userId = null;
    socket.username = null;
    socket.nickname = null;
  });

  socket.on('create_challenge', ({ game, stake, to }) => {
    const dbUser = getDbUser(socket);
    if (!dbUser) { socket.emit('error', 'Not registered'); return; }
    if (!GAME_LABELS[game]) { socket.emit('error', 'Invalid game'); return; }
    const parsedStake = Number(stake);
    if (!Number.isInteger(parsedStake) || parsedStake < MIN_STAKE || parsedStake > MAX_STAKE) {
      socket.emit('error', `Stake must be between ${MIN_STAKE} and ${MAX_STAKE} coins`); return;
    }
    stake = parsedStake;
    let target = null;
    if (to) {
      target = db.prepare('SELECT * FROM users WHERE username = ?').get(String(to));
      if (!target || target.id === dbUser.id) { socket.emit('error', 'Friend not found'); return; }
      if (!nicknames.has(target.username)) { socket.emit('error', 'Friend is offline'); return; }
      const friend = db.prepare("SELECT 1 FROM friends WHERE status = 'accepted' AND ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))").get(dbUser.id, target.id, target.id, dbUser.id);
      if (!friend) { socket.emit('error', 'Not a friend'); return; }
    }
    const hold = db.prepare('UPDATE users SET stake_balance = stake_balance - ? WHERE id = ? AND stake_balance >= ?').run(stake, dbUser.id, stake);
    if (hold.changes !== 1) { socket.emit('error', 'Not enough stake balance'); return; }
    const updatedUser = getUser(dbUser.id);
    const challenge = {
      id: 'c' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
      from: dbUser.username, fromId: socket.id,
      game, stake, status: 'open', createdAt: Date.now()
    };
    if (target) challenge.to = target.username;
    challenges.set(challenge.id, challenge);
    if (target) {
      socket.emit('challenge_created', challenge);
      socket.emit('challenge_sent', { to: target.username, game, stake });
      io.to(nicknames.get(target.username)).emit('friend_challenge', { id: challenge.id, from: challenge.from, game, stake });
    } else {
      io.emit('challenge_created', challenge);
    }
    socket.emit('balance_update', { stake_balance: updatedUser.stake_balance, main_balance: updatedUser.main_balance });
  });

  socket.on('decline_challenge', (challengeId) => {
    const challenge = challenges.get(challengeId);
    if (!challenge || challenge.status !== 'open') return;
    if (challenge.to) {
      // A friend challenge can be declined only by the friend it is for.
      if (challenge.to !== socket.username) return;
    } else {
      // An open challenge can be stopped only by the player who made it.
      if (challenge.from !== socket.username) return;
    }
    challenge.status = 'declined';
    const creator = db.prepare('SELECT * FROM users WHERE username = ?').get(challenge.from);
    if (creator) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(challenge.stake, creator.id);
    challenges.delete(challengeId);
    io.emit('challenge_removed', challengeId);
    if (challenge.fromId) io.to(challenge.fromId).emit('challenge_declined', { by: socket.username || challenge.to || 'Friend', game: challenge.game });
  });

  socket.on('accept_challenge', (challengeId) => {
    const challenge = challenges.get(challengeId);
    const acceptor = getDbUser(socket);
    if (!challenge || challenge.status !== 'open') { socket.emit('error', 'Challenge not available'); return; }
    if (!acceptor) { socket.emit('error', 'Not registered'); return; }
    if (challenge.to && challenge.to !== acceptor.username) { socket.emit('error', 'This challenge is for another player'); return; }
    if (challenge.from === acceptor.username) { socket.emit('error', 'You cannot accept your own challenge'); return; }
    if (challenge.stake > acceptor.stake_balance) { socket.emit('error', 'Not enough stake balance'); return; }

    const hold = db.prepare('UPDATE users SET stake_balance = stake_balance - ? WHERE id = ? AND stake_balance >= ?').run(challenge.stake, acceptor.id, challenge.stake);
    if (hold.changes !== 1) { socket.emit('error', 'Not enough stake balance'); return; }
    const updatedAcceptor = getUser(acceptor.id);
    challenge.status = 'accepted';
    challenge.acceptedBy = acceptor.username;
    challenge.acceptedById = socket.id;

    const gameId = 'g' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    let gameData = { id: gameId, game: challenge.game, players: [challenge.fromId, socket.id],
      playerNames: [challenge.from, acceptor.username], stake: challenge.stake, status: 'playing', turn: 0, started: true };

    if (challenge.game === 'matatu') {
      const st = newMatatuState();
      gameData.matatu = st;
      gameData.turn = st.turn;
      const startData = { gameId, game: 'matatu', opponent: acceptor.username, isCreator: true, stake: challenge.stake,
        hand: st.hands[0], opponentHandCount: 7, stockCount: st.stock.length,
        discard: st.discard.slice(), cutterSuit: st.cutterSuit, turn: st.turn, pending: 0, currentSuit: st.currentSuit };
      io.to(challenge.fromId).emit('game_start', startData);
      socket.emit('game_start', Object.assign({}, startData, {
        opponent: challenge.from, isCreator: false, hand: st.hands[1]
      }));
    } else {
      if (challenge.game === 'chess') gameData.chess = newChessState();
      io.to(challenge.fromId).emit('game_start', { gameId, game: challenge.game, opponent: acceptor.username, isCreator: true, stake: challenge.stake });
      socket.emit('game_start', { gameId, game: challenge.game, opponent: challenge.from, isCreator: false, stake: challenge.stake });
    }

    if (gameData.game === 'ludo') gameData.ludo = newLudoState();
    games.set(gameId, gameData);
    if (gameData.game === 'matatu' || gameData.game === 'chess') startBoardTimer(gameId, gameData, gameData.turn);
    io.emit('challenge_updated', challenge);
    const fromDbUser = db.prepare('SELECT * FROM users WHERE username = ?').get(challenge.from);
    if (fromDbUser) {
      io.to(challenge.fromId).emit('balance_update', { stake_balance: fromDbUser.stake_balance, main_balance: fromDbUser.main_balance });
    }
    socket.emit('balance_update', { stake_balance: updatedAcceptor.stake_balance, main_balance: updatedAcceptor.main_balance });
  });

  socket.on('game_move', ({ gameId, move }) => {
    const game = games.get(gameId);
    if (!game || game.status !== 'playing') return;
    if (!game.players.includes(socket.id)) return;

    if (game.game === 'matatu') {
      handleMatatuMove(gameId, game, socket, move);
      return;
    }

    if (game.game === 'chess') {
      if (!move || move.type !== 'move') return;
      const st = game.chess;
      const playerIdx = game.players.indexOf(socket.id);
      if (!st || playerIdx !== (st.turn === 'w' ? 0 : 1)) return;
      const from = [Number(move.from && move.from[0]), Number(move.from && move.from[1])];
      const to = [Number(move.to && move.to[0]), Number(move.to && move.to[1])];
      if (!chessApplyMove(st, from, to)) return;
      const nextTurn = st.turn === 'w' ? 0 : 1;
      const relayed = { type: 'move', from, to };
      const otherPlayer = game.players.find(p => p !== socket.id);
      if (otherPlayer) io.to(otherPlayer).emit('game_move', { gameId, move: relayed });
      for (const sid of spectators.get(gameId) || []) io.to(sid).emit('game_move', { gameId, move: relayed });
      startBoardTimer(gameId, game, nextTurn);
      const result = chessResult(st);
      if (result !== null) finishGame(gameId, result, 'checkmate');
      return;
    }

    if (game.game === 'ludo') {
      const st = game.ludo;
      if (!st || !move) return;
      const player = game.players.indexOf(socket.id);
      let out = null;
      if (move.type === 'roll' && player === st.turn && !st.rolled) out = ludoRoll(st, player);
      else if (move.type === 'move') out = ludoMove(st, player, parseInt(move.token));
      if (!out) return;
      emitLudoMove(gameId, game, out, socket.id);
      const result = ludoResult(game);
      if (result !== null) finishGame(gameId, result);
      return;
    }
  });

  // A player may ask the server to check the result. The server ignores the claimed winner
  // and uses its own game state. Matatu is finished inside handleMatatuMove.
  socket.on('game_over', ({ gameId }) => {
    const game = games.get(gameId);
    if (!game || game.status !== 'playing') return;
    if (!game.players.includes(socket.id)) return;
    const result = checkedWinner(game);
    if (result === null) return;
    finishGame(gameId, result, game.game === 'chess' ? 'checkmate' : null);
  });

  socket.on('chat_message', ({ gameId, message }) => {
    const game = games.get(gameId);
    if (!game) return;
    if (typeof message !== 'string') return;
    const text = message.trim().slice(0, 500);
    if (!text) return;
    // Simple bad-word filter for chat moderation.
    const badWords = ['fuck','shit','bitch','asshole','damn','nigger','faggot'];
    const lower = text.toLowerCase();
    if (badWords.some(w => lower.includes(w))) {
      socket.emit('chat_message', { from: 'System', message: 'Your message was blocked by the chat filter.', time: Date.now() });
      return;
    }
    const chatMsg = { from: socket.username || 'Unknown', message: text, time: Date.now() };
    // Send to both players and spectators
    game.players.forEach(pid => {
      io.to(pid).emit('chat_message', chatMsg);
    });
    const specs = spectators.get(gameId) || [];
    specs.forEach(sid => {
      io.to(sid).emit('chat_message', chatMsg);
    });
  });

  socket.on('emote', ({ gameId, emote }) => {
    const game = games.get(gameId);
    if (!game) return;
    const emoteMsg = { from: socket.username || 'Unknown', emote, time: Date.now() };
    game.players.forEach(pid => {
      io.to(pid).emit('emote', emoteMsg);
    });
    const specs = spectators.get(gameId) || [];
    specs.forEach(sid => {
      io.to(sid).emit('emote', emoteMsg);
    });
  });

  socket.on('spectate', (gameId) => {
    const game = games.get(gameId);
    if (!game || game.status !== 'playing') return;
    if (!spectators.has(gameId)) spectators.set(gameId, []);
    spectators.get(gameId).push(socket.id);
    socket.emit('spectating', { gameId, game: game.game });
  });

  socket.on('create_room', ({ game, stake, password }) => {
    const dbUser = getDbUser(socket);
    if (!dbUser) return;
    if (!GAME_LABELS[game]) { socket.emit('error', 'Invalid game'); return; }
    const roomStake = Number(stake);
    if (!Number.isInteger(roomStake) || roomStake < MIN_STAKE || roomStake > MAX_STAKE) {
      socket.emit('error', `Stake must be between ${MIN_STAKE} and ${MAX_STAKE} coins`); return;
    }
    stake = roomStake;
    const code = Math.random().toString(36).substr(2, 6).toUpperCase();
    const roomId = 'room-' + Date.now();
    rooms.set(roomId, { id: roomId, code, host: socket.id, game, stake, password, status: 'waiting', players: [socket.id], names: { [socket.id]: dbUser.username } });
    socket.emit('room_created', { roomId, code });
  });

  socket.on('join_room', ({ code, password }) => {
    const dbUser = getDbUser(socket);
    if (!dbUser) return;
    let room = null;
    for (const [id, r] of rooms) {
      if (r.code === code) { room = r; break; }
    }
    if (!room) { socket.emit('error', 'Room not found'); return; }
    if (room.password && room.password !== password) { socket.emit('error', 'Wrong password'); return; }
    if (room.players.length >= 2) { socket.emit('error', 'Room full'); return; }
    // Both players must hold the room stake before a staked room game starts.
    if (room.stake > 0) {
      const hostName = room.names[room.players[0]];
      const hostUser = db.prepare('SELECT id, stake_balance FROM users WHERE username = ?').get(hostName);
      if (!hostUser || hostUser.stake_balance < room.stake) { socket.emit('error', 'The room host does not have enough stake balance'); return; }
      if (dbUser.stake_balance < room.stake) { socket.emit('error', 'Not enough stake balance'); return; }
      const hold = db.prepare('UPDATE users SET stake_balance = stake_balance - ? WHERE id = ? AND stake_balance >= ?');
      const held = db.transaction(() => {
        const a = hold.run(room.stake, hostUser.id, room.stake);
        const b = hold.run(room.stake, dbUser.id, room.stake);
        if (a.changes !== 1 || b.changes !== 1) throw new Error('hold failed');
      });
      try { held(); } catch (e) { socket.emit('error', 'Not enough stake balance'); return; }
    }
    room.players.push(socket.id);
    room.names[socket.id] = dbUser.username;
    room.status = 'playing';
    // Start game
    const gameId = 'g' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    const gameData = { id: gameId, game: room.game, players: room.players, playerNames: room.players.map(pid => room.names[pid] || socketUsername(pid)), stake: room.stake, status: 'playing', turn: 0, started: true };
    if (gameData.game === 'ludo') gameData.ludo = newLudoState();
    if (gameData.game === 'chess') gameData.chess = newChessState();
    games.set(gameId, gameData);
    if (gameData.game === 'matatu' || gameData.game === 'chess') startBoardTimer(gameId, gameData, 0);
    room.players.forEach((pid, idx) => {
      const otherSocketId = room.players.find(p2 => p2 !== pid);
      io.to(pid).emit('game_start', { gameId, game: room.game, opponent: room.names[otherSocketId] || 'Opponent', isCreator: idx === 0, stake: room.stake });
    });
    // Send the new held balances to both players in the room.
    const roomBalance = db.prepare('SELECT main_balance, stake_balance FROM users WHERE username = ?');
    for (const pid of room.players) {
      const u = roomBalance.get(room.names[pid]);
      if (u) io.to(pid).emit('balance_update', { stake_balance: u.stake_balance, main_balance: u.main_balance });
    }
    socket.emit('room_joined', { roomId: room.id, gameId });
  });

  socket.on('join_matchmaking', ({ game, stake }) => {
    const dbUser = getDbUser(socket);
    if (!dbUser) { socket.emit('error', 'Not registered'); return; }
    if (!GAME_LABELS[game]) { socket.emit('error', 'Invalid game'); return; }
    const mmStake = Number(stake);
    if (!Number.isInteger(mmStake) || mmStake < MIN_STAKE || mmStake > MAX_STAKE) {
      socket.emit('error', `Stake must be between ${MIN_STAKE} and ${MAX_STAKE} coins`); return;
    }
    if (dbUser.stake_balance < mmStake) { socket.emit('error', 'Not enough stake balance'); return; }
    const key = game + ':' + mmStake;
    if (!matchmakingQueues.has(key)) matchmakingQueues.set(key, []);
    const q = matchmakingQueues.get(key);
    // Remove any existing entry for this socket
    const existingIdx = q.findIndex(e => e.socketId === socket.id);
    if (existingIdx !== -1) q.splice(existingIdx, 1);
    q.push({ socketId: socket.id, userId: dbUser.id, username: dbUser.username });
    socket.emit('matchmaking_joined', { game, stake: mmStake, position: q.length });
    // Try to match
    tryMatchmaking(key);
  });

  socket.on('leave_matchmaking', () => {
    for (const [key, q] of matchmakingQueues) {
      const idx = q.findIndex(e => e.socketId === socket.id);
      if (idx !== -1) {
        q.splice(idx, 1);
        if (q.length === 0) matchmakingQueues.delete(key);
      }
    }
    socket.emit('matchmaking_left', {});
  });

  function tryMatchmaking(key) {
    const q = matchmakingQueues.get(key);
    if (!q || q.length < 2) return;
    const [a, b] = q.splice(0, 2);
    if (q.length === 0) matchmakingQueues.delete(key);
    const [game, stakeStr] = key.split(':');
    const stake = Number(stakeStr);
    const gameData = { id: 'g' + Date.now() + '_' + Math.random().toString(36).substr(2, 9), game, players: [a.socketId, b.socketId], playerNames: [a.username, b.username], stake, status: 'playing', turn: 0, started: false };
    if (gameData.game === 'ludo') gameData.ludo = newLudoState();
    if (gameData.game === 'chess') gameData.chess = newChessState();
    games.set(gameData.id, gameData);
    // Hold stake from both players
    if (stake > 0) {
      const hold = db.prepare('UPDATE users SET stake_balance = stake_balance - ? WHERE id = ? AND stake_balance >= ?');
      try {
        db.transaction(() => {
          const r1 = hold.run(stake, a.userId, stake);
          const r2 = hold.run(stake, b.userId, stake);
          if (r1.changes !== 1 || r2.changes !== 1) throw new Error('hold failed');
        })();
      } catch (e) {
        // Refund and cancel match
        io.to(a.socketId).emit('matchmaking_error', { error: 'Not enough stake balance' });
        io.to(b.socketId).emit('matchmaking_error', { error: 'Not enough stake balance' });
        games.delete(gameData.id);
        return;
      }
    }
    if (gameData.game === 'matatu' || gameData.game === 'chess') startBoardTimer(gameData.id, gameData, 0);
    const sockets = [a.socketId, b.socketId];
    sockets.forEach((sid, idx) => {
      const otherIdx = 1 - idx;
      io.to(sid).emit('game_start', { gameId: gameData.id, game, opponent: gameData.playerNames[otherIdx], isCreator: idx === 0, stake });
    });
    // Send balance updates
    for (const entry of [a, b]) {
      const u = db.prepare('SELECT main_balance, stake_balance FROM users WHERE id = ?').get(entry.userId);
      if (u) io.to(entry.socketId).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
    }
    io.to(a.socketId).emit('matchmaking_matched', { gameId: gameData.id, opponent: b.username });
    io.to(b.socketId).emit('matchmaking_matched', { gameId: gameData.id, opponent: a.username });
  }

  // The client sends this after it processes game_start. The match is started only after both players confirm.
  socket.on('game_start_received', (data) => {
    const gameId = data && data.gameId;
    if (!gameId) return;
    const g = games.get(gameId);
    if (!g || !g.players.includes(socket.id)) return;
    if (!g.acked) g.acked = [];
    if (!g.acked.includes(socket.id)) g.acked.push(socket.id);
    if (g.players.every(id => g.acked.includes(id))) g.started = true;
  });

  socket.on('disconnect', () => {
    if (socket.nickname && nicknames.get(socket.nickname) === socket.id) {
      nicknames.delete(socket.nickname);
      io.emit('user_list', Array.from(nicknames.keys()));
    }
    for (const [id, c] of challenges) {
      if (c.fromId === socket.id && c.status === 'open') {
        const cUser = db.prepare('SELECT * FROM users WHERE username = ?').get(c.from);
        if (cUser) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(c.stake, cUser.id);
        challenges.delete(id); io.emit('challenge_removed', id);
      }
    }
    for (const [id, g] of games) {
      if (!g.players.includes(socket.id)) continue;
      const otherIdx = g.players[0] === socket.id ? 1 : 0;
      const otherSid = g.players[otherIdx];
      if (!g.started) {
        // Matched but client has not received game_start yet: refund and cancel
        if (g.stake > 0) {
          for (const pname of g.playerNames) {
            const u = db.prepare('SELECT id FROM users WHERE username = ?').get(pname);
            if (u) db.prepare('UPDATE users SET stake_balance = stake_balance + ? WHERE id = ?').run(g.stake, u.id);
          }
        }
        games.delete(id);
        if (otherSid && otherSid !== socket.id) {
          const key = g.game + ':' + g.stake;
          if (!matchmakingQueues.has(key)) matchmakingQueues.set(key, []);
          const q = matchmakingQueues.get(key);
          const otherUser = db.prepare('SELECT id, username FROM users WHERE username = ?').get(g.playerNames[otherIdx]);
          if (otherUser && !q.find(e => e.socketId === otherSid)) {
            q.push({ socketId: otherSid, userId: otherUser.id, username: otherUser.username });
            io.to(otherSid).emit('matchmaking_returned', { game: g.game, stake: g.stake, reason: 'Opponent disconnected before game started' });
          }
        }
        io.to(socket.id).emit('matchmaking_cancelled', { reason: 'You disconnected' });
      } else {
        const winner = g.players[0] === socket.id ? 1 : 0;
        finishGame(id, winner);
      }
    }
    // Remove from matchmaking queues
    for (const [key, q] of matchmakingQueues) {
      const idx = q.findIndex(e => e.socketId === socket.id);
      if (idx !== -1) {
        q.splice(idx, 1);
        if (q.length === 0) matchmakingQueues.delete(key);
      }
    }
    // Remove from spectators
    for (const [gameId, specs] of spectators) {
      const idx = specs.indexOf(socket.id);
      if (idx !== -1) specs.splice(idx, 1);
    }
  });
});

// --- Crypto (USDT) deposits and withdrawals via Mavapay ---
const MAVAPAY_BASE = 'https://api.mavapay.co/api/v1';
const MAVAPAY_STAGING = 'https://staging.api.mavapay.co/api/v1';

function mavaApiKey() {
  return String(process.env.MAVA_API_KEY || '').trim();
}

function mavaBase() {
  return process.env.MAVA_TEST_MODE === 'true' ? MAVAPAY_STAGING : MAVAPAY_BASE;
}

async function mavaRequest(path, { method = 'GET', body } = {}) {
  const key = mavaApiKey();
  if (!key) throw new Error('MAVA_API_KEY is not set');
  const res = await fetch(mavaBase() + path, {
    method,
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { res, data };
}

// Generate a USDT deposit address for the user.
app.post('/api/crypto/deposit', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const waitDep = moneyRateWait('crypto-deposit:' + user.id, MONEY_ACTION_MAX, MONEY_ACTION_WINDOW_MS);
  if (waitDep) return res.status(429).json({ error: `Too many requests. Please wait ${waitDep} seconds.` });
  const key = mavaApiKey();
  if (!key) return res.status(503).json({ error: 'Crypto deposits are not configured. Set MAVAPAY_API_KEY in .env.' });
  const network = String((req.body && req.body.network) || 'trc20').toLowerCase();
  const allowedNetworks = ['trc20', 'erc20', 'plasma', 'solana', 'polygon'];
  if (!allowedNetworks.includes(network)) return res.status(400).json({ error: 'Unsupported network. Use trc20, erc20, plasma, solana, or polygon.' });
  const amount = Number((req.body && req.body.amount) || 0);
  if (amount < 0) return res.status(400).json({ error: 'Amount must be positive.' });
  const label = 'user-' + user.id;
  try {
    const { res: r, data } = await mavaRequest('/collections/stablecoin/generate-address', {
      method: 'POST',
      body: { label, currency: 'USDT', network },
    });
    if (!r.ok || !data || data.status !== 'ok') {
      const msg = (data && data.message) || 'Could not generate a deposit address.';
      return res.status(400).json({ error: msg });
    }
    const addr = data.data.address;
    const ref = data.data.reference || label;
    const minAmount = data.data.minAmount || '5';
    const memo = data.data.memo || null;
    const coinsPerUsdt = Number(process.env.COINS_PER_USDT) > 0 ? Number(process.env.COINS_PER_USDT) : 100;
    const expectedUsdt = amount > 0 ? amount : 0;
    const expectedCoins = amount > 0 ? Math.floor(amount * coinsPerUsdt) : 0;
    // Record the deposit address for this user.
    db.prepare('INSERT INTO crypto_deposits (user_id, address, network, reference, coins, usdt_amount, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, addr, network, ref, expectedCoins, expectedUsdt, 'pending');
    res.json({ success: true, address: addr, network, memo, minAmount, reference: ref });
  } catch (err) {
    res.status(500).json({ error: 'Could not reach the crypto service.' });
  }
});

// Request a USDT withdrawal to an external address.
app.post('/api/crypto/withdraw', express.json(), async (req, res) => {
  const user = authUser(req, res);
  if (!user) return;
  const waitWd = moneyRateWait('crypto-withdraw:' + user.id, MONEY_ACTION_MAX, MONEY_ACTION_WINDOW_MS);
  if (waitWd) return res.status(429).json({ error: `Too many requests. Please wait ${waitWd} seconds.` });
  const key = mavaApiKey();
  if (!key) return res.status(503).json({ error: 'Crypto withdrawals are not configured. Set MAVAPAY_API_KEY in .env.' });
  const address = String((req.body && req.body.address) || '').trim();
  const network = String((req.body && req.body.network) || 'trc20').toLowerCase();
  const coins = Number((req.body && req.body.coins) || 0);
  const allowedNetworks = ['trc20', 'erc20', 'plasma', 'solana', 'polygon'];
  if (!allowedNetworks.includes(network)) return res.status(400).json({ error: 'Unsupported network.' });
  if (!address) return res.status(400).json({ error: 'Enter a destination address.' });
  if (!Number.isInteger(coins) || coins <= 0) return res.status(400).json({ error: 'Enter a valid number of coins.' });
  const coinsPerUsdt = Number(process.env.COINS_PER_USDT) > 0 ? Number(process.env.COINS_PER_USDT) : 100;
  const usdtPerCoin = 1 / coinsPerUsdt;
  const usdtAmount = Math.round(coins * usdtPerCoin * 100); // cents
  const ref = 'sa-wd-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  // Atomically deduct coins first to prevent race conditions and double-spending.
  const upd = db.prepare('UPDATE users SET main_balance = main_balance - ? WHERE id = ? AND main_balance >= ?').run(coins, user.id, coins);
  if (upd.changes !== 1) return res.status(400).json({ error: 'Not enough balance.' });
  try {
    const { res: r, data } = await mavaRequest('/withdraw/stablecoin', {
      method: 'POST',
      body: { amount: String(usdtAmount), network, currency: 'USDT', address, customerReference: ref },
    });
    if (!r.ok || !data || data.status !== 'ok') {
      const msg = (data && data.message) || 'Withdrawal failed.';
      // Refund coins since the withdrawal did not go through.
      db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(coins, user.id);
      return res.status(400).json({ error: msg });
    }
    addTransaction(user.id, 'crypto_withdrawal', -coins, `USDT withdrawal: ${coins} coins to ${address} (${network})`);
    db.prepare('INSERT INTO crypto_withdrawals (user_id, address, network, reference, coins, usdt_amount, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, address, network, ref, coins, usdtAmount / 100, 'pending');
    const u = getUser(user.id);
    if (u) io.to(String(user.id)).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
    res.json({ success: true, reference: ref, coins, address });
  } catch (err) {
    // Refund coins on error.
    db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(coins, user.id);
    res.status(500).json({ error: 'Could not reach the crypto service.' });
  }
});

// Webhook for Mavapay crypto events.
app.post('/api/webhooks/crypto', express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }), (req, res) => {
  // HMAC signature verification is mandatory: reject when the secret is missing or the signature is invalid.
  const secret = process.env.MAVA_WEBHOOK_SECRET || '';
  if (!secret) return res.status(503).json({ error: 'Webhook is not set up' });
  const signature = String(req.headers['x-mavapay-signature'] || '');
  const cryptoMod = require('crypto');
  const rawPayload = (req.rawBody != null ? req.rawBody : JSON.stringify(req.body));
  const jsonPayload = JSON.stringify(req.body);
  const expectedRaw = cryptoMod.createHmac('sha256', secret).update(rawPayload).digest('hex');
  const expectedJson = cryptoMod.createHmac('sha256', secret).update(jsonPayload).digest('hex');
  const sigBuf = Buffer.from(signature);
  const rawOk = sigBuf.length === Buffer.from(expectedRaw).length && cryptoMod.timingSafeEqual(sigBuf, Buffer.from(expectedRaw));
  const jsonOk = sigBuf.length === Buffer.from(expectedJson).length && cryptoMod.timingSafeEqual(sigBuf, Buffer.from(expectedJson));
  if (!rawOk && !jsonOk) return res.status(401).json({ error: 'Invalid signature' });
  const event = req.body || {};
  const type = String(event.type || '');
  const status = String(event.status || '');
  // Idempotency: skip if this webhook ID was already processed.
  const webhookId = event.id || event.stablecoinTransactionMetadata?.id || '';
  if (webhookId) {
    const already = db.prepare('SELECT 1 FROM processed_webhooks WHERE event_id = ?').get(webhookId);
    if (already) return res.json({ received: true });
    db.prepare('INSERT OR IGNORE INTO processed_webhooks (event_id, event_type) VALUES (?, ?)').run(webhookId, type);
  }
  const id = event.id || webhookId || '';
  if (type === 'payment.received' && status === 'SUCCESS') {
    // Deposit confirmed - credit user account.
    const metadata = event.stablecoinTransactionMetadata || {};
    const address = metadata.address || '';
    const amountCents = Number(event.amount || 0);
    const coinsPerUsdt = Number(process.env.COINS_PER_USDT) > 0 ? Number(process.env.COINS_PER_USDT) : 100;
    const coins = Math.floor((amountCents / 100) * coinsPerUsdt);
    if (address && coins > 0) {
      const row = db.prepare('SELECT * FROM crypto_deposits WHERE address = ? AND status = ?').get(address, 'pending');
      if (row) {
        const expectedCents = row.usdt_amount > 0 ? Math.round(row.usdt_amount * 100) : 0;
        // If an expected amount was set, the webhook amount must match it before crediting.
        if (expectedCents > 0 && expectedCents !== amountCents) {
          const upd = db.prepare("UPDATE crypto_deposits SET status = 'review', tx_id = ? WHERE id = ? AND status = 'pending'").run(id, row.id);
          if (upd.changes === 1) {
            const u = getUser(row.user_id);
            if (u) io.to(String(row.user_id)).emit('crypto_update', { type: 'deposit', status: 'review', coins: row.coins });
          }
        } else {
          const creditCoins = expectedCents > 0 ? (row.coins > 0 ? row.coins : coins) : coins;
          if (creditCoins > 0) {
            db.transaction(() => {
              db.prepare("UPDATE crypto_deposits SET status = 'paid', tx_id = ?, usdt_amount = ?, coins = ? WHERE id = ?").run(id, amountCents / 100, creditCoins, row.id);
              db.prepare('UPDATE users SET main_balance = main_balance + ? WHERE id = ?').run(creditCoins, row.user_id);
              addTransaction(row.user_id, 'crypto_deposit', creditCoins, `USDT deposit: ${creditCoins} coins (${amountCents / 100} USDT)`);
              awardFirstDepositBonus(row.user_id);
            })();
            const u = getUser(row.user_id);
            if (u) io.to(String(row.user_id)).emit('balance_update', { main_balance: u.main_balance, stake_balance: u.stake_balance });
            if (u) io.to(String(row.user_id)).emit('crypto_update', { type: 'deposit', status: 'paid', coins: creditCoins });
          }
        }
      }
    }
  } else if (type === 'payment.sent') {
    // Withdrawal update.
    const metadata = event.stablecoinTransactionMetadata || {};
    const ref = metadata.customerReference || '';
    if (ref) {
      const row = db.prepare('SELECT * FROM crypto_withdrawals WHERE reference = ?').get(ref);
      if (row) {
        if (status === 'SUCCESS') {
          db.prepare("UPDATE crypto_withdrawals SET status = 'paid', tx_id = ?, updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ?").run(id, row.id);
        } else if (status === 'PENDING') {
          db.prepare("UPDATE crypto_withdrawals SET status = 'pending', updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ?").run(row.id);
        }
        const u = getUser(row.user_id);
        if (u) io.to(String(row.user_id)).emit('crypto_update', { type: 'withdrawal', status: status.toLowerCase(), reference: ref });
      }
    }
  }
  res.json({ received: true });
});

const PORT = process.env.PORT || 3000;
// Local use: start the server here. On Netlify Server, the entry file exports this server and Netlify listens for it.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`StakeArena server running on http://localhost:${PORT}`);
  });
}

// Close the database and the server cleanly when the process stops.
// This helps Netlify restarts and local Ctrl+C avoid corrupting the SQLite file.
function shutdown(signal) {
  console.log(`[shutdown] ${signal} received, closing...`);
  try { server.close(() => { try { db.close(); } catch (e) {} process.exit(0); }); } catch (e) { try { db.close(); } catch (e2) {} process.exit(0); }
  // Force exit if close hangs.
  setTimeout(() => { try { db.close(); } catch (e) {} process.exit(0); }, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = server;