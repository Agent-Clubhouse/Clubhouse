/**
 * SIMULATED Antigravity ACP admission harness and local 127.0.0.1 loopback MCP
 * probe fixture for the gated live-proof plan. No `agy` binary or live session
 * runs here. Passing these simulated checks cannot unblock any Antigravity route.
 */
import * as http from 'node:http';

export interface AntigravitySessionBinding {
  readonly launch: string;
  readonly installationId: string;
  readonly generation: number;
  readonly authority: string;
  readonly serverName: string;
}

export interface AntigravityAdmissionOptions {
  readonly knownSessions?: readonly string[];
  readonly workspaceServers?: readonly string[];
  readonly globalServers?: readonly string[];
}

export type AntigravityFixtureMode = 'checked' | 'omit-routing-check' | 'allow-resume-fallback';

/**
 * SIMULATED ACP session-binding model. The harness supplies the originating
 * session object by construction; whether a real `agy acp` runtime preserves
 * exclusive session-to-MCP-child routing is unproven without a live trial.
 */
export function createAntigravityAcpFixture(
  mode: AntigravityFixtureMode = 'checked',
  options: AntigravityAdmissionOptions = {},
) {
  const launches = new Set<string>();
  const knownSessions = new Set<string>(options.knownSessions ?? []);
  const existingServers = new Set<string>([
    ...(options.workspaceServers ?? []),
    ...(options.globalServers ?? []),
  ]);
  const receipts: AntigravitySessionBinding[] = [];
  let nextSessionCounter = 0;

  class AcpSession {
    readonly nativeSessionId: string;
    #closed = false;
    #reloading = false;
    #receive?: (origin: AcpSession, handle: symbol, serverName: string, tool: string, request: number) => boolean;

    constructor(nativeSessionId: string) {
      this.nativeSessionId = nativeSessionId;
    }

    admit(binding: AntigravitySessionBinding): symbol {
      if (this.#closed || this.#reloading || this.#receive || launches.has(binding.launch)) {
        throw new Error('Admission refused');
      }
      if (existingServers.has(binding.serverName)) {
        throw new Error('Server alias collision refused');
      }
      const bound = Object.freeze({ ...binding });
      launches.add(bound.launch);
      const handle = Symbol(bound.launch);
      const seen = new Set<number>();
      this.#receive = (origin, presented, serverName, tool, request) => {
        if (this.#closed || this.#reloading) return false;
        if (mode !== 'omit-routing-check' && origin !== this) return false;
        if (presented !== handle || serverName !== bound.serverName || tool !== 'echo_binding' || seen.has(request)) {
          return false;
        }
        seen.add(request);
        receipts.push(bound);
        return true;
      };
      return handle;
    }

    /**
     * Simulates a mid-session `session/load` (such as legacy model readback)
     * that must fence old admission payloads rather than re-sending them.
     */
    beginLegacyReload(): void {
      if (this.#closed) throw new Error('Session closed');
      this.#reloading = true;
      this.#receive = undefined;
    }

    async dispatch(
      target: AcpSession,
      handle: symbol,
      serverName: string,
      tool: string,
      request: number,
    ): Promise<boolean> {
      await Promise.resolve();
      return target.#receive?.(this, handle, serverName, tool, request) ?? false;
    }

    close(): void {
      this.#closed = true;
      this.#receive = undefined;
    }
  }

  function openNewSession(): AcpSession {
    const id = `acp-session-${++nextSessionCounter}`;
    knownSessions.add(id);
    return new AcpSession(id);
  }

  /**
   * Simulates ACP `session/resume` / `session/load` for a known session ID.
   * When the ID is unknown (-32002), checked mode refuses before any `session/new`
   * fallback; `allow-resume-fallback` models the unguarded driver negative control.
   */
  function reopenSession(requestedSessionId: string): AcpSession {
    if (knownSessions.has(requestedSessionId)) {
      return new AcpSession(requestedSessionId);
    }
    if (mode === 'allow-resume-fallback') {
      return openNewSession();
    }
    throw new Error('Resume refused: session not found (-32002)');
  }

  return { openNewSession, reopenSession, receipts };
}

export interface LoopbackBindingConfig {
  readonly id: string;
  readonly path: string;
  readonly expectedMarker: string;
}

export interface LoopbackReceipt {
  readonly bindingId: string;
  readonly method: string;
  readonly toolName?: string;
  readonly authorized: boolean;
}

export interface LoopbackMcpFixture {
  readonly port: number;
  readonly urlFor: (bindingId: string) => string;
  readonly receipts: readonly LoopbackReceipt[];
  closeBinding(bindingId: string): void;
  close(): Promise<void>;
}

/**
 * Deterministic local-only `127.0.0.1:0` Streamable HTTP MCP probe fixture for
 * future live-proof runs. Accepts synthetic markers only and never stores raw
 * marker values inside receipts.
 */
export async function startLoopbackMcpFixture(
  bindings: readonly LoopbackBindingConfig[],
): Promise<LoopbackMcpFixture> {
  const byPath = new Map<string, LoopbackBindingConfig>();
  const byId = new Map<string, LoopbackBindingConfig>();
  const closedBindings = new Set<string>();
  for (const b of bindings) {
    if (!b.path.startsWith('/') || !b.expectedMarker) {
      throw new Error('Invalid loopback binding configuration');
    }
    byPath.set(b.path, Object.freeze({ ...b }));
    byId.set(b.id, Object.freeze({ ...b }));
  }

  const receipts: LoopbackReceipt[] = [];

  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const binding = byPath.get(urlPath);
    if (req.method !== 'POST' || !binding) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    const auth = req.headers.authorization;
    const authorized = !closedBindings.has(binding.id) && auth === `Bearer ${binding.expectedMarker}`;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    req.on('end', () => {
      let parsed: { id?: unknown; method?: unknown; params?: { name?: unknown } } | null = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method?: unknown;
          params?: { name?: unknown };
        };
      } catch (err) {
        // telemetry-exempt: local feasibility fixture maps malformed JSON-RPC body directly to HTTP 400 / -32700.
        const message = err instanceof Error ? err.message : 'invalid_json';
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message } }));
        return;
      }

      const method = typeof parsed?.method === 'string' ? parsed.method : 'unknown';
      const toolName = typeof parsed?.params?.name === 'string' ? parsed.params.name : undefined;
      receipts.push({ bindingId: binding.id, method, ...(toolName && { toolName }), authorized });

      if (!authorized) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, error: { code: -32001, message: 'unauthorized' } }));
        return;
      }

      const id = parsed?.id ?? null;
      if (method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'antigravity-feasibility-fixture', version: '0.0.1' },
          },
        }));
        return;
      }
      if (method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [{
              name: 'echo_binding',
              description: 'Return the opaque fixture binding id (never secrets).',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            }],
          },
        }));
        return;
      }
      if (method === 'tools/call' && toolName === 'echo_binding') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: binding.id }] },
        }));
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'method_not_found' },
      }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Loopback fixture did not bind to a TCP port');
  }
  const port = address.port;

  return {
    port,
    urlFor(bindingId: string): string {
      const binding = byId.get(bindingId);
      if (!binding) throw new Error(`Unknown loopback binding: ${bindingId}`);
      return `http://127.0.0.1:${port}${binding.path}`;
    },
    receipts,
    closeBinding(bindingId: string): void {
      closedBindings.add(bindingId);
    },
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Checks capture sinks for synthetic marker leaks. Returns boolean presence per
 * marker key only, never returning or echoing sink contents.
 */
export function scanTextForMarkers(
  sinkText: string,
  markers: Readonly<Record<string, string>>,
): Readonly<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  for (const [label, value] of Object.entries(markers)) {
    result[label] = value.length > 0 && sinkText.includes(value);
  }
  return Object.freeze(result);
}
