/** Launch arguments and prompts several CLIs build the same way. */
import type { SpawnOpts } from './types';
import { getShellEnvironment } from '../util/shell';

/** `--resume <id>` for a named session, `--continue` for the most recent one. */
export function resumeArgs(opts: Pick<SpawnOpts, 'resume' | 'sessionId'>, sessionFlag = '--resume'): string[] {
  if (!opts.resume) return [];
  return opts.sessionId ? [sessionFlag, opts.sessionId] : ['--continue'];
}

/** `--model <id>`, unless the CLI's own default is wanted. */
export function modelArgs(model: string | undefined): string[] {
  return model && model !== 'default' ? ['--model', model] : [];
}

/** `flag` once for each tool. */
export function toolArgs(flag: string, tools: readonly string[] | undefined): string[] {
  return (tools ?? []).flatMap((tool) => [flag, tool]);
}

/** The system prompt and the mission as one prompt, for a CLI with no system prompt flag. */
export function joinedPrompt(opts: Pick<SpawnOpts, 'systemPrompt' | 'mission'>): string {
  return [opts.systemPrompt, opts.mission].filter(Boolean).join('\n\n');
}

/**
 * The OpenAI key and URL, passed on explicitly so they reach the CLI even
 * when Electron's own process.env doesn't have them (Dock launch, stale cache).
 */
export function openAiEnv(): Record<string, string> {
  const shellEnv = getShellEnvironment();
  const env: Record<string, string> = {};
  if (shellEnv.OPENAI_API_KEY) env.OPENAI_API_KEY = shellEnv.OPENAI_API_KEY;
  if (shellEnv.OPENAI_BASE_URL) env.OPENAI_BASE_URL = shellEnv.OPENAI_BASE_URL;
  return env;
}
