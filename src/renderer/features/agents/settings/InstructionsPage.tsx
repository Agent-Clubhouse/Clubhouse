import { Button } from '../../../components/Button';
import { InstructionEditor } from '../../managed/InstructionEditor';
import type { InstructionsSettings } from './useInstructionsSettings';

export function InstructionsPage({ instructions, disabled, ownFolder, folderLabel }: {
  instructions: InstructionsSettings;
  disabled: boolean;
  /** The agent has a folder of its own, rather than the project root. */
  ownFolder: boolean;
  folderLabel: string;
}) {
  if (instructions.source === 'loading') return null;
  return (
    <>
      {instructions.saveError && <div className="mb-2 text-xs text-ctp-error"><p role="alert">{instructions.saveError}</p><Button kind="quiet" onClick={instructions.readAgain}>Read current instructions</Button></div>}
      {instructions.source === 'failed' && <div className="mb-2 text-xs text-ctp-error"><p role="alert">Could not read instructions: {instructions.readError}</p><Button kind="quiet" onClick={instructions.readAgain}>Read instructions again</Button></div>}
      <InstructionEditor
        id="agent-settings-instructions"
        label="Instructions"
        value={instructions.value}
        onChange={(text) => { if (instructions.source === 'ready' && !disabled) instructions.edit(text); }}
        disabled={disabled || instructions.source === 'failed'}
      />
      <div className="flex items-center gap-2 mt-2 text-xs text-ctp-overlay1 min-w-0">
        <span className="flex-shrink-0">{ownFolder ? 'Written to the selected agent folder at' : 'Written to the shared project root at'}</span>
        <span className="font-mono text-ctp-subtext1 truncate">{folderLabel}</span>
        <Button kind="quiet" onClick={instructions.openFolder} className="ml-auto">
          Open in Finder
        </Button>
      </div>
      <p className="mt-1 text-xs text-ctp-overlay1">Agents using this folder share this instructions file.</p>
    </>
  );
}
