/**
 * Structural guard for #3664: a write is a person's only at a real person
 * entry point. The MCP AST guard (clubhouse-mcp/tools/group-project-author-boundary.test.ts)
 * covers agent tools; this one covers everything else in main.
 *
 * - `label: 'user'` (a person author) appears only in the renderer IPC handlers
 *   and the paired-person Annex routes, never in services agents, Actions or
 *   agent-calls reach.
 * - Those Annex routes require mTLS, and the client helpers that call them are
 *   used only by the renderer's annex-client IPC handlers, not by agent paths.
 * - The host's replica forwards carry no implicit person default.
 */
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { boardCalls } from './annex-board-client';
import { reviewedCalls } from './annex-reviewed-client';

const MAIN = path.join(__dirname, '..');
// Normalize line endings: Windows checkouts use CRLF.
const text = (file: string) => normalize(fs.readFileSync(file, 'utf8'));
const read = (rel: string) => text(path.join(MAIN, rel));

function productionFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

const PERSON_AUTHOR = /label:\s*'user'/;
const normalize = (source: string) => source.replace(/\r\n/g, '\n');

/**
 * Annex group-project route handlers that name a person author, and whether each requires mTLS: in its own body, or
 * by being built with `groupParityWriteRoute`, whose shared entry point does (annex-parity-routes.test.ts).
 */
function personRoutes(source: string): Array<{ name: string; mtls: boolean }> {
  const written = [...source.matchAll(/async function (handleGroupProject\w+Route)\([^)]*\)[^{]*\{([\s\S]*?)\n\}\n/g)]
    .map(([, name, body]) => ({ name, body, mtls: /ctx\.requireMtls\(\)/.test(body) }));
  const built = [...source.matchAll(/const (handleGroupProject\w+Route) = (\w+)\(([\s\S]*?)\n\);\n/g)]
    .map(([, name, builder, body]) => ({ name, body, mtls: builder === 'groupParityWriteRoute' }));
  return [...written, ...built].filter(({ body }) => PERSON_AUTHOR.test(body)).map(({ name, mtls }) => ({ name, mtls }));
}

describe('person authors only at person entry points (#3664)', () => {
  it('uses a person author only in renderer IPC handlers and paired-person Annex routes', () => {
    const files = productionFiles(MAIN)
      .filter((file) => PERSON_AUTHOR.test(text(file)))
      .map((file) => path.relative(MAIN, file).split(path.sep).join('/'))
      .sort();
    expect(files).toEqual(['ipc/group-project-handlers.ts', 'services/annex-details-routes.ts', 'services/annex-group-project-routes.ts']);
  });

  it('gives every Annex group-project write route that names a person mTLS, the paired-person transport', () => {
    const source = read('services/annex-group-project-routes.ts') + read('services/annex-details-routes.ts');
    const routes = personRoutes(source);
    // Every person author in the file belongs to a route found here, however that route is written.
    expect(routes).toHaveLength(source.match(new RegExp(PERSON_AUTHOR, 'g'))!.length);
    for (const route of routes) expect(route).toEqual({ name: route.name, mtls: true });
  });

  it('finds the same person routes whatever the line endings (Windows checkouts are CRLF)', () => {
    const lf = fs.readFileSync(path.join(MAIN, 'services/annex-group-project-routes.ts'), 'utf8').replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    const fromLf = personRoutes(normalize(lf));
    expect(fromLf.length).toBeGreaterThanOrEqual(5);
    expect(personRoutes(normalize(crlf))).toEqual(fromLf);
    // The original Windows failure: unnormalized CRLF finds no routes at all.
    expect(personRoutes(crlf)).toEqual([]);
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('reports a person route without mTLS (%s fixture)', (_label, eol) => {
    const fixture = [
      'async function handleGroupProjectGuardedRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {',
      '  if (ctx.requireMtls()) return;',
      "  await setProjectPolling(id, true, { author: { label: 'user' } });",
      '}',
      'async function handleGroupProjectOpenRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {',
      "  await setProjectPolling(id, true, { author: { label: 'user' } });",
      '}',
      'const handleGroupProjectBuiltRoute = groupParityWriteRoute(',
      "  async (_ctx, match, body) => setOwnGrant(match[1], body, { label: 'user' }),",
      "  'failed',",
      ');',
      'const handleGroupProjectOtherRoute = someOtherRoute(',
      "  async (_ctx, match, body) => setOwnGrant(match[1], body, { label: 'user' }),",
      ');',
      '',
    ].join(eol);
    expect(personRoutes(normalize(fixture))).toEqual([
      { name: 'handleGroupProjectGuardedRoute', mtls: true },
      { name: 'handleGroupProjectOpenRoute', mtls: false },
      { name: 'handleGroupProjectBuiltRoute', mtls: true },
      { name: 'handleGroupProjectOtherRoute', mtls: false },
    ]);
  });

  it('calls those routes only from the renderer annex-client IPC handlers, never from agent paths', () => {
    const clientFiles = productionFiles(path.join(MAIN, 'services')).filter((file) => /^annex-client(-[a-z-]+)?\.ts$/.test(path.basename(file)));
    const writers = [
      ...Object.keys(boardCalls(vi.fn(), vi.fn())),
      ...Object.keys(reviewedCalls({ capture: vi.fn(), send: vi.fn() })).filter((name) => /^request(?:GroupProject|Bulletin)/.test(name)),
      ...[...clientFiles.map(text).join('\n').matchAll(/export (?:async )?function (request(?:GroupProject|Bulletin)\w+)\(/g)].map((m) => m[1]),
    ].filter((name) => !/Get$|Digest$|TopicMessages$|AllMessages$|Roles$/.test(name));
    expect(writers.sort()).toEqual([
      'requestBulletinPostMessage', 'requestDeleteMessage', 'requestDeleteTopic', 'requestGroupProjectSetPolling', 'requestGroupProjectSetRole',
      'requestGroupProjectUpdate', 'requestInjectMessage', 'requestSetTopicProtection', 'requestShoulderTap',
    ]);
    const users = productionFiles(MAIN)
      .filter((file) => !['annex-client-calls.ts', 'annex-board-client.ts', 'annex-reviewed-client.ts'].includes(path.basename(file)))
      .filter((file) => {
        const source = text(file);
        return writers.some((name) => new RegExp(`\\b${name}\\b`).test(source));
      })
      .map((file) => path.relative(MAIN, file).split(path.sep).join('/'));
    expect(users).toEqual(['ipc/annex-client-handlers.ts']);
  });

  it('has no implicit person default on any host replica forward', () => {
    const host = read('services/group-project-host.ts');
    expect(host).not.toMatch(/options\.author\s*\?\?\s*\{\s*label:\s*'user'\s*\}/);
  });
});
