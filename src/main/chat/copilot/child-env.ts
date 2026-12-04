import { cleanInheritedEnv, cleanSpawnEnv } from '../../util/shell';

/**
 * The env of a launched `copilot`, before its connection token: the caller's
 * launch env, or Clubhouse's own without host-session and inherited agent
 * variables when none is given. Anything read on the CLI's behalf (provider
 * settings, forwarded MCP values) reads this too, so both see the same thing.
 */
export function copilotChildEnv(env?: Record<string, string>): NodeJS.ProcessEnv {
  return cleanSpawnEnv<NodeJS.ProcessEnv>({ ...(env ?? cleanInheritedEnv({ ...process.env })) });
}
