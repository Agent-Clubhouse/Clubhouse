import { useId, useState, type ReactNode } from 'react';
import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';

/** Keep diagnostics reachable without competing with the card values. */
export function EvidenceDisclosure({ children, label = 'Details' }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className={textRole.help}>
    <Button kind="ghost" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{label}</Button>
    <div id={id} hidden={!open}>{children}</div>
  </div>;
}
