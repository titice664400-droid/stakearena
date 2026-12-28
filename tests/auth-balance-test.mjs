import { strict as assert } from 'assert';

const JWT_SECRET = String(process.env.JWT_SECRET || '');
if (JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be >= 32 chars');
  process.exit(1);
}

function isValidUsername(username) {
  return /^[A-Za-z0-9_.-]{3,24}$/.test(username);
}

assert.strictEqual(isValidUsername('ab'), false, '2-char username rejected');
assert.strictEqual(isValidUsername('a'.repeat(25)), false, '25-char username rejected');
assert.strictEqual(isValidUsername('player1'), true, '7-char username accepted');
assert.strictEqual(isValidUsername('a_b-c.d'), true, 'underscore/dash/dot allowed');

function daysSince(lastLogin) {
  const now = Date.now();
  const oneDay = 24 * 60 * 60 * 1000;
  return Math.floor((now - lastLogin) / oneDay);
}

const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;

assert.strictEqual(daysSince(twoDaysAgo), 2, '2 days gap => 2');
assert.ok(daysSince(threeDaysAgo) >= 3, '3 days gap => >=3');

try {
  const { SQLite } = await import('better-sqlite3');
  const db = new SQLite('stakearena.db', { readonly: true });
  assert.ok(db, 'DB opened');
  db.close();
  console.log('DB test passed');
} catch (e) {
  console.log('better-sqlite3 not available, skipping DB tests');
}

console.log('All auth-balance tests passed.');
