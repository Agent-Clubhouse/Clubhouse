import type { Disposable } from '../../shared/plugin-types';

type CommandHandler = (...args: unknown[]) => void | Promise<void>;

class PluginCommandRegistry {
  private commands = new Map<string, { handler: CommandHandler }>();

  register(commandId: string, handler: CommandHandler): Disposable {
    if (this.commands.has(commandId)) {
      console.warn(`[PluginCommands] Overwriting existing command: ${commandId}`);
    }
    const command = { handler };
    this.commands.set(commandId, command);
    return {
      dispose: () => {
        // A later registration under the same id belongs to someone else.
        if (this.commands.get(commandId) === command) this.commands.delete(commandId);
      },
    };
  }

  async execute(commandId: string, ...args: unknown[]): Promise<void> {
    const command = this.commands.get(commandId);
    if (!command) {
      throw new Error(`Command not found: ${commandId}`);
    }
    await command.handler(...args);
  }

  has(commandId: string): boolean {
    return this.commands.has(commandId);
  }

  clear(): void {
    this.commands.clear();
  }
}

export const pluginCommandRegistry = new PluginCommandRegistry();
