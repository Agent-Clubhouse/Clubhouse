import { createContext, useContext, useState, type ReactNode } from 'react';
import { useAnswering, type PermissionItem, type QuestionItem } from '../../../stores/chatStore';

export const ApprovalAgentContext = createContext('');
function useAnsweringContext(requestId: string) {
  return useAnswering(useContext(ApprovalAgentContext), requestId);
}

/** Both locations use the same actions and in-flight guard owned by ChatView. */
export const InlineApprovalContext = createContext<((requestId: string, busy: boolean, sessionId?: string) => ReactNode) | null>(null);

/** Pending questions navigate to their single form in the dock; history never mounts another form. */
export const InlineQuestionContext = createContext<((item: QuestionItem) => ReactNode) | null>(null);

function PendingPermissionInline({
  item,
  render,
  children,
}: {
  item: PermissionItem;
  render: (requestId: string, busy: boolean, sessionId?: string) => ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const busy = useAnsweringContext(item.request.requestId);
  const card = render(item.request.requestId, busy, item.sessionId);
  return (
    <div className="flex flex-col gap-2" data-testid="chat-inline-approval">
      {children}
      <div className="text-[12.5px] text-ctp-subtext0">
        <span className="text-ctp-text">{item.request.title}</span>
        <span className="ml-2">{item.decision === 'allow' && item.by === 'voice' ? 'Allowed by voice' : item.decision ?? (card ? 'Waiting for approval' : 'No longer pending')}</span>
      </div>
      {card && <button type="button" className="self-start text-[12px] text-ctp-subtext0 hover:text-ctp-text" onClick={() => setOpen((v) => !v)}>{open ? 'Hide actions' : 'Answer here'}</button>}
      {open && card}
    </div>
  );
}

function InlinePermissionApproval({ item, children }: { item: PermissionItem; children?: ReactNode }) {
  const render = useContext(InlineApprovalContext);
  if (render) return <PendingPermissionInline item={item} render={render}>{children}</PendingPermissionInline>;
  return (
    <div className="flex flex-col gap-2" data-testid="chat-inline-approval">
      {children}
      <div className="text-[12.5px] text-ctp-subtext0">
        <span className="text-ctp-text">{item.request.title}</span>
        <span className="ml-2">{item.decision === 'allow' && item.by === 'voice' ? 'Allowed by voice' : item.decision ?? 'No longer pending'}</span>
      </div>
    </div>
  );
}

function InlineQuestionApproval({ item, children }: { item: QuestionItem; children?: ReactNode }) {
  const questionLink = useContext(InlineQuestionContext);
  return (
    <div className="flex flex-col gap-2" data-testid="chat-inline-approval">
      {children}
      {!item.answers && !item.cancelled && !item.expired && questionLink?.(item)}
    </div>
  );
}

export function InlineApproval({ item, children }: { item: PermissionItem | QuestionItem; children?: ReactNode }) {
  if (item.kind === 'question') return <InlineQuestionApproval item={item}>{children}</InlineQuestionApproval>;
  return <InlinePermissionApproval item={item}>{children}</InlinePermissionApproval>;
}
