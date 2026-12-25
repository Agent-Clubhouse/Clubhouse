import { describe, expect, it } from 'vitest';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatQuestion } from '../../../shared/chat/events';
import { foldPending, pendingFold, pendingOf } from '../../../shared/chat/session-folds';
import {
  formatPermissionRequestLines, formatQuestionLines, formatQuestionResolvedLines, formatRoutedToName,
  scrubInteractionText, scrubStructuredDetail, summarizePendingPermissions, summarizePendingQuestions,
  summarizePermissionRequest, summarizeQuestionEvent,
} from './pending-interaction-summary';

type Question = Extract<ChatEvent, { type: 'question' }>;
type Permission = Extract<ChatEvent, { type: 'permission_request' }>;
const envelope = { v: CHAT_CONTRACT_VERSION, agentId: 'child', sessionId: 'chat', seq: 1, ts: 10 };
const choice: ChatQuestion = {
  id: 'q', header: 'Region', prompt: 'Where?', multiSelect: true, allowFreeText: false,
  options: [{ id: 'opaque', label: 'East', description: 'Nearby' }, { id: 'other', label: 'West' }],
};

function question(questions: ChatQuestion[] = [choice], extra: Partial<Question['data']> = {}): Question {
  return { ...envelope, type: 'question', data: { requestId: 'ask', questions, ...extra } };
}

