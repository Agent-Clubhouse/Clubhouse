import { AGENT_COLORS } from '../../../shared/name-generator';
import { SettingsField } from './SettingsLayout';

/** A project's color, for one on this computer or on a paired one. */
export function ProjectColorField({ color, disabled, onChange }: { color: string; disabled?: boolean; onChange: (color: string) => void }) {
  return (
    <SettingsField label="Color">
      <div className="flex items-center gap-2.5" role="group" aria-label="Project color">
        {AGENT_COLORS.map((c) => {
          const selected = color === c.id;
          return (
            <button
              key={c.id}
              type="button"
              title={c.label}
              aria-label={c.label}
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onChange(c.id)}
              className={`w-[18px] h-[18px] rounded-full cursor-pointer focus-ring ${selected ? 'outline outline-2 outline-ctp-text outline-offset-2' : ''}`}
              // Swatch colors are data from the agent palette.
              style={{ backgroundColor: c.hex }}
            />
          );
        })}
      </div>
    </SettingsField>
  );
}
