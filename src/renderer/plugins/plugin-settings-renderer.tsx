import React from 'react';
import { usePluginStore } from './plugin-store';
import type { PluginSettingDeclaration } from '../../shared/plugin-types';
import { Toggle } from '../components/Toggle';

interface Props {
  pluginId: string;
  settings: PluginSettingDeclaration[];
  scope: string; // 'app' or projectId
}

export function PluginSettingsRenderer({ pluginId, settings, scope }: Props) {
  const pluginSettings = usePluginStore((s) => s.pluginSettings);
  const setPluginSetting = usePluginStore((s) => s.setPluginSetting);

  const settingsKey = `${scope}:${pluginId}`;
  const currentValues = pluginSettings[settingsKey] || {};

  const getValue = (setting: PluginSettingDeclaration): unknown => {
    return currentValues[setting.key] ?? setting.default;
  };

  const handleChange = async (key: string, value: unknown) => {
    setPluginSetting(scope, pluginId, key, value);
    // Persist
    try {
      const updatedValues = { ...currentValues, [key]: value };
      await window.clubhouse.plugin.storageWrite({
        pluginId: '_system',
        scope: 'global',
        key: `settings-${scope}-${pluginId}`,
        value: updatedValues,
      });
    } catch {
      // Storage write failed
    }
  };

  return (
    <div className="space-y-4">
      {settings.map((setting) => {
        const value = getValue(setting);

        if (setting.type === 'boolean') {
          return (
            <div key={setting.key} className="flex items-center justify-between py-2 px-3 rounded-lg bg-ctp-mantle border border-surface-0">
              <div>
                <div className="text-sm text-ctp-text">{setting.label}</div>
                {setting.description && (
                  <div className="text-xs text-ctp-subtext0 mt-0.5">{setting.description}</div>
                )}
              </div>
              <Toggle checked={!!value} onChange={(v) => handleChange(setting.key, v)} aria-label={setting.label} />
            </div>
          );
        }

        return (
          <div key={setting.key} className="py-2 px-3 rounded-lg bg-ctp-mantle border border-surface-0">
            <div className="text-sm text-ctp-text mb-1">{setting.label}</div>
            {setting.description && (
              <div className="text-xs text-ctp-subtext0 mb-2">{setting.description}</div>
            )}
            <SettingControl setting={setting} value={String(value ?? '')} onChange={(v) => handleChange(setting.key, v)} />
          </div>
        );
      })}
    </div>
  );
}

const CONTROL_CLASS = 'bg-surface-0 text-ctp-text text-sm px-2 py-1.5 rounded border border-surface-2 focus-ring';

function SettingControl({ setting, value, onChange }: {
  setting: PluginSettingDeclaration;
  value: string;
  onChange: (value: unknown) => void;
}) {
  if (setting.type === 'select' && setting.options) {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={`w-full ${CONTROL_CLASS}`}>
        {setting.options.map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    );
  }

  if (setting.type === 'directory') {
    return (
      <div className="flex gap-2">
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="/path/to/directory"
          className={`flex-1 ${CONTROL_CLASS}`}
        />
        <button
          type="button"
          onClick={async () => {
            const picked = await window.clubhouse.project.pickDirectory();
            if (picked != null) onChange(picked);
          }}
          className="px-3 py-1.5 text-sm bg-surface-0 text-ctp-text rounded border border-surface-2 hover:bg-surface-1 whitespace-nowrap"
        >
          Browse...
        </button>
      </div>
    );
  }

  const isNumber = setting.type === 'number';
  return (
    <input
      type={isNumber ? 'number' : 'text'}
      value={value}
      onChange={(e) => onChange(isNumber ? Number(e.target.value) : e.target.value)}
      className={`w-full ${CONTROL_CLASS}`}
    />
  );
}