function permission(extra: Partial<Permission['data']> = {}): Permission {
  return {
    ...envelope, type: 'permission_request',
    data: {
      requestId: 'grant', title: 'Run command', toolCallId: 'call',
      options: [{ optionId: 'private-id', kind: 'allow_once', label: 'Approve' }], ...extra,
    },
  };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const suffix = '…[truncated]';

describe('interaction text', () => {
  it('preserves ordinary prose and non-secret pairs while masking prefixed credentials', () => {
    const prose = 'Auth: Choose authentication flow. Token: standard OAuth flow. COLOR=red "mode":"auto"';
    expect(scrubInteractionText(prose)).toBe(prose);
    expect(scrubInteractionText('DB_PASSWORD="two words" GitHub_Token=x&ok=yes {"openaiApiKey": "abc"}'))
      .toBe('DB_PASSWORD="<redacted>" GitHub_Token=<redacted>&ok=yes {"openaiApiKey": "<redacted>"}');
    expect(scrubStructuredDetail('password: hidden')).toBe('password: <redacted>');
  });

  it('removes auth headers, URL credentials, command flags and private key material', () => {
    const input = [
      'Bearer abcdef Basic 123456', 'Authorization: Token "two words"', 'Authorization: api_key value',
      'https://user:pass@host/path --password hidden --auth-token=hidden',
      '-----BEGIN RSA PRIVATE KEY-----\nhidden\n-----END RSA PRIVATE KEY-----',
    ];
    expect(scrubInteractionText(input.join('\n'))).toBe([
      'Bearer <redacted> Basic <redacted>', 'Authorization: Token "<redacted>"', 'Authorization: api_key <redacted>',
      'https://<redacted>@host/path --password <redacted> --auth-token=<redacted>', '<redacted>',
    ].join('\n'));
  });

  it('cuts after scrubbing a credential across the display boundary and flags a pre-cut even if redaction shrinks it', () => {
    const prefix = 'a'.repeat(188) + ' ';
    expect(formatRoutedToName(prefix + 'ghp_' + 'x'.repeat(20))).toBe(prefix + '<redacted>');
    // The routed-name pre-cut (200 + 256) falls between the two halves of the emoji.
    expect(formatRoutedToName('Bearer ' + 'x'.repeat(448) + '😀tail')).toBe('Bearer <redacted>' + suffix);
  });
});

describe('question summaries and transcripts', () => {
  it('projects read-only choices and routing without request, option or agent identifiers', () => {
    const event = question([choice, { id: 'next', prompt: 'TOKEN=x', allowFreeText: true }], {
      routedTo: { name: 'Lead DB_PASSWORD=x', agentId: 'parent' },
    });
    const original = structuredClone(event);
    expect(summarizeQuestionEvent(event)).toEqual({
      routedTo: 'Lead DB_PASSWORD=<redacted>',
      questions: [
        { prompt: 'Where?', header: 'Region', multiSelect: true, allowFreeText: false,
          options: [{ label: 'East', description: 'Nearby' }, { label: 'West' }] },
        { prompt: 'TOKEN=<redacted>', multiSelect: false, allowFreeText: true },
      ],
    });
    expect(event).toEqual(original);
  });

  it('keeps original parent questions while scrubbing transcript fields and rendering selection rules', () => {
    const free = { id: 'free', prompt: 'password=hidden', allowFreeText: true };
    expect(formatQuestionLines([free])).toEqual(['1. password=hidden']);
    expect(formatQuestionLines([choice, free, {
      ...free, prompt: 'Pick', options: [{ id: '1', label: '"one"', description: 'secret=x' }],
    }], true)).toEqual([
      '1. Region. Where?', '   Options: "East" (Nearby); "West"', '   Pick one or more.',
      '2. password=<redacted>', '   Free-text answer allowed.',
      '3. Pick', '   Options: "\\"one\\"" (secret=<redacted>)', '   Pick one. Your own text is fine too.',
    ]);
  });

  it('uses display labels for resolved choices, scrubs free answers and withholds cancelled answers', () => {
    const data = { requestId: 'ask', answers: { q: ['opaque', 'West', 'TOKEN=x'] } };
    expect(formatQuestionResolvedLines(data, [choice])).toEqual(['[question resolved] Region: "East", "West", "TOKEN=<redacted>"']);
    expect(formatQuestionResolvedLines({ ...data, cancelled: true }, [choice])).toEqual(['[question resolved] cancelled']);
    expect(formatQuestionResolvedLines({ ...data, answers: {} })).toEqual(['[question resolved] answered']);
  });

  it('counts every omitted question and option and renders transcript overflow only for transcripts', () => {
    const options = Array.from({ length: 22 }, (_, i) => ({ id: String(i), label: 'Item ' + i }));
    const questions = Array.from({ length: 11 }, (_, i) => ({ ...choice, id: String(i), options }));
    const summary = summarizeQuestionEvent(question(questions))!;
    expect(summary).toMatchObject({ questionsTruncated: 1, truncated: true });
    expect(summary.questions).toHaveLength(10);
    expect(summary.questions[0].options).toHaveLength(20);
    expect(summary.questions[0].optionsTruncated).toBe(2);
    const lines = formatQuestionLines(questions, true);
    expect(lines[1]).toMatch(/"Item 19"; \(\+2 more\)$/);
    expect(lines.at(-1)).toBe('... (+1 more question)');
    expect(formatQuestionLines(questions)).toHaveLength(33);
    expect(formatQuestionLines(questions)[1]).toContain('"Item 21"');
  });

  it('shortens a large first prompt by JSON bytes without splitting emoji, reserving both omission counts', () => {
    const event = question([{ ...choice, prompt: '😀'.repeat(200) }, choice]);
    const expected = {
      questions: [{ prompt: '😀'.repeat(15) + suffix, multiSelect: true, allowFreeText: false, optionsTruncated: 2 }],
      questionsTruncated: 1, truncated: true,
    };
    expect(summarizeQuestionEvent(event, bytes(expected) + 2)).toEqual(expected);
  });
});

describe('permission previews', () => {
  it('prefers the first four content blocks, hides controls, and uses reason detail only in the transcript', () => {
    const event = permission({
      toolName: 'Shell', description: 'Deploy', rawInput: 'unused',
      reason: { summary: 'External access', detail: 'password: abc', code: 'private-code' },
      content: [
        { type: 'text', text: '  Preview' }, { type: 'terminal', command: 'run --token hidden', output: 'ok' },
        { type: 'diff', path: 'a', unifiedDiff: '+patch', oldText: 'old', newText: 'new' },
        { type: 'diff', path: 'b', oldText: 'gone' }, { type: 'text', text: 'fifth' },
      ],
    });
    const detail = 'Preview\nrun --token <redacted>\nok\na\n+patch\nb\ngone';
    expect(summarizePermissionRequest(event)).toEqual({
      title: 'Run command', toolName: 'Shell', description: 'Deploy', reason: 'External access', detail,
    });
    expect(formatPermissionRequestLines(event.data)).toEqual([
      '[needs permission] Run command', '  Deploy', '  Reason: External access (password: <redacted>)', '  Details: ' + detail,
    ]);
  });

  it('falls back to bounded, recursively scrubbed raw input for blank content', () => {
    const rawInput: Record<string, unknown> = {
      privateKey: { value: 'hidden' }, maxTokens: 99, hasTokens: false, empty: null,
      nested: { text: 'password: abc', deeper: { data: 'hidden' } },
      args: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    };
    const result = summarizePermissionRequest(permission({ content: [{ type: 'text', text: '  ' }], rawInput }))!;
    expect(result.detail).toBe(JSON.stringify({
      privateKey: '<redacted>', maxTokens: 99, hasTokens: false, nested: { text: 'password: <redacted>', deeper: '[…]' },
      args: [0, 1, 2, 3, 4, 5, 6, 7],
    }));
  });

  it('deduplicates scrubbed descriptions and repeated reasons, omitting empty raw objects', () => {
    const event = permission({ title: 'password: x', description: 'password: y', reason: { summary: 'Why', detail: 'Why' }, rawInput: {} });
    expect(summarizePermissionRequest(event)).toEqual({ title: 'password: <redacted>', reason: 'Why' });
    expect(formatPermissionRequestLines(event.data)).toEqual(['[needs permission] password: <redacted>', '  Reason: Why']);
  });

  it('fits escaped details before sacrificing higher-priority fields', () => {
    const fields = { title: 'Allow?', description: 'Write', reason: 'Outside workspace' };
    const event = permission({ ...fields, reason: { summary: fields.reason }, rawInput: '"\n'.repeat(80) });
    const expected = { ...fields, detail: '"\n'.repeat(10) + suffix, truncated: true };
    expect(summarizePermissionRequest(event, bytes(expected))).toEqual(expected);
  });
});

describe('pending lists', () => {
  it('renders only live requests from the same fold as the runtime, including replacements', () => {
    const fold = pendingFold();
    const summaries = () => {
      const pending = pendingOf(fold);
      return [summarizePendingQuestions(pending.pendingQuestions), summarizePendingPermissions(pending.pendingPermissions)];
    };
    foldPending(fold, question());
    foldPending(fold, permission());
    foldPending(fold, permission({ title: 'Retry' }));
    foldPending(fold, { ...envelope, type: 'question_resolved', data: { requestId: 'ask', answers: { q: 'opaque' } } });
    expect(summaries()).toEqual([[], [{ title: 'Retry' }]]);
    foldPending(fold, { ...envelope, type: 'permission_resolved', data: { requestId: 'grant', decision: 'deny', by: 'user' } });
    expect(summaries()).toEqual([[], []]);
    foldPending(fold, question());
    foldPending(fold, permission());
    foldPending(fold, { ...envelope, type: 'session_ended', data: { reason: 'stopped' } });
    expect(summaries()).toEqual([[], []]);
  });

  it('ignores malformed envelopes and empty requests without suppressing later valid entries', () => {
    const questions = [undefined, { questions: {} }, { questions: [] }].map(data => ({ ...question(), data }) as Question);
    const permissions = [null, { title: 123 }, { title: '' }].map(data => ({ ...permission(), data }) as Permission);
    const valid = question([{ id: 'free', prompt: 'Any notes?', allowFreeText: true }]);
    expect(summarizePendingQuestions([...questions, valid])).toEqual([
      { questions: [{ prompt: 'Any notes?', allowFreeText: true, multiSelect: false }] },
    ]);
    expect(summarizePendingPermissions([...permissions, permission()])).toEqual([{ title: 'Run command' }]);
  });

  it('keeps the first eight requests in order', () => {
    const events = Array.from({ length: 10 }, (_, i) => permission({ title: String(i) }));
    expect(summarizePendingPermissions(events).map(p => p.title)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
  });
});

describe('redaction and display boundaries', () => {
  it('recognizes standalone credentials even without a key or flag', () => {
    const tokens = [
      'sk-proj-' + 'a'.repeat(16), 'rk_live_' + 'a'.repeat(16), 'github_pat_' + 'a'.repeat(20),
      'glpat-' + 'a'.repeat(20), 'npm_' + 'a'.repeat(36), 'pypi-' + 'a'.repeat(40),
      'xoxb-' + 'a'.repeat(10), 'AKIA' + 'A'.repeat(16), 'AIza' + 'a'.repeat(35),
      'eyJabcdefgh.abcdefgh.abcdefgh',
    ];
    expect(scrubInteractionText(tokens.join(' '))).toBe(tokens.map(() => '<redacted>').join(' '));
    const key = 'PREFIX_'.repeat(15) + 'PASSWORD';
    expect(scrubInteractionText(key + '=value')).toBe(key + '=<redacted>');
  });

  it('allows exact question field limits, and marks every cut one character beyond', () => {
    const header = 'h'.repeat(200), prompt = 'p'.repeat(1000), label = 'l'.repeat(200), description = 'd'.repeat(400);
    const event = (extra: string) => question([{
      ...choice, header: header + extra, prompt: prompt + extra,
      options: [{ id: 'id', label: label + extra, description: description + extra }],
    }]);
    expect(summarizeQuestionEvent(event(''))).toEqual({
      questions: [{ header, prompt, multiSelect: true, allowFreeText: false, options: [{ label, description }] }],
    });
    expect(summarizeQuestionEvent(event('!'))).toMatchObject({
      truncated: true, questions: [{ header: header + suffix, prompt: prompt + suffix,
        options: [{ label: label + suffix, description: description + suffix }] }],
    });
  });

  it('bounds permission text independently, without making a shortened tool name a truncation signal', () => {
    const title = 't'.repeat(300), description = 'd'.repeat(500), reason = 'r'.repeat(300), detail = 'x'.repeat(600);
    const toolName = 'w'.repeat(200);
    const event = (extra: string) => permission({
      title: title + extra, description: description + extra, reason: { summary: reason + extra },
      toolName: toolName + '!', content: [{ type: 'text', text: detail + extra }],
    });
    expect(summarizePermissionRequest(event(''))).toEqual({ title, description, reason, detail, toolName: toolName + suffix });
    expect(summarizePermissionRequest(event('!'))).toEqual({
      title: title + suffix, description: description + suffix, reason: reason + suffix, detail: detail + suffix,
      toolName: toolName + suffix, truncated: true,
    });
  });

  it('retains only the first twelve raw input fields', () => {
    const entries = Array.from({ length: 13 }, (_, i) => ['field' + i, i]);
    expect(summarizePermissionRequest(permission({ rawInput: Object.fromEntries(entries) }))?.detail)
      .toBe(JSON.stringify(Object.fromEntries(entries.slice(0, 12))));
  });

  it('limits resolved answers, choices per answer and each displayed value', () => {
    const values = Array.from({ length: 22 }, (_, i) => String(i));
    const answers = Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['q' + i, i ? 'x'.repeat(501) : values]));
    const lines = formatQuestionResolvedLines({ requestId: 'ask', answers });
    expect(lines).toHaveLength(12);
    expect(lines[1]).toBe('  1. q0: ' + values.slice(0, 20).map(v => JSON.stringify(v)).join(', ') + ', (+2 more)');
    expect(lines[10]).toBe('  10. q9: "' + 'x'.repeat(500) + suffix + '"');
    expect(lines[11]).toBe('  ... (+1 more)');
  });

  it('uses the first matching choice when a display label is also a later option id', () => {
    const options = [{ id: '1', label: 'A' }, { id: 'A', label: 'B' }];
    expect(formatQuestionResolvedLines({ requestId: 'ask', answers: { q: 'A' } }, [{ ...choice, options }]))
      .toEqual(['[question resolved] Region: "A"']);
  });

  it('ignores malformed optional fields and uses safe defaults for missing or non-boolean flags', () => {
    const malformed = { prompt: null, header: 42, options: {}, multiSelect: 'true' } as unknown as ChatQuestion;
    expect(summarizeQuestionEvent(question([malformed]))).toEqual({
      questions: [{ prompt: '', multiSelect: false, allowFreeText: true }],
    });
  });
});

