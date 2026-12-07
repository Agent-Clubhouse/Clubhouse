import { useEffect, useState } from 'react';
import type { DurableConfigUpdates, McpCatalogEntry } from '../../../../shared/types';
import { sameSaved } from './sameSaved';
import type { useAgentConfigRead } from './useAgentConfigRead';
import type { useConfirmedSave } from './useConfirmedSave';

type McpConfigs = Record<string, Record<string, string>>;

/** The servers the launch wrapper adds for one agent. Each choice saves on its own (#4352). */
export function useLaunchWrapper({ projectPath, agentId, refreshKey, readConfig, writeConfig, saves }: {
  projectPath: string | undefined;
  agentId: string;
  refreshKey: number;
  readConfig: ReturnType<typeof useAgentConfigRead>;
  writeConfig: (updates: DurableConfigUpdates) => Promise<unknown>;
  saves: ReturnType<typeof useConfirmedSave>;
}) {
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [configs, setConfigs] = useState<McpConfigs>({});
  const [loaded, setLoaded] = useState(false);
  // A choice saves the whole list, so it's editable only while the latest read of this agent worked (#5085).
  const target = JSON.stringify([projectPath, agentId]);
  const [loadedTarget, setLoadedTarget] = useState('');
  const [failedTarget, setFailedTarget] = useState('');
  const [attempt, setAttempt] = useState(0);
  const held = loadedTarget === target;
  const readError = failedTarget === target;
  const writable = held && !readError;

  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    (async () => {
      try {
        const [read, config] = await Promise.all([
          window.clubhouse.project.readMcpCatalog(projectPath),
          readConfig(projectPath, agentId).catch((): null => {
            // telemetry-exempt: handled like a missing record below, which says it couldn't read and blocks writes.
            return null;
          }),
        ]);
        if (!alive) return;
        setCatalog(read || []);
        setLoaded(true);
        if (!config) {
          // With no servers there is nothing to edit, so the section stays hidden.
          setFailedTarget(read?.length ? target : '');
          return;
        }
        if (fresh('mcpIds')) setIds(config.mcpIds || []);
        if (fresh('mcpConfigs')) setConfigs(config.mcpConfigs || {});
        setLoadedTarget(target);
        setFailedTarget('');
      } catch {
        // telemetry-exempt: the section says it couldn't read and blocks writes until a read succeeds.
        if (!alive) return;
        setLoaded(true);
        setFailedTarget(target);
      }
    })();
    return () => { alive = false; };
  }, [projectPath, agentId, refreshKey, attempt]);

  const toggle = (id: string) => {
    if (!writable) return;
    const next = ids.includes(id) ? ids.filter((m) => m !== id) : [...ids, id];
    saves.save<string[]>('mcpIds', {
      value: next,
      previous: ids,
      queue: true,
      show: () => setIds(next),
      write: (value) => writeConfig({ mcpIds: value.length > 0 ? value : null }),
      isSaved: (config, value) => sameSaved(config.mcpIds ?? [], value),
      settle: (value, { current }) => { if (current) setIds(value); },
    });
  };

  const setParameter = (mcpId: string, flag: string, value: string) => {
    if (!writable) return;
    const entry = { ...configs[mcpId] };
    if (value) {
      entry[flag] = value;
    } else {
      delete entry[flag];
    }
    const next = { ...configs };
    if (Object.keys(entry).length > 0) {
      next[mcpId] = entry;
    } else {
      delete next[mcpId];
    }
    saves.save<McpConfigs>('mcpConfigs', {
      value: next,
      previous: configs,
      queue: true,
      show: () => setConfigs(next),
      write: (written) => writeConfig({ mcpConfigs: Object.keys(written).length > 0 ? written : null }),
      isSaved: (config, written) => sameSaved(config.mcpConfigs ?? {}, written),
      settle: (written, { current }) => { if (current) setConfigs(written); },
    });
  };

  return {
    loaded,
    catalog,
    ids: held ? ids : [],
    configs: held ? configs : {},
    readError,
    writable,
    reload: () => setAttempt((n) => n + 1),
    toggle,
    setParameter,
    idsStatus: saves.status('mcpIds'),
    configsStatus: saves.status('mcpConfigs'),
  };
}

export type LaunchWrapperSettings = ReturnType<typeof useLaunchWrapper>;
