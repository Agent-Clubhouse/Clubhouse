import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { patchShownAgent } from './agentWrites';
import type { useConfirmedSave } from './useConfirmedSave';

/** An agent's name, color and icon. Each choice saves on its own (#4352). */
export function useAgentIdentity({ agent, projectPath, iconPickerPath, saves }: {
  agent: Agent;
  projectPath: string | undefined;
  /** The project an image is picked from. */
  iconPickerPath: string;
  saves: ReturnType<typeof useConfirmedSave>;
}) {
  const updateAgent = useAgentStore((s) => s.updateAgent);
  const pickAgentIcon = useAgentStore((s) => s.pickAgentIcon);
  const saveAgentIcon = useAgentStore((s) => s.saveAgentIcon);
  const removeAgentIcon = useAgentStore((s) => s.removeAgentIcon);
  const iconDataUrl = useAgentStore((s) => s.agentIcons[agent.id]);

  // The name saves on blur or Enter, like the other General settings.
  const [name, setName] = useState(agent.name);
  const [cropImageDataUrl, setCropImageDataUrl] = useState<string | null>(null);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);

  const nameFor = useRef(agent.id);
  useEffect(() => {
    // While its rename saves, the input keeps the latest choice; the save sets it when done.
    if (nameFor.current === agent.id && saves.isSaving('name')) return;
    nameFor.current = agent.id;
    setName(agent.name);
  }, [agent.id, agent.name]);

  const confirmName = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setName(agent.name);
      return;
    }
    if (trimmed === agent.name && !saves.isSaving('name')) return;
    saves.save<string>('name', {
      value: trimmed,
      previous: agent.name,
      queue: true,
      write: (next) => updateAgent(agent.id, { name: next }, projectPath as string),
      isSaved: (config, next) => config.name === next,
      settle: (next, { failed, current }) => {
        if (failed) patchShownAgent(agent.id, { name: next });
        if (current) setName(next);
      },
    });
  };

  const nameKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setName(agent.name);
    }
  };

  const chooseColor = (colorId: string) => {
    if (colorId === agent.color && !saves.isSaving('color')) return;
    saves.save<string>('color', {
      value: colorId,
      previous: agent.color,
      queue: true,
      write: (color) => updateAgent(agent.id, { color }, projectPath as string),
      isSaved: (config, color) => config.color === color,
      settle: (color, { failed }) => { if (failed) patchShownAgent(agent.id, { color }); },
    });
  };

  const pickImage = async () => {
    const dataUrl = await pickAgentIcon(agent.id, iconPickerPath);
    if (dataUrl) {
      setCropImageDataUrl(dataUrl);
    }
  };

  /** The image and the emoji save as one field: choosing an emoji clears the image. */
  const saveIconField = (write: () => Promise<unknown>, isSaved: (config: DurableAgentConfig) => boolean) => {
    const shown = { icon: agent.icon, emoji: agent.emoji, data: iconDataUrl };
    saves.save('icon', {
      value: shown,
      previous: shown,
      write,
      isSaved,
      settle: (previous, { failed }) => {
        if (!failed) return;
        useAgentStore.setState((s) => {
          const existing = s.agents[agent.id];
          if (!existing) return s;
          const { [agent.id]: _, ...otherIcons } = s.agentIcons;
          return {
            agents: { ...s.agents, [agent.id]: { ...existing, icon: previous.icon, emoji: previous.emoji } },
            agentIcons: previous.data ? { ...otherIcons, [agent.id]: previous.data } : otherIcons,
          };
        });
      },
    });
  };

  const confirmCrop = (croppedDataUrl: string) => {
    setCropImageDataUrl(null);
    saveIconField(
      () => saveAgentIcon(agent.id, projectPath as string, croppedDataUrl),
      // Every upload gets a file name of its own.
      (config) => !!config.icon && config.icon !== agent.icon,
    );
  };

  const removeImage = () => {
    saveIconField(() => removeAgentIcon(agent.id, projectPath as string), (config) => !config.icon);
  };

  const chooseEmoji = (emoji: string) => {
    saveIconField(async () => {
      await updateAgent(agent.id, { emoji }, projectPath as string);
      // Clear image icon since emoji takes precedence
      if (agent.icon) {
        await removeAgentIcon(agent.id, projectPath as string).catch(() => {
          // telemetry-exempt: main cleared the image with the emoji, and the read-back checks both.
        });
      }
    }, (config) => config.emoji === emoji && !config.icon);
  };

  const removeEmoji = () => {
    saveIconField(() => updateAgent(agent.id, { emoji: null }, projectPath as string), (config) => !config.emoji);
  };

  return {
    name,
    editName: setName,
    confirmName,
    nameKeyDown,
    chooseColor,
    iconDataUrl,
    pickImage,
    removeImage,
    emojiPickerOpen,
    toggleEmojiPicker: () => setEmojiPickerOpen((open) => !open),
    closeEmojiPicker: () => setEmojiPickerOpen(false),
    chooseEmoji,
    removeEmoji,
    cropImageDataUrl,
    confirmCrop,
    cancelCrop: () => setCropImageDataUrl(null),
    nameStatus: saves.status('name'),
    colorStatus: saves.status('color'),
    iconStatus: saves.status('icon'),
  };
}

export type AgentIdentitySettings = ReturnType<typeof useAgentIdentity>;
