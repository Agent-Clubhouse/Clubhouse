import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AnnexDevice } from '../../../shared/types';
import { AnnexLeaveRequestNotice } from './AnnexLeaveRequestNotice';

const REQUEST = { id: 'request-1', from: 'Studio' };
const getLeaveRequest = vi.fn();
const answerLeaveRequest = vi.fn();
const devices: AnnexDevice[] = [];

describe('AnnexLeaveRequestNotice', () => {
  beforeEach(() => {
    getLeaveRequest.mockReset().mockResolvedValue(REQUEST);
    answerLeaveRequest.mockReset().mockResolvedValue(true);
    Object.assign(window.clubhouse.annex, { getLeaveRequest, answerLeaveRequest });
  });

  it('shows nothing without a request, and one that arrives with a device change', async () => {
    getLeaveRequest.mockResolvedValueOnce(null);
    const view = render(<AnnexLeaveRequestNotice devices={devices} />);
    await act(async () => {});
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<AnnexLeaveRequestNotice devices={[]} />);
    expect(await screen.findByTestId('annex-leave-request')).toHaveTextContent('Studio says this computer was removed from the network.');
    expect(answerLeaveRequest).not.toHaveBeenCalled();
  });

  it.each([['Keep', false], ['Leave network', true]])('%s answers that request and closes', async (name, leave) => {
    render(<AnnexLeaveRequestNotice devices={devices} />);
    const button = await screen.findByRole('button', { name });
    getLeaveRequest.mockResolvedValue(null);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('annex-leave-request')).not.toBeInTheDocument());
    expect(answerLeaveRequest).toHaveBeenCalledExactlyOnceWith('request-1', leave);
  });

  it('shows the request that replaced the one answered', async () => {
    render(<AnnexLeaveRequestNotice devices={devices} />);
    const button = await screen.findByRole('button', { name: 'Leave network' });
    answerLeaveRequest.mockResolvedValue(false);
    getLeaveRequest.mockResolvedValue({ id: 'request-2', from: 'Laptop' });
    fireEvent.click(button);
    expect(await screen.findByText(/^Laptop says/)).toBeInTheDocument();
  });

  it('keeps asking and says so when the answer fails, without the raw error', async () => {
    answerLeaveRequest.mockRejectedValue(new Error('EACCES /somewhere/private'));
    const view = render(<AnnexLeaveRequestNotice devices={devices} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Leave network' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again.');
    expect(view.container).not.toHaveTextContent('EACCES');
    expect(screen.getByRole('button', { name: 'Leave network' })).toBeEnabled();
  });
});
