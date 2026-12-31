import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// Run after `npm run package`. Check emitted executable JS, including lazy
// chunks and workers, rather than source maps or extracted license text.
const root = path.resolve(process.argv[2] ?? `.webpack/${process.arch}`);
const files = [];
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file);
    else if (/\.(?:c|m)?js$/.test(entry.name)) files.push(file);
  }
}
await walk(root);
for (const required of ['main/index.js', 'renderer/main_window/index.js', 'renderer/main_window/preload.cjs']) {
  if (!files.includes(path.join(root, required))) throw new Error(`Missing production bundle: ${required}`);
}
for (const file of files) {
  const bytes = await readFile(file);
  const offset = bytes.findIndex(byte => byte > 127);
  if (offset !== -1) throw new Error(`${path.relative(root, file)} has a non-ASCII byte at ${offset}`);
}
console.log(`ASCII-only: ${files.length} JavaScript files in ${root}`);
