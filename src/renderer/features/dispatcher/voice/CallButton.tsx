interface CallButtonProps {
  /** No call from this chat yet: pressing starts one. Otherwise it brings the call screen back. */
  idle: boolean;
  busyElsewhere: boolean;
  phase: string;
  onClick: () => void;
  /** The paired computer whose Dispatcher this calls. */
  machine?: string;
}

/** The phone button in a Dispatcher chat's composer, for this computer's Dispatcher or a paired computer's. */
export function CallButton({ idle, busyElsewhere, phase, onClick, machine }: CallButtonProps) {
  const label = idle ? 'Start voice call' : 'Show voice call';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busyElsewhere}
      aria-label={label}
      title={busyElsewhere ? 'Another call is in progress' : label}
      className={`w-[30px] h-[30px] rounded-lg grid place-items-center disabled:opacity-40 disabled:cursor-not-allowed ${idle ? 'text-ctp-subtext1 hover:text-ctp-text hover:bg-surface-0' : 'bg-surface-1 text-ctp-text'}`}
      data-testid="voice-call-button"
      data-remote-machine={machine}
      data-phase={phase}
    >
      {/* A phone receiver, on the chat icons' 24px grid. */}
      <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0">
        <path d="M5 4h3.5l1.5 4-2 1.5a11 11 0 0 0 6.5 6.5l1.5-2 4 1.5V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" />
      </svg>
    </button>
  );
}
