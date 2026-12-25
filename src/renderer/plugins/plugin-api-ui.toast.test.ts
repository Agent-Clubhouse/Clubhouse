import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createUIAPI } from './plugin-api-ui';
import { endContext } from './plugin-api-shared';
import { useToastStore } from '../stores/toastStore';
import type { PluginContext, PluginManifest } from '../../shared/plugin-types';

const isWellFormed = (value: string): boolean => !/\p{Cs}/u.test(value);

const makeCtx = (overrides?: Partial<PluginContext>): PluginContext => ({
  pluginId: 'my-plugin',
  pluginPath: '',
  scope: 'project',
  subscriptions: [],
  settings: {},
  ...overrides,
});

const makeManifest = (overrides?: Partial<PluginManifest>): PluginManifest => ({
  id: 'my-plugin',
  name: 'My Plugin',
  version: '1.0.0',
  engine: { api: 0.9 },
  scope: 'project',
  permissions: ['notifications'],
  contributes: { help: {} },
  ...overrides,
});

describe('api.ui toast notifications (#6413)', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  it('logs and adds an info toast with manifest name on showNotice', () => {
    createUIAPI(makeCtx(), makeManifest({ name: 'Files' })).showNotice('Saved');
    expect(console.log).toHaveBeenCalledWith('[Plugin Notice] Saved');
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'info', message: 'Files: Saved' }),
    ]);
  });

  it('logs and adds an error toast with manifest name on showError', () => {
    createUIAPI(makeCtx(), makeManifest({ name: 'Files' })).showError('Failed to save: Error: EACCES');
    expect(console.error).toHaveBeenCalledWith('[Plugin Error] Failed to save: Error: EACCES');
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'Files: Failed to save: Error: EACCES' }),
    ]);
  });

  it('falls back to ctx.pluginId when manifest is omitted or its name is blank', () => {
    createUIAPI(makeCtx({ pluginId: 'direct-plugin' })).showNotice('Hello');
    createUIAPI(makeCtx({ pluginId: 'blank-name-plugin' }), makeManifest({ name: '   ' })).showError('Boom');
    expect(useToastStore.getState().toasts.map((t) => ({ type: t.type, message: t.message }))).toEqual([
      { type: 'info', message: 'direct-plugin: Hello' },
      { type: 'error', message: 'blank-name-plugin: Boom' },
    ]);
  });

  it('sanitizes control characters and whitespace and bounds long messages', () => {
    const dirty = `  line1\u0000\u0007\n\tline2\u001b[31m\u007fend  `;
    createUIAPI(makeCtx(), makeManifest({ name: 'Bad\n\u0000Name' })).showError(dirty);
    const first = useToastStore.getState().toasts[0];
    expect(first.message).toBe('Bad Name: line1 line2 [31m end');

    useToastStore.setState({ toasts: [] });
    const exact = 'a'.repeat(500);
    createUIAPI(makeCtx(), makeManifest({ name: 'P' })).showNotice(`${exact}   \n`);
    expect(useToastStore.getState().toasts[0].message).toBe(`P: ${exact}`);

    useToastStore.setState({ toasts: [] });
    createUIAPI(makeCtx(), makeManifest({ name: 'N'.repeat(80) })).showError('x'.repeat(600));
    const longToast = useToastStore.getState().toasts[0];
    const [label, body] = longToast.message.split(': ');
    expect(label).toHaveLength(60);
    expect(label.endsWith('…')).toBe(true);
    expect(body).toHaveLength(500);
    expect(body.endsWith('…')).toBe(true);
  });

  it('ignores blank, whitespace-only, and non-string inputs without throwing or showing blank toasts', () => {
    const ui = createUIAPI(makeCtx(), makeManifest());
    const badInputs: unknown[] = ['', '   \n\t\u0000  ', null, undefined, 42, {}, Symbol('s'), Object.create(null)];
    for (const bad of badInputs) {
      expect(() => ui.showNotice(bad as string)).not.toThrow();
      expect(() => ui.showError(bad as string)).not.toThrow();
    }
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('suppresses toasts once the plugin context has ended while still logging', () => {
    const ctx = makeCtx();
    const ui = createUIAPI(ctx, makeManifest({ name: 'Stopped' }));
    endContext(ctx);
    ui.showNotice('late notice');
    ui.showError('late error');
    expect(console.log).toHaveBeenCalledWith('[Plugin Notice] late notice');
    expect(console.error).toHaveBeenCalledWith('[Plugin Error] late error');
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('never splits UTF-16 surrogate pairs at the label or message truncation boundary', () => {
    createUIAPI(makeCtx(), makeManifest({ name: `${'a'.repeat(58)}😀x` })).showError(`${'a'.repeat(498)}😀x`);
    const toast = useToastStore.getState().toasts[0];
    const [label, body] = toast.message.split(': ');
    expect(label).toBe(`${'a'.repeat(58)}…`);
    expect(isWellFormed(label)).toBe(true);
    expect(label.length).toBeLessThanOrEqual(60);
    expect(body).toBe(`${'a'.repeat(498)}…`);
    expect(isWellFormed(body)).toBe(true);
    expect(body.length).toBeLessThanOrEqual(500);
  });

  it('strips lone surrogates, BiDi controls, and invisible format characters cleanly', () => {
    createUIAPI(
      makeCtx(),
      makeManifest({ name: 'Plu\u202E\uFEFFgin\uD800' }),
    ).showError('a\uD800b\uDC00c \u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069ok wo\uFEFFrd');
    const toast = useToastStore.getState().toasts[0];
    expect(toast.message).toBe('Plugin: abc ok word');
    expect(isWellFormed(toast.message)).toBe(true);
  });

  it('skips invisible-only messages and falls back to ctx.pluginId for invisible-only manifest names', () => {
    const invisibleOnly = '\u200B\u200C\u200D\u2060\u180E\uFEFF\u202E';
    const ui = createUIAPI(makeCtx({ pluginId: 'fallback-id' }), makeManifest({ name: invisibleOnly }));
    ui.showNotice(invisibleOnly);
    ui.showError(invisibleOnly);
    expect(useToastStore.getState().toasts).toEqual([]);

    ui.showError('real error');
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'fallback-id: real error' }),
    ]);
  });
});
