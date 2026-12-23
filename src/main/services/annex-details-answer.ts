/** How another computer's answer to a read is taken: what its status says, and whether the page is the one asked for. */
import type { ControllerReadResult } from '../../shared/controller-chat';
import { isRemoteAgentDetails, type RemoteAgentDetails } from '../../shared/remote-agent-details';
import { isRemoteCanvasBoardPage, REMOTE_CANVAS_BOARD_SOURCE } from '../../shared/remote-canvas-board-page';
import type { RemoteDetailsQuery } from '../../shared/remote-details-query';

export type ReadAnswer<T> = ControllerReadResult<T>;

/** What the status alone settles, or null when there is a body to look at. `missing` are the statuses of a host without the route. */
export function answerOfStatus(res: { status: number; retryAfterMs?: number }, missing: readonly number[] = []): ReadAnswer<never> | null {
  switch (res.status) {
    case 200: return null;
    case 404:
    case 405: return { status: 'unavailable' };
    case 401:
    case 403: return { status: 'forbidden' };
    case 429: return { status: 'rate_limited', retryAfterMs: res.retryAfterMs ?? 1000 };
    default: return { status: missing.includes(res.status) ? 'unavailable' : 'error' };
  }
}

export const answerIf = <T>(ok: (body: unknown) => body is T) => (body: unknown): ReadAnswer<T> => (ok(body) ? { status: 'ok', value: body } : { status: 'error' });

/** The address of one page, naming only what its kind of page has. */
export function detailsParams(page: RemoteDetailsQuery): URLSearchParams {
  const { card, source } = page;
  if (page.source === REMOTE_CANVAS_BOARD_SOURCE) return new URLSearchParams({ card, source, member: page.member, selection: page.selection });
  const params = new URLSearchParams({ card, source, offset: String(page.offset ?? 0) });
  if (page.card === 'skills-mcp' || page.card === 'actions' || page.card === 'canvases') {
    if (page.selection) params.set('selection', page.selection);
  } else {
    params.set('projectOffset', String(page.projectOffset ?? 0));
  }
  return params;
}

/** An older host ignores a page it doesn't know and sends everything: `unavailable`. Any other page than the one asked for is an error. */
function detailsPageStatus(details: RemoteAgentDetails, agentId: string, page: RemoteDetailsQuery | undefined): 'ok' | 'unavailable' | 'error' {
  const okIf = (right: boolean) => (right ? 'ok' : 'error');
  if (!page) return okIf(![details.connectionPageOnly, details.helperPageOnly, details.inventoryPageOnly].includes(true));

  if (page.card === 'orchestrate') {
    if (details.helperPages !== 1 || !details.helperPage) return 'unavailable';
    return okIf(details.helperPageOnly === true && details.helperPage.offset === (page.offset ?? 0));
  }
  if (page.card === 'connections') {
    const shown = details.cards.find((card) => card.id === 'connections')?.connectionPage;
    if (!shown) return details.connectionPages === 1 ? 'error' : 'unavailable';
    return okIf((details.connectionPageEnvelope !== 1 || details.connectionPageOnly === true)
      && shown.source === page.source && shown.offset === (page.offset ?? 0) && shown.projectOffset === (page.projectOffset ?? 0));
  }
  if (details.inventoryPages !== 1) return 'unavailable';
  const shown = details.inventoryPage;
  if (!shown || details.inventoryPageOnly !== true) return 'error';
  if (page.source === REMOTE_CANVAS_BOARD_SOURCE) {
    // Main binds only what it asked for (agent, member, selection); the renderer binds the captured row and board context.
    return okIf(isRemoteCanvasBoardPage(shown) && shown.agentId === agentId && shown.member === page.member && shown.selection === page.selection);
  }
  return okIf(shown.source === page.source && shown.offset === (page.offset ?? 0)
    && (shown.state !== 'recorded' || page.selection === undefined || shown.selection === page.selection));
}

export const detailsAnswer = (agentId: string, page?: RemoteDetailsQuery) => (body: unknown): ReadAnswer<RemoteAgentDetails> => {
  const status = isRemoteAgentDetails(body, agentId) ? detailsPageStatus(body, agentId, page) : 'error';
  return status === 'ok' ? { status, value: body as RemoteAgentDetails } : { status };
};
