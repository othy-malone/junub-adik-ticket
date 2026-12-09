// Copies the project and a safe snapshot of the database to another folder,
// so losing the USB doesn't lose the business.
//   npm run backup                     -> C:\Users\<you>\Backups\Junub-Adik Ticket\<date-time>
//   npm run backup -- "E:\Some folder"  -> that folder instead
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = resolve(import.meta.dirname, "..");
const base = process.argv[2] ?? join(homedir(), "Backups", "Junub-Adik Ticket");
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const target = join(base, stamp);
mkdirSync(target, { recursive: true });

// Code and settings (node_modules is skipped: `npm install` brings it back).
for (const entry of readdirSync(root)) {
  if (["node_modules", "data", ".git"].includes(entry) || entry.startsWith("data-")) continue;
  cpSync(join(root, entry), join(target, entry), { recursive: true });
}

// The database: VACUUM INTO makes a consistent copy even while the server is running.
const dataDir = join(root, "data");
const dbFile = join(dataDir, "tickets.db");
if (existsSync(dbFile)) {
  mkdirSync(join(target, "data"), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`VACUUM INTO '${join(target, "data", "tickets.db").replace(/'/g, "''")}'`);
  db.close();
  if (existsSync(join(dataDir, "posters"))) {
    cpSync(join(dataDir, "posters"), join(target, "data", "posters"), { recursive: true });
  }
}

console.log(`Backup saved to ${target}`);
