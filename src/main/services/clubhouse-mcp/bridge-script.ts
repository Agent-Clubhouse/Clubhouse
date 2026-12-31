import * as path from 'path';

/**
 * Resolve the bridge script path. The script is copied to the webpack output
 * during build. In production it is unpacked from the asar archive so that
 * it can be spawned as a child process by `node`.
 */
export function getBridgeScriptPath(): string {
  // __dirname points inside the asar in production (e.g. .../app.asar/.webpack/main).
  // The bridge script is asar-unpacked so it can be executed by node as a child process.
  // Replace 'app.asar' with 'app.asar.unpacked' to get the real filesystem path.
  const asarPath = path.join(__dirname, 'bridge', 'clubhouse-mcp-bridge.js');
  return asarPath.replace('app.asar', 'app.asar.unpacked');
}

/**
 * Whether a server named `name` is the bridge Clubhouse itself injected: the
 * `clubhouse` key AND a `node` command running exactly this build's bridge
 * script. A project `.mcp.json` server that merely borrows the name does not
 * qualify, so it never inherits the bridge's Codex tool approval (#3366).
 */
export function isInjectedClubhouseBridge(name: string, def: unknown): boolean {
  if (name !== 'clubhouse' || !def || typeof def !== 'object') return false;
  const obj = def as Record<string, unknown>;
  const args = obj.args;
  return obj.command === 'node' && Array.isArray(args) && args.length === 1 && args[0] === getBridgeScriptPath();
}
