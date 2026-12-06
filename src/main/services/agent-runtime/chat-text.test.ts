import { describe, it, expect } from 'vitest';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../../shared/chat';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';
import { chatEventsToText } from './chat-text';
import { scrubInteractionText, summarizeQuestionEvent } from './pending-interaction-summary';

let seq = 0;
function ev<T extends ChatEventType>(type: T, data: ChatEventDataMap[T]): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's', seq: ++seq, ts: 1, type, data } as ChatEvent;
}

describe('chatEventsToText', () => {
  it('renders messages, tools and markers other agents poll for', () => {
    const text = chatEventsToText([
      ev('user_message', { messageId: 'u', content: [{ type: 'text', text: '[TASK:t1] run tests' }], source: 'mcp', delivery: 'prompt' }),
      ev('tool_call', { toolCallId: 'x', kind: 'execute', title: 'npm test', status: 'in_progress' }),
      ev('tool_call_update', { toolCallId: 'x', status: 'completed' }),
      ev('agent_message', { messageId: 'm', text: 'All green.\nTASK_RESULT:t1 pass' }),
      ev('agent_message_chunk', { messageId: 'm2', text: 'Still ' }),
      ev('agent_message_chunk', { messageId: 'm2', text: 'typing' }),
    ], 50);
    expect(text).toContain('> [TASK:t1] run tests');
    expect(text).toContain('[tool] npm test (in_progress)');
    expect(text).toContain('TASK_RESULT:t1 pass');
    expect(text.endsWith('Still typing')).toBe(true);
  });

  it('notes queued messages removed before delivery (#2413)', () => {
    const text = chatEventsToText([
      ev('user_message', { messageId: 'q', content: [{ type: 'text', text: 'later' }], source: 'user', delivery: 'queued' }),
      ev('queue_removed', { messageIds: ['q'] }),
    ], 50);
    expect(text).toBe('> later\n[removed from queue] 1 message');
  });

  it('keeps only the last N lines', () => {
    const text = chatEventsToText([ev('agent_message', { messageId: 'm', text: 'a\nb\nc\nd' })], 2);
    expect(text).toBe('c\nd');
  });

  it('renders pending question events across Claude, Codex, and Copilot shapes (#4751)', () => {
    const text = chatEventsToText([
      ev('tool_call', { toolCallId: 'tc1', kind: 'other', title: 'AskUserQuestion', status: 'pending' }),
      ev('question', {
        requestId: 'q-claude',
        toolCallId: 'tc1',
        questions: [{
          id: 'Which branch?',
          header: 'Branch',
          prompt: 'Which branch?',
          options: [
            { id: 'main', label: 'main', description: 'Default branch' },
            { id: 'dev', label: 'dev' },
          ],
          multiSelect: false,
          allowFreeText: true,
        }],
      }),
      ev('question', {
        requestId: 'q-codex',
        routedTo: { agentId: 'orch', name: 'Lead' },
        questions: [{
          id: 'areas',
          header: 'Auth',
          prompt: 'Auth: Choose authentication areas',
          options: [
            { id: 'oauth', label: 'OAuth', description: 'Token: standard OAuth flow' },
            { id: 'saml', label: 'SAML' },
          ],
          multiSelect: true,
          allowFreeText: false,
        }],
      }),
      ev('question', {
        requestId: 'q-copilot',
        questions: [{
          id: 'tag',
          prompt: 'Enter the release tag',
          allowFreeText: true,
        }],
      }),
    ], 100);

    expect(text).toContain('[question]');
    expect(text).toContain('1. Branch. Which branch?');
    expect(text).toContain('Options: "main" (Default branch); "dev"');
    expect(text).toContain('Pick one. Your own text is fine too.');
    expect(text).toContain('[question] (routed to Lead)');
    // Agent-authored prose stays as the user would see it.
    expect(text).toContain('1. Auth. Auth: Choose authentication areas');
    expect(text).toContain('Options: "OAuth" (Token: standard OAuth flow); "SAML"');
    expect(text).toContain('Pick one or more.');
    expect(text).toContain('1. Enter the release tag');
    expect(text).toContain('Free-text answer allowed.');
  });

  it('renders question_resolved outcomes for answered and cancelled questions (#4751)', () => {
    const text = chatEventsToText([
      ev('question', {
        requestId: 'q1',
        questions: [
          {
            id: 'q-branch',
            header: 'Branch',
            prompt: 'Which branch?',
            options: [{ id: 'opt_main', label: 'main' }, { id: 'opt_dev', label: 'dev' }],
            multiSelect: false,
            allowFreeText: true,
          },
          {
            id: 'q-areas',
            header: 'Areas',
            prompt: 'Which areas?',
            options: [{ id: 'opt_ui', label: 'UI' }, { id: 'opt_api', label: 'API' }],
            multiSelect: true,
            allowFreeText: false,
          },
        ],
      }),
      ev('question_resolved', {
        requestId: 'q1',
        answers: { 'q-branch': 'opt_main', 'q-areas': ['opt_ui', 'opt_api'] },
      }),
      ev('question', {
        requestId: 'q2',
        questions: [{ id: 'q-cancel', prompt: 'Continue?', allowFreeText: true }],
      }),
      ev('question_resolved', { requestId: 'q2', answers: {}, cancelled: true }),
    ], 100);

    expect(text).toContain('[question resolved]');
    expect(text).toContain('Branch: "main"');
    expect(text).toContain('Areas: "UI", "API"');
    expect(text).toContain('[question resolved] cancelled');
  });

  it('renders bounded, secret-scrubbed permission_request details without approval handles (#4751)', () => {
    const ghToken = 'ghp_1234567890abcdefghijklmnop';
    const apiKey = 'sk-proj-1234567890abcdefghijklmnop';
    const text = chatEventsToText([
      ev('permission_request', {
        requestId: 'perm-1',
        title: 'Run shell command',
        toolName: 'Bash',
        description: `curl -H "Authorization: Bearer supersecretbearer123" https://alice:hunter2@api.example.com?token=${ghToken}`,
        reason: { summary: 'Needs approval to run external command' },
        rawInput: {
          command: `export API_KEY=${apiKey} && ./deploy.sh ${'x'.repeat(2000)}`,
          apiKey: 'top-secret-field-value',
        },
        options: [
          { optionId: 'allow_secret_handle', kind: 'allow_once', label: 'Allow once' },
          { optionId: 'deny_handle', kind: 'reject_once', label: 'Deny' },
        ],
      }),
      ev('permission_resolved', {
        requestId: 'perm-1',
        optionId: 'allow_secret_handle',
        decision: 'allow',
        by: 'user',
      }),
    ], 100);

    expect(text).toContain('[needs permission] Run shell command');
    expect(text).toContain('Needs approval to run external command');
    expect(text).toContain('[permission resolved] allow');
    // Secrets are scrubbed.
    expect(text).not.toContain(ghToken);
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain('supersecretbearer123');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('top-secret-field-value');
    // Strictly read-only: no approval option handles exposed.
    expect(text).not.toContain('allow_secret_handle');
    expect(text).not.toContain('deny_handle');
    // Bounded output even with large rawInput.
    expect(text.length).toBeLessThan(2000);
  });

  it('scrubs secret tokens inside question prompts and answers without mangling normal prose (#4751)', () => {
    const secret = 'sk-ant-api03-1234567890abcdefghijklmnop';
    const text = chatEventsToText([
      ev('question', {
        requestId: 'q-sec',
        questions: [{
          id: 'q1',
          header: 'Auth',
          prompt: `Auth: Should we rotate ${secret} or keep existing config?`,
          options: [{ id: 'a', label: 'Rotate', description: 'Token: rotate credentials safely' }],
          allowFreeText: true,
        }],
      }),
      ev('question_resolved', {
        requestId: 'q-sec',
        answers: { q1: `Use https://admin:s3cr3tPass@vault.internal with ${secret}` },
      }),
    ], 100);

    expect(text).toContain('Auth: Should we rotate');
    expect(text).toContain('Token: rotate credentials safely');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('s3cr3tPass');
  });

  it('scrubs prefixed env assignments, camelCase/prefixed JSON keys, and Authorization: Token/api_key while preserving prose (#4751 H1)', () => {
    const probes = [
      'DB_PASSWORD=hunter2',
      'GITHUB_TOKEN=raw_github_secret_987654',
      'OPENAI_API_KEY=raw_openai_secret_987654',
      'JWT_SECRET=raw_jwt_signing_987654',
      'AWS_SECRET_ACCESS_KEY=raw_aws_secret_987654',
      '{"db_password":"json_db_pass_987","githubToken":"json_gh_tok_987","openaiApiKey":"json_oa_key_987"}',
      'Authorization: Token raw_auth_token_987654',
      'Authorization: api_key raw_auth_apikey_987654',
      'APP_PRIVATE_KEY=raw_priv_key_987',
      'SVC_CREDENTIAL=raw_cred_val_987',
    ];
    const text = chatEventsToText([
      ev('question', {
        requestId: 'q-h1',
        questions: [{
          id: 'q1',
          header: 'Auth',
          prompt: `Auth: Choose flow. Token: standard OAuth flow. Password: Should we require 12+ chars? ${probes.join(' | ')}`,
          options: [{ id: 'a', label: 'OAuth', description: 'Token: standard OAuth flow' }],
          allowFreeText: true,
        }],
      }),
    ], 100);

    // Prose controls stay intact.
    expect(text).toContain('Auth: Choose flow.');
    expect(text).toContain('Token: standard OAuth flow.');
    expect(text).toContain('Password: Should we require 12+ chars?');
    expect(text).toContain('Options: "OAuth" (Token: standard OAuth flow)');
    // All 7+ secret probe values are scrubbed.
    for (const secretValue of [
      'hunter2',
      'raw_github_secret_987654',
      'raw_openai_secret_987654',
      'raw_jwt_signing_987654',
      'raw_aws_secret_987654',
      'json_db_pass_987',
      'json_gh_tok_987',
      'json_oa_key_987',
      'raw_auth_token_987654',
      'raw_auth_apikey_987654',
      'raw_priv_key_987',
      'raw_cred_val_987',
    ]) {
      expect(text, `leaked ${secretValue}`).not.toContain(secretValue);
    }
  });

  it('bounds routedTo.name to MAX_HEADER_CHARS in rendered question header (#4751 L1)', () => {
    const longName = 'Orchestrator-' + 'Z'.repeat(500);
    const text = chatEventsToText([
      ev('question', {
        requestId: 'q-l1',
        routedTo: { agentId: 'orch', name: longName },
        questions: [{ id: 'q1', prompt: 'Proceed?', allowFreeText: true }],
      }),
    ], 50);

    const headerLine = text.split('\n')[0];
    expect(headerLine).toMatch(/^\[question\] \(routed to Orchestrator-Z+/);
    expect(headerLine.length).toBeLessThan(260);
    expect(headerLine).toContain('truncated');
  });

  it('scrubs 200k-char identifier, quoted, and dotted runs in linear time without ReDoS while still redacting secrets (#4751)', () => {
    const adversarial = [
      'a'.repeat(200_000),
      `"${'b'.repeat(200_000)}"`,
      'c.'.repeat(100_000),
      'DB_PASSWORD=hunter2 GITHUB_TOKEN=raw_gh_123 {"openaiApiKey":"raw_oa_123"} Authorization: Token raw_tok_123 Auth: Choose flow.',
    ].join(' ');

    const t0 = performance.now();
    const out = scrubInteractionText(adversarial);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(500);
    expect(out).toContain('Auth: Choose flow.');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('raw_gh_123');
    expect(out).not.toContain('raw_oa_123');
    expect(out).not.toContain('raw_tok_123');

    // Defense in depth: pre-cut before scrubbing preserves truncated flag on huge prompts.
    const hugePrompt = 'a'.repeat(200_000);
    const t1 = performance.now();
    const summary = summarizeQuestionEvent(ev('question', {
      requestId: 'q-redos',
      questions: [{ id: 'q1', prompt: hugePrompt, allowFreeText: true }],
    }) as Extract<ChatEvent, { type: 'question' }>);
    expect(performance.now() - t1).toBeLessThan(500);
    expect(summary?.truncated).toBe(true);
    expect(summary?.questions[0].prompt).toContain('truncated');
  });
});
