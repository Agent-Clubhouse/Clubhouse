import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? `.webpack/${process.arch}/renderer`);
const entry = path.join(root, 'main_window/index.js');
async function facts(file) {
  const js = await readFile(file, 'utf8');
  if (!js.length || !js.includes(`sourceMappingURL=${path.basename(file)}.map`)) throw new Error(`Missing JavaScript or source-map link: ${file}`);
  const map = JSON.parse(await readFile(`${file}.map`, 'utf8'));
  map.sources = map.sources.map(source => source.replaceAll('\\', '/'));
  return map;
}
const eager = await facts(entry);
const features = {
  Monaco: /node_modules\/monaco-editor\//,
  Mermaid: /node_modules\/mermaid\//,
  PDF: /(?:node_modules\/pdfjs-dist\/|\/pdf-document\.ts$)/,
  Xterm: /node_modules\/@xterm\/xterm\/lib\//,
  ProseMirror: /node_modules\/prosemirror-/,
  'Highlight.js': /node_modules\/highlight\.js\//,
  // Pages that load on first open (#4515).
  Settings: /\/features\/settings\/(?:SettingsRoutes|OrchestratorSettingsView|HelpersSettingsView)\.tsx$/,
  Help: /\/features\/help\/(?:help-content\.ts|HelpView\.tsx|content\/.*\.md)$/,
  'Welcome tour': /\/features\/welcome-tour\/(?:WelcomeTour\.tsx|scenes\/.+)$/,
  Feedback: /\/features\/feedback\/FeedbackReviewDialog\.tsx$/,
  'Agent settings': /\/features\/agents\/(?:Remote)?AgentSettingsView\.tsx$/,
  'Agent builder': /\/features\/managed\/ManagedBuilder\.tsx$/,
  'New agent page': /\/chrome\/pages\/NewAgentPage\.tsx$/,
  'Group Projects': /\/features\/group-projects\/GroupProjectsPane\.tsx$/,
  'Call indicator': /\/voice\/indicator-v3\/CosmicIndicatorV3\.tsx$/,
  Dispatcher: /\/features\/dispatcher\/DispatcherView\.tsx$/,
  'Command palette': /\/features\/command-palette\/CommandPalette\.tsx$/,
  'Pop-out window': /\/features\/popout\/PopoutWindow\.tsx$/,
  'Transcript message module': /\/features\/agents\/chat\/MessageBlocks\.tsx$/,
  'Transcript tool card module': /\/features\/agents\/chat\/ToolBlocks\.tsx$/,
  'Chat file preview module': /\/features\/agents\/chat\/rich\/FileChips\.tsx$/,
  'Chat view': /\/features\/agents\/chat\/ChatView\.tsx$/,
  'File preview': /\/components\/FilePreviewHost\.tsx$/,
  'Built-in terminal plugin': /\/plugins\/builtin\/terminal\/main\.ts$/,
  'Built-in files plugin': /\/plugins\/builtin\/files\/main\.ts$/,
  'Built-in browser plugin': /\/plugins\/builtin\/browser\/main\.ts$/,
  'Built-in git plugin': /\/plugins\/builtin\/git\/main\.ts$/,
  'Built-in canvas plugin': /\/plugins\/builtin\/canvas\/main\.ts$/,
  'Built-in group-project plugin': /\/plugins\/builtin\/group-project\/main\.ts$/,
  'Built-in sticky-note plugin': /\/plugins\/builtin\/sticky-note\/main\.ts$/,
  'Agent details': /\/features\/agents\/details\/(?:AgentDetails|RemoteAgentDetailsView)\.tsx$/,
  'Changes review': /\/features\/agents\/review\/ChangesReview\.tsx$/,
};
const lazy = [];
async function walk(dir) {
  for (const file of await readdir(dir, { withFileTypes: true })) {
    const name = path.join(dir, file.name);
    if (file.isDirectory()) await walk(name);
    else if (path.basename(name) === 'index.js.map' && name !== `${entry}.map`) {
      lazy.push(await facts(name.slice(0, -4)));
    }
  }
}
await walk(root);
for (const [feature, pattern] of Object.entries(features)) {
  if (eager.sources.some(source => pattern.test(source))) throw new Error(`${feature} remains in the eager renderer`);
  if (!lazy.some(map => map.sources.some(source => pattern.test(source)))) throw new Error(`${feature} missing from lazy chunks`);
}
console.log(`Renderer eager JavaScript: ${(await stat(entry)).size} bytes; ${Object.keys(features).join(', ')} are in separate chunks`);
