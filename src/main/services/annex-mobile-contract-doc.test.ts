import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MOBILE_COMMAND_TYPES } from '../../shared/mobile-control';

const DOC_PATH = path.resolve(__dirname, '../../../docs/mobile-control-v1.md');
const COMMANDS_START = '<!-- mobile-commands:start -->';
const COMMANDS_END = '<!-- mobile-commands:end -->';

function normalizeLineEndings(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n');
}

function parseCapabilitiesCommands(markdown: string): string[] {
  const normalized = normalizeLineEndings(markdown);
  const heading = '\n## Capability negotiation\n';
  const start = normalized.indexOf(heading);
  if (start === -1) throw new Error('## Capability negotiation section not found in docs/mobile-control-v1.md');
  const nextHeading = normalized.indexOf('\n## ', start + heading.length);
  const section = nextHeading === -1 ? normalized.slice(start + heading.length) : normalized.slice(start + heading.length, nextHeading);
  const block = section.match(/```json\n([\s\S]*?)\n```/);
  if (!block) throw new Error('Capabilities JSON code block not found in ## Capability negotiation');
  const parsed = JSON.parse(block[1]) as { commands?: unknown };
  if (!Array.isArray(parsed.commands) || !parsed.commands.every((item): item is string => typeof item === 'string')) {
    throw new Error('Capabilities JSON example does not contain a string[] commands field');
  }
  return parsed.commands;
}

function parseDocumentedCommandList(markdown: string): string[] {
  const normalized = normalizeLineEndings(markdown);
  const start = normalized.indexOf(COMMANDS_START);
  const end = normalized.indexOf(COMMANDS_END);
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Command list markers (${COMMANDS_START} ... ${COMMANDS_END}) not found in docs/mobile-control-v1.md`);
  }
  const block = normalized.slice(start + COMMANDS_START.length, end);
  const commands: string[] = [];
  for (const line of block.split('\n')) {
    const match = line.match(/^- `([^`]+)`: /);
    if (match) commands.push(match[1]);
  }
  return commands;
}

function assertMatchesCodeCommands(documented: readonly string[], label: string): void {
  const codeSet = new Set<string>(MOBILE_COMMAND_TYPES);
  const docSet = new Set<string>(documented);

  expect(docSet.size, `${label} contains duplicate command entries`).toBe(documented.length);

  const missingFromDoc = [...codeSet].filter((command) => !docSet.has(command)).sort();
  const extraInDoc = [...docSet].filter((command) => !codeSet.has(command)).sort();

  expect(missingFromDoc, `${label} is missing commands accepted by code`).toEqual([]);
  expect(extraInDoc, `${label} lists commands not accepted by code`).toEqual([]);
  expect([...docSet].sort()).toEqual([...codeSet].sort());
}

describe('docs/mobile-control-v1.md command contract drift', () => {
  const doc = readFileSync(DOC_PATH, 'utf-8');

  it('capabilities example commands match MOBILE_COMMAND_TYPES in both directions', () => {
    const commands = parseCapabilitiesCommands(doc);
    assertMatchesCodeCommands(commands, 'Capabilities example');
  });

  it('Commands list matches MOBILE_COMMAND_TYPES in both directions', () => {
    const commands = parseDocumentedCommandList(doc);
    assertMatchesCodeCommands(commands, 'Commands list');
  });

  it('parses identically with CRLF line endings', () => {
    const crlfDoc = normalizeLineEndings(doc).replace(/\n/g, '\r\n');
    assertMatchesCodeCommands(parseCapabilitiesCommands(crlfDoc), 'Capabilities example (CRLF)');
    assertMatchesCodeCommands(parseDocumentedCommandList(crlfDoc), 'Commands list (CRLF)');
  });
});