describe('serialized UTF-8 budgets', () => {
  it('counts the routed name in bytes and signals truncation even when all questions fit', () => {
    const result = summarizeQuestionEvent(question([choice], { routedTo: { name: '界'.repeat(200), agentId: 'id' } }))!;
    expect(result.truncated).toBe(true);
    expect(result.routedTo).toBe('界'.repeat(Math.floor((512 - bytes(suffix)) / 3)) + suffix);
  });

  it('keeps a question or option that exactly fits and accounts for omitted options', () => {
    const item = { prompt: 'Where?', header: 'Region', multiSelect: true, allowFreeText: false };
    const plain = { questions: [item] };
    expect(summarizeQuestionEvent(question([{ ...choice, options: [] }]), bytes(plain))).toEqual(plain);
    const event = question([{ ...choice, options: [choice.options![0], { id: '2', label: 'w'.repeat(100) }] }]);
    const one = { questions: [{ ...item, options: [{ label: 'East', description: 'Nearby' }], optionsTruncated: 1 }], truncated: true };
    expect(summarizeQuestionEvent(event, bytes(one))).toEqual(one);
    expect(summarizeQuestionEvent(event, bytes(one) - 1)).toEqual({
      questions: [{ ...item, optionsTruncated: 2 }], truncated: true,
    });
  });

  it('keeps exact-fit titles and drops details with too little space for a useful preview', () => {
    const title = '界'.repeat(80);
    expect(summarizePermissionRequest(permission({ title }), bytes({ title }))).toEqual({ title });
    const expected = { title: '界'.repeat(32) + suffix, truncated: true };
    expect(summarizePermissionRequest(permission({ title }), bytes(expected))).toEqual(expected);
    const base = { title, truncated: true };
    const room = bytes({ ...base, detail: '' }) - bytes('') + 32;
    expect(summarizePermissionRequest(permission({ title, rawInput: 'x'.repeat(100) }), room)).toEqual(base);
  });

  it('reserves array punctuation and stops when the next preview has less than 128 bytes', () => {
    const large = {
      title: '界'.repeat(300), description: '界'.repeat(500), reason: '界'.repeat(300), detail: '界'.repeat(600),
    };
    const first = Array.from({ length: 3 }, () => permission({ ...large, reason: { summary: large.reason }, rawInput: large.detail }));
    const prefix = [large, large, large];
    const remaining = 16 * 1024 - bytes(prefix) - 1;
    const tail = permission({ title: 'a'.repeat(300), rawInput: 'b'.repeat(600) });
    const last = summarizePendingPermissions([...first, tail]);
    const tailBase = { title: tail.data.title, detail: suffix, truncated: true };
    const kept = remaining - bytes(tailBase);
    expect(last).toEqual([...prefix, { ...tailBase, detail: 'b'.repeat(kept) + suffix }]);
    expect(bytes(last)).toBe(16 * 1024);

    const title = 'x'.repeat(300);
    const filler = { title, description: 'y'.repeat(remaining - bytes({ title, description: '' }) - 100) };
    const full = summarizePendingPermissions([...first, permission(filler), permission()]);
    expect(full).toEqual([...prefix, filler]);
    expect(bytes(full)).toBe(16 * 1024 - 100);
  });
});
