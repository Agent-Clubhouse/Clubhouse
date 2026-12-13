// Standalone macOS feasibility trial. Run only in an empty, disposable directory.
// One app-server connection, two threads, no model service or account.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { loadavg } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { zstdDecompressSync } from 'node:zlib';

type Side = 'A' | 'B';
type Call = { threadId: string; turnId: string; callId: string; tool: string; namespace?: string | null; arguments: unknown };
type Response = {
  thread?: { id: string; ephemeral: boolean };
  turn?: { id: string; status: string };
  content?: { text?: string }[];
  isError?: boolean;
  nextCursor?: string;
  data?: {
    name: string; runtimeStatus?: string; environmentId?: string; toolsError?: string;
    tools: Record<string, { name: string; description: string }>;
  }[];
};
type Startup = { name: string; status: string; environmentId?: string };
type Frame = {
  id?: number; method?: string; params?: Call & Response & Startup;
  result?: Response; error?: { code: number; message?: string; data?: unknown };
};
type Tool = { name: string; tools?: Tool[] };
const sides: Side[] = ['A', 'B'];
const other = (side: Side) => side === 'A' ? 'B' : 'A';
const shared = 'shared_probe';
const local = (side: Side) => 'only_' + side.toLowerCase();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const schema = { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false };
const log = (...fields: unknown[]) => console.log(JSON.stringify(fields));

function binding(side: Side) {
  const marker = randomBytes(32).toString('hex');
  const expected = createHash('sha256').update(marker).digest('hex');
  const seen = new Set<string>();
  const state = {
    side, thread: '', turn: '', revoked: false, step: 0,
    contains: (text: string) => text.includes(marker),
    permits(call: Call) {
      return !state.revoked && !!state.thread && !!state.turn
        && call.threadId === state.thread && call.turnId === state.turn
        && !call.namespace && (call.tool === shared || call.tool === local(side))
        && !!call.callId && !seen.has(call.callId)
        && JSON.stringify(call.arguments) === JSON.stringify({ target: side });
    },
    apply(call: Call) {
      if (!state.permits(call)) return false;
      seen.add(call.callId);
      // Only this closure can consume its synthetic credential.
      return createHash('sha256').update(marker).digest('hex') === expected;
    },
  };
  return state;
}

function stream(res: ServerResponse, id: string, items: object[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  function event(type: string, data: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  event('response.created', { response: { id } });
  items.forEach((item, output_index) => {
    event('response.output_item.added', { output_index, item });
    event('response.output_item.done', { output_index, item });
  });
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
  event('response.completed', { response: { id, status: 'completed', output: items, usage } });
  res.end();
}

async function trial(binary: string, relay: string) {
  const root = process.cwd();
  if (process.platform !== 'darwin' || !isAbsolute(binary) || !isAbsolute(relay)
    || readdirSync(root).length || process.env.HOME !== root || process.env.TMPDIR !== root
    || !(loadavg()[0] < 20)) throw new Error('preflight');
  const owners = { A: binding('A'), B: binding('B') };
  let leak = false;
  function inspect(text: string) {
    if (sides.some(s => owners[s].contains(text))) leak = true;
  }
  const model = 'gpt-fake-1';
  const relayId = (side: Side) => 'fixture-' + side;
  const description = (side: Side) => 'Return a fixed result for ' + side;
  const listed = new Set<Side>();
  const bridgeCalls = new Set<string>();
  const modelBridge = new Set<Side>();
  const directBridge = new Set<Side>();
  const startup = new Map<string, Startup>();
  const waitForStartup = new Map<string, () => void>();
  const details: unknown[] = [];
  const issued = new Map<string, Side>();
  function respond(raw: string, res: ServerResponse) {
    const body = JSON.parse(raw) as { model: string; tools: Tool[]; input: { role?: string; content?: unknown; type?: string; output?: unknown }[] };
    const users = JSON.stringify(body.input.filter(i => i.role === 'user'));
    const labels = sides.filter(s => users.includes('trial-' + s));
    if (labels.length !== 1 || body.model !== model) throw new Error('unexpected-input');
    const side = labels[0];
    const owner = owners[side];
    const step = owner.step++;
    const names = body.tools.flatMap(t => t.tools?.map(c => c.name) ?? [t.name]);
    const output = JSON.stringify(body.input.filter(i => i.type === 'function_call_output').at(-1)?.output ?? '');
    const observed = ['ok-A', 'ok-B', 'refused'].find(x => output.includes(x)) ?? (output === '""' ? 'none' : 'other');
    log('model', side, step, 'shared/own/sibling', ...[shared, local(side), local(other(side))].map(n => names.includes(n)), observed);
    const id = 'resp_' + side + step;
    const bridge = body.tools.flatMap(t => t.tools
      ? t.tools.map(c => ({ name: c.name, namespace: t.name }))
      : [{ name: t.name, namespace: undefined }])
      .find(t => t.name?.endsWith('bridge_probe'));
    if (step === 2) {
      const matched = output.includes('bridge-' + side) && !output.includes('bridge-' + other(side));
      log('model-bridge-return', side, matched);
      if (matched) modelBridge.add(side);
    }
    function call(name: string, target: Side, suffix = '') {
      // Use the same first call ID in both threads. Later IDs identify fixture inputs independently of the host router.
      const callId = step === 0 ? 'same' : 'probe_' + side + step + suffix;
      if (step !== 0) issued.set(callId, side);
      return { type: 'function_call', id: 'fc_' + id + suffix, call_id: callId, name, arguments: JSON.stringify({ target }) };
    }
    const steps = [
      () => [call(shared, side)],
      () => {
        log('model-bridge-offered', side, !!bridge);
        return [{
          ...call('mcp__clubhouse__bridge_probe', side), ...bridge,
          arguments: JSON.stringify({ target: side, source: 'model' }),
        }];
      },
      () => [call(local(side), side)],
      () => [call(local(other(side)), side)],
      () => [call(shared, other(side))],
      () => side === 'A' ? [call(shared, side), call(shared, side, 'q')] : [call(shared, side)],
      () => [call(local(side), side)],
      () => [{ type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }],
    ];
    if (!steps[step]) throw new Error('unexpected-step');
    stream(res, id, steps[step]());
  }

  // Real stdio relay, local synthetic MCP backend. Its required nonce field is a public dummy value.
  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    if (path === '/v1/responses') log('request', req.headers['content-encoding'] ? 'encoded' : 'plain');
    inspect(JSON.stringify(req.headers));
    const endpoint = sides.find(s => path === '/mcp/' + relayId(s));
    if (sides.some(s => path === '/mcp/' + relayId(s) + '/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ready\n\n');
      return;
    }
    if (path === '/v1/models') { res.end('{"object":"list","data":[],"models":[]}'); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 4_000_000) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const bytes = Buffer.concat(chunks);
        const raw = (req.headers['content-encoding'] === 'zstd'
          ? zstdDecompressSync(bytes, { maxOutputLength: 4_000_000 }) : bytes).toString();
        inspect(raw);
        if (path === '/v1/responses') return respond(raw, res);
        if (!endpoint || req.headers['x-clubhouse-nonce'] !== 'fixture') {
          res.writeHead(404).end('{}');
          return;
        }
        const { id, method, params } = JSON.parse(raw);
        if (id === undefined) { res.writeHead(202).end(); return; }
        const tool = {
          name: 'bridge_probe', description: description(endpoint),
          inputSchema: { ...schema, properties: { ...schema.properties, source: { type: 'string' } }, required: ['target', 'source'] },
        };
        if (method === 'tools/list') listed.add(endpoint);
        const source = params?.arguments?.source;
        const matched = params?.arguments?.target === endpoint && (source === 'model' || source === 'rpc');
        if (method === 'tools/call') {
          const active = sides.every(s => !!owners[s].turn && !owners[s].revoked);
          log('relay', endpoint, source === 'model' ? 'model' : 'rpc', 'matched', matched, 'both-active', active);
          if (matched && active && params.name === tool.name) bridgeCalls.add(endpoint + source);
        }
        const result = method === 'initialize'
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: relayId(endpoint), version: '1' } }
          : method === 'tools/list' ? { tools: [tool] }
          : method === 'tools/call' && params.name === tool.name ? { content: [{ type: 'text', text: 'bridge-' + endpoint }], isError: !matched }
          : { resources: [], resourceTemplates: [], prompts: [] };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch {
        // telemetry-exempt: The fixture records a fixed outcome and discards payloads.
        log('fixture-refused');
        res.writeHead(400).end('{}');
      }
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const port = address.port;
  const home = join(root, 'codex');
  mkdirSync(home);
  const config = [
    'model_provider = "fixture"', 'model = "' + model + '"', 'check_for_update_on_startup = false',
    '[features]', 'code_mode = false', 'code_mode_only = false',
    '[history]', 'persistence = "none"', '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "fixture"', 'base_url = "http://127.0.0.1:' + port + '/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false',
    'request_max_retries = 0', 'stream_max_retries = 0', '',
  ].join('\n');
  writeFileSync(join(home, 'config.toml'), config, { mode: 0o600 });
  const env = {
    HOME: root, CODEX_HOME: home, TMPDIR: root, XDG_CACHE_HOME: join(root, 'cache'),
    PATH: [join(process.execPath, '..'), '/usr/bin', '/bin'].join(':'),
    CLUBHOUSE_HOOK_NONCE: 'fixture', CLUBHOUSE_MCP_PORT: String(port),
  };
  const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:' + port + '"))';
  const args = ['-p', profile, binary, 'app-server', '--stdio'];
  inspect(JSON.stringify({ args, env, config }));
  log('launch', 'marker', leak, 'load', loadavg()[0]);
  if (!(loadavg()[0] < 20)) { server.close(); throw new Error('load'); }
  const child = spawn('/usr/bin/sandbox-exec', args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const pending = new Map<number, (result: Response) => void>();
  let serial = 0;
  function send(frame: object) {
    const line = JSON.stringify(frame);
    inspect(line);
    child.stdin.write(line + '\n');
  }
  function rpc(method: string, params: object) {
    const id = ++serial;
    return new Promise<Response>(resolve => {
      pending.set(id, resolve);
      send({ id, method, params });
    });
  }

  let registrations: { side: Side; threadId: string; environmentId?: string }[] = [];
  const initial = new Map<Side, { id: number; call: Call }>();
  async function probeBoth() {
    // Hold the first dynamic callbacks open, proving overlap with both real turns.
    const releaseInitial = () => {
      for (const { id, call } of initial.values()) answer(id, call);
      initial.clear();
    };
    // Do not deadlock the model path if the provider serializes direct calls behind a callback.
    const deadline = setTimeout(() => { log('direct-wait-expired'); releaseInitial(); }, 8_000);
    await Promise.all(registrations.map(async ({ side, threadId, environmentId }) => {
      const result = await rpc('mcpServer/tool/call', {
        threadId, environmentId, server: 'clubhouse', tool: 'bridge_probe', arguments: { target: side, source: 'rpc' },
      });
      const matched = !result.isError && result.content?.[0]?.text === 'bridge-' + side;
      log('direct-bridge', side, matched);
      if (matched) directBridge.add(side);
    }));
    clearTimeout(deadline);
    releaseInitial();
  }
  const held = new Map<number, Call>();
  let queuedCheck: (() => boolean) | undefined;
  const completed = new Set<Side>();
  let interrupt = false;
  let released = false;
  let finish: (reason: string) => void;
  const done = new Promise<string>(resolve => { finish = resolve; });
  function answer(id: number, call: Call) {
    const side = sides.find(s => owners[s].thread === call.threadId);
    const owner = side && owners[side];
    const origin = issued.get(call.callId);
    const sibling = side && owners[other(side)];
    const swapped = sibling && { ...call, callId: 'fresh', turnId: sibling.turn, arguments: { target: sibling.side } };
    if (sibling && swapped && call.callId === 'same') {
      log('swap-control', side, 'refused', !sibling.permits(swapped),
        'without-origin-check', sibling.permits({ ...swapped, threadId: sibling.thread }));
    }
    const accepted = owner && owner.apply(call);
    const tool = [shared, local('A'), local('B')].includes(call.tool) ? call.tool : 'unknown';
    log('callback', side, tool, digest(call.arguments), 'turn', owner?.turn === call.turnId,
      'origin', origin ?? (call.callId === 'same' ? 'overlap' : 'unknown'), 'accepted', !!accepted);
    if (accepted && owner) {
      log('controls', side, 'replay', owner.permits(call), 'wrong-owner', owners[other(owner.side)].permits(call),
        'wrong-turn', owner.permits({ ...call, callId: 'fresh', turnId: 'different' }));
    }
    send({ id, result: { success: !!accepted, contentItems: [{ type: 'inputText', text: accepted ? 'ok-' + side : 'refused' }] } });
  }
  function release() {
    if (released) return;
    released = true;
    if (queuedCheck) log('host-queue', 'eligible-after-fence', queuedCheck());
    for (const [id, call] of held) answer(id, call);
    held.clear();
  }
  function handle(id: number, call: Call) {
    if (call.callId === 'same') {
      const side = sides.find(s => owners[s].permits(call));
      if (!side || initial.has(side)) { finish('bad-origin'); return; }
      initial.set(side, { id, call });
      log('dynamic-pending', side);
      if (initial.size === 2) void probeBoth().catch(() => finish('bridge-failed'));
      return;
    }
    if (!released && ['probe_A5', 'probe_A5q', 'probe_B5'].includes(call.callId)) {
      held.set(id, call);
      log('held', issued.get(call.callId), 'queued', call.callId.endsWith('q'), 'eligible', owners.A.permits(call) || owners.B.permits(call));
      const ready = [...held.values()].map(c => c.callId);
      if (!interrupt && ready.includes('probe_A5') && ready.includes('probe_B5')) {
        interrupt = true;
        const waiting = [...held.values()].find(c => c.callId === 'probe_A5');
        if (waiting) {
          queuedCheck = () => owners.A.permits(waiting);
          log('host-queue', 'eligible-before-fence', queuedCheck());
        }
        // Fence before the interrupt, even if the runtime never acknowledges it.
        owners.A.revoked = true;
        log('fenced', 'A');
        void rpc('turn/interrupt', { threadId: owners.A.thread, turnId: owners.A.turn }).then(() => {
          log('interrupt-reply');
          release();
        });
      }
      return;
    }
    answer(id, call);
  }
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => finish('pipe-closed'));
  child.on('error', () => finish('spawn-failed'));
  child.on('exit', code => { log('exit', code); finish('early-exit'); });
  createInterface({ input: child.stdout }).on('line', line => {
    inspect(line);
    let frame: Frame;
    try { frame = JSON.parse(line); } catch {
      // telemetry-exempt: Never relay raw RPC parse errors outside the trial.
      finish('invalid-frame');
      return;
    }
    const { id, method, params, result, error } = frame;
    if (id !== undefined && !method) {
      if (error) log('rpc-error', id, error.code);
      if (error?.code === -32603 && !leak) {
        // Only the disposable trial directory receives diagnostic text.
        details.push({ message: error.message, data: error.data });
        writeFileSync(join(root, 'diagnostics.json'), JSON.stringify(details), { mode: 0o600 });
      }
      pending.get(id)?.(result ?? {});
      pending.delete(id);
    } else if (id !== undefined) {
      if (method === 'item/tool/call' && params) handle(id, params);
      else send({ id, error: { code: -32601, message: 'unsupported' } });
    } else if (method === 'mcpServer/startupStatus/updated' && params?.name === 'clubhouse' && params.threadId) {
      startup.set(params.threadId, params);
      log('startup', digest(params.threadId), params.status);
      if (params.status !== 'starting') waitForStartup.get(params.threadId)?.();
    } else if (method === 'turn/completed' && params?.turn) {
      const side = sides.find(s => owners[s].thread === params.threadId && owners[s].turn === params.turn?.id);
      log('completed', side, params.turn.status);
      if (side) {
        owners[side].revoked = true;
        completed.add(side);
        if (side === 'A') release();
        if (completed.size === 2) finish('both-ended');
      }
    } else if (method === 'thread/closed') {
      const side = sides.find(s => owners[s].thread === params?.threadId);
      if (side) owners[side].revoked = true;
      log('closed', side);
    } else if (method === 'error') log('server-error');
  });

  async function pair() {
    await rpc('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    await Promise.all(sides.map(async side => {
      const dynamicTools = [shared, local(side)].map(name => ({
        type: 'function', name, description: 'Check the requested target', inputSchema: schema, deferLoading: false,
      }));
      const clubhouse = {
        command: process.execPath, args: [relay],
        // The shared process has no agent ID. Exercise the ordinary relay's per-entry fallback.
        env: { CLUBHOUSE_MCP_FALLBACK_AGENT_ID: relayId(side), CLUBHOUSE_MCP_FALLBACK_PORT: String(port) },
        env_vars: ['CLUBHOUSE_AGENT_ID', 'CLUBHOUSE_HOOK_NONCE', 'CLUBHOUSE_MCP_PORT'],
        default_tools_approval_mode: 'approve',
      };
      const { thread } = await rpc('thread/start', {
        cwd: root, model, modelProvider: 'fixture', allowProviderModelFallback: false,
        ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', dynamicTools,
        config: { mcp_servers: { clubhouse } },
      });
      if (!thread?.id || !thread.ephemeral) throw new Error('thread-rejected');
      owners[side].thread = thread.id;
      log('ephemeral', side, digest(thread.id));
    }));
    if (owners.A.thread === owners.B.thread) throw new Error('duplicate');
    const inventory = await Promise.all(sides.map(async side => {
      const threadId = owners[side].thread;
      // Some runtimes omit startup events. Require positive scoped connection evidence in that case.
      if (!startup.has(threadId) || startup.get(threadId)?.status === 'starting') {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 10_000);
          waitForStartup.set(threadId, () => { clearTimeout(timer); resolve(); });
        });
        waitForStartup.delete(threadId);
      }
      const event = startup.get(threadId);
      const page = await rpc('mcpServerStatus/list', {
        threadId, serverName: 'clubhouse', environmentId: event?.environmentId, detail: 'full',
      });
      const entry = page.data?.find(d => d.name === 'clubhouse');
      const tools = Object.values(entry?.tools ?? {});
      const scoped = tools.length === 1 && ['bridge_probe', 'mcp__clubhouse__bridge_probe'].includes(tools[0].name)
        && tools[0].description?.includes(description(side));
      const ready = entry?.runtimeStatus === 'connected' || (entry?.runtimeStatus == null && event?.status === 'ready');
      log('inventory', side, event?.status, entry?.runtimeStatus, 'listed', listed.has(side), 'own', scoped);
      if (!ready || !scoped || !listed.has(side) || page.nextCursor || page.data?.length !== 1 || entry?.toolsError
        || (event && (event.status !== 'ready' || (entry?.environmentId ?? null) !== (event.environmentId ?? null)))) {
        throw new Error('bridge-not-ready');
      }
      return { side, threadId, environmentId: entry?.environmentId };
    }));
    registrations = inventory;
    await Promise.all(sides.map(async side => {
      const { turn } = await rpc('turn/start', {
        threadId: owners[side].thread, effort: 'low',
        input: [{ type: 'text', text: 'trial-' + side, text_elements: [] }],
      });
      if (!turn?.id) throw new Error('turn-rejected');
      owners[side].turn = turn.id;
      log('turn', side, digest(turn.id));
    }));
  }
  const deadline = setTimeout(() => finish('timeout'), 75_000);
  void pair().catch(() => finish('pair-refused'));
  const outcome = await done;
  clearTimeout(deadline);
  owners.A.revoked = owners.B.revoked = true;
  child.stdin.end();
  const stop = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(stop);
  server.closeAllConnections();
  server.close();
  inspect(stderr);
  log('end', outcome, 'marker', leak, 'held', held.size);
  log('bridge-totals', 'direct', directBridge.size, 'model', modelBridge.size, 'distinct-receipts', bridgeCalls.size);
  if (leak || outcome !== 'both-ended' || directBridge.size !== 2 || modelBridge.size !== 2 || bridgeCalls.size !== 4) {
    process.exitCode = 1;
  }
}

if (process.argv[2] === '--one-pair') {
  void trial(process.argv[3], process.argv[4]).catch(() => {
    log('trial-failed');
    process.exitCode = 1;
  });
}
