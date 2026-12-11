import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? `.webpack/${process.arch}/renderer`);
const entry = path.join(root, 'main_window/index.js');
const eager = JSON.parse(await readFile(`${entry}.map`, 'utf8'));
const features = {
  Monaco: /node_modules\/monaco-editor\//,
  Mermaid: /node_modules\/mermaid\//,
  PDF: /(?:node_modules\/pdfjs-dist\/|\/pdf-document\.ts$)/,
};
const lazy = [];
async function walk(dir) {
  for (const file of await readdir(dir, { withFileTypes: true })) {
    const name = path.join(dir, file.name);
    if (file.isDirectory()) await walk(name);
    else if (name.endsWith('/index.js.map') && name !== `${entry}.map`) {
      lazy.push(JSON.parse(await readFile(name, 'utf8')));
    }
  }
}
await walk(root);
for (const [feature, pattern] of Object.entries(features)) {
  if (eager.sources.some(source => pattern.test(source))) throw new Error(`${feature} remains in the eager renderer`);
  if (!lazy.some(map => map.sources.some(source => pattern.test(source)))) throw new Error(`${feature} missing from lazy chunks`);
}
console.log(`Renderer eager JavaScript: ${(await stat(entry)).size} bytes; Monaco, Mermaid and PDF are in separate chunks`);
