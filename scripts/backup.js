const fs = require('fs');
const path = require('path');
const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'stakearena.db');
const outDir = path.join(__dirname, '..', 'backups');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(outDir, 'stakearena-' + stamp + '.db');
fs.copyFileSync(dbPath, dest);
console.log('Backup written to ' + dest);
// Keep only the last 14 backups
const files = fs.readdirSync(outDir).filter((f) => f.startsWith('stakearena-') && f.endsWith('.db')).sort();
while (files.length > 14) {
  const old = files.shift();
  try { fs.unlinkSync(path.join(outDir, old)); } catch (e) {}
}