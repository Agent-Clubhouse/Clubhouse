#!/usr/bin/env node
// Fake `claude` that runs the same mission in either mode, for the one-shot
// conformance test (#5455):
//   headless  claude -p <mission> ...                        (stdin closed)
//   chat      claude --input-format stream-json ...          (mission on stdin)
// It never contacts a model. The mode only decides how the mission arrives and
// whether a tool call can be asked about; everything after that is shared.
//
// Missions:
//   write    Write notes.txt, which Auto mode allows
//   guarded  Bash that needs approval in every mode, as a safety check does
//   crash    some text, then exit 3 without a result
//   wait     some text and started.txt, then runs until it is stopped
//
// Modelled, not recorded: with no --permission-prompt-tool there is nobody to
// ask, so a call that needs approval is refused and the run goes on.

import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
// Headless passes a flag and its value apart, the Agent SDK as --flag=value.
const flagValues = (name) => argv.flatMap((arg, i) => {
  if (arg === name) return [argv[i + 1]];
  return arg.startsWith(`${name}=`) ? [arg.slice(name.length + 1)] : [];
});
const flagValue = (name) => flagValues(name)[0];
const toolRules = (name) => flagValues(name).flatMap((value) => value.split(','));

const chat = flagValue('--input-format') === 'stream-json';
const canAsk = flagValue('--permission-prompt-tool') === 'stdio';
const mode = argv.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : flagValue('--permission-mode') ?? 'default';
const model = flagValue('--model') ?? 'claude-fake-1';
const allowed = toolRules('--allowedTools');
const disallowed = toolRules('--disallowedTools');
// The Agent SDK sends it with initialize instead.
let systemPrompt = flagValue('--append-system-prompt');

const FIRST_USAGE = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 };
const SECOND_USAGE = { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 160, cache_creation_input_tokens: 0 };
const RUN_USAGE = { input_tokens: 15, output_tokens: 27, cache_read_input_tokens: 260, cache_creation_input_tokens: 50 };

let lineCount = 0;
const out = (line, done) => process.stdout.write(
  `${JSON.stringify({ ...line, session_id: 'fake-one-shot', uuid: `uuid-${++lineCount}` })}\n`, done,
);
const pendingAsks = new Map();

const assistant = (id, content, usage) => out({
  type: 'assistant', message: { id, role: 'assistant', model, content, usage }, parent_tool_use_id: null,
});
const toolResult = (toolUseId, content, isError) => out({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError && { is_error: true }) }] },
  parent_tool_use_id: null,
});

function ask(toolName, input, toolUseId) {
  const requestId = `ask-${toolUseId}`;
  out({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: toolUseId, permission_suggestions: [] },
  });
  return new Promise((resolve) => pendingAsks.set(requestId, resolve));
}

async function mayRun(toolName, input, toolUseId, alwaysAsks) {
  if (disallowed.includes(toolName)) return false;
  if (allowed.includes(toolName)) return true;
  if (!alwaysAsks && (mode === 'auto' || mode === 'bypassPermissions')) return true;
  if (!canAsk) return false;
  return (await ask(toolName, input, toolUseId)).behavior === 'allow';
}

async function run(mission) {
  out({
    type: 'system', subtype: 'init', apiKeySource: 'none', claude_code_version: '2.1.300-fake', cwd: process.cwd(),
    tools: ['Bash', 'Write'], mcp_servers: [], model, permissionMode: mode, slash_commands: [], output_style: 'default', skills: [], plugins: [],
  });

  if (mission === 'crash') {
    assistant('msg_1', [{ type: 'text', text: 'Halfway there' }], FIRST_USAGE);
    // Exits once the line is out, or Windows could lose it.
    out({ type: 'system', subtype: 'status', status: null }, () => process.exit(3));
    return;
  }
  if (mission === 'wait') {
    assistant('msg_1', [{ type: 'text', text: 'Working on it' }], FIRST_USAGE);
    // Once the text is out, so stopping the run on this file can't lose it.
    out({ type: 'system', subtype: 'status', status: null }, () => writeFileSync('started.txt', 'started'));
    // Gives up after 30 s so a failed test can't leave it behind.
    setTimeout(() => process.exit(0), 30_000);
    return;
  }

  const guarded = mission === 'guarded';
  const toolName = guarded ? 'Bash' : 'Write';
  const file = guarded ? 'guarded.txt' : 'notes.txt';
  const content = `model=${model} system=${systemPrompt ?? 'none'}`;
  const input = guarded ? { command: `echo ok > ${file}` } : { file_path: file, content };
  assistant('msg_1', [{ type: 'tool_use', id: 'toolu_1', name: toolName, input }], FIRST_USAGE);
  const ran = await mayRun(toolName, input, 'toolu_1', guarded);
  if (ran) writeFileSync(file, content);
  toolResult('toolu_1', ran ? 'done' : 'Permission denied', !ran);

  const text = ran ? `Wrote ${file}` : 'That was not allowed, so nothing was changed';
  assistant('msg_2', [{ type: 'text', text }], SECOND_USAGE);
  out({
    type: 'result', subtype: 'success', is_error: false, duration_ms: 12, duration_api_ms: 10, num_turns: 1,
    result: text, total_cost_usd: 0.0123, usage: RUN_USAGE,
    modelUsage: { [model]: { inputTokens: 15, outputTokens: 27, cacheReadInputTokens: 260, cacheCreationInputTokens: 50, contextWindow: 200000 } },
  });
}

function onControlRequest({ request_id: requestId, request }) {
  if (request.subtype === 'initialize') systemPrompt = request.appendSystemPrompt ?? systemPrompt;
  const responses = {
    initialize: { commands: [], models: [], agents: [], claude_code_version: '2.1.300-fake', current_permission_mode: mode, pid: process.pid },
    get_settings: { applied: { model, effort: null } },
    mcp_status: { mcpServers: [] },
  };
  out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: responses[request.subtype] ?? {} } });
}

if (chat) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') onControlRequest(msg);
    else if (msg.type === 'control_response') pendingAsks.get(msg.response.request_id)?.(msg.response.response);
    else if (msg.type === 'user') {
      const { content } = msg.message;
      void run(typeof content === 'string' ? content : content.map((block) => block.text ?? '').join(''));
    }
  });
  // A chat CLI outlives its turn and exits when its input closes.
  lines.on('close', () => process.exit(0));
} else {
  void run(flagValue('-p'));
}
