// Adds a staff account from the command line. The first account must be made
// here (as owner); after that the admin panel can add more.
//   npm run staff:add
import "../env.ts";
import { createInterface } from "node:readline/promises";
import { dbPath, ensureDataDirs } from "../config.ts";
import { openDb } from "../db.ts";
import { addStaff, countOwners, MIN_PASSWORD, type Role } from "../staff.ts";

ensureDataDirs();
const db = openDb(dbPath);
const rl = createInterface({ input: process.stdin, output: process.stdout });
// Reading lines through one iterator works both when typing and when answers are piped in.
const lines = rl[Symbol.asyncIterator]();
async function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const next = await lines.next();
  return next.done ? "" : next.value;
}

const name = (await ask("Full name: ")).trim();
const username = (await ask("Username: ")).trim().toLowerCase();
const defaultRole: Role = countOwners(db) === 0 ? "owner" : "scanner";
const role = ((await ask(`Role (owner / manager / scanner) [${defaultRole}]: `)).trim() || defaultRole) as Role;
const password = await ask(`Password (at least ${MIN_PASSWORD} characters): `);
rl.close();

if (!name || !/^[a-z0-9._-]{3,30}$/.test(username)) {
  console.error("A name and a username of 3-30 letters/numbers (no spaces) are needed.");
  process.exit(1);
}
if (!["owner", "manager", "scanner"].includes(role)) {
  console.error("Role must be owner, manager or scanner.");
  process.exit(1);
}
if (password.length < MIN_PASSWORD) {
  console.error(`The password must be at least ${MIN_PASSWORD} characters.`);
  process.exit(1);
}
if (db.prepare("SELECT 1 FROM staff WHERE username = ?").get(username)) {
  console.error("That username already exists.");
  process.exit(1);
}

await addStaff(db, name, username, password, role);
console.log(`Added ${name} (${username}) as ${role}. Sign in at /admin/ or /scan/.`);
