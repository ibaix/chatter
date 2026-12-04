import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchHeartbeat, setHeartbeatDetailed, type HeartbeatState } from '../../api/diagnostics';
import { formatDateTime } from '../../utils/formatters';
import { HeartbeatPanel } from './HeartbeatPanel';

vi.mock('../../api/diagnostics', () => ({
  fetchHeartbeat: vi.fn(),
  setHeartbeatDetailed: vi.fn(),
  heartbeatDownloadUrl: () => '/api/heartbeat/download',
}));

// jsdom has no PointerEvent, and the Switch of the Toolpath UI package makes one on a click
globalThis.PointerEvent ??= MouseEvent as typeof PointerEvent;

const NORMAL: HeartbeatState = { on: true, detailed: false, detailedUntil: null, detailedByEnvironment: false, intervalSeconds: 30 };
const UNTIL = '2026-12-11T10:00:00.000Z';

describe('HeartbeatPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('turns on the detailed heartbeat, and links the download', async () => {
    vi.mocked(fetchHeartbeat).mockResolvedValue(NORMAL);
    vi.mocked(setHeartbeatDetailed).mockResolvedValue({ ...NORMAL, detailed: true, detailedUntil: UNTIL, intervalSeconds: 2 });
    render(<HeartbeatPanel />);

    const detailed = await screen.findByRole('switch', { name: /Detailed heartbeat/ });
    await waitFor(() => expect(detailed).not.toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByText(/to a file each 30 seconds/)).toBeInTheDocument();
    expect(screen.getByText(/After 7 days, it goes back to a line each 30 seconds/)).toBeInTheDocument();
    fireEvent.click(detailed);

    expect(setHeartbeatDetailed).toHaveBeenCalledWith(true);
    expect(await screen.findByText(/^On: a line each 2 seconds, and a line for each FANUC connect/)).toBeInTheDocument();
    expect(screen.getByText(`It goes back to a line each 30 seconds at ${formatDateTime(UNTIL)}.`, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download the heartbeat' })).toHaveAttribute('href', '/api/heartbeat/download');
  });

  it('cannot turn off a detailed heartbeat that HEARTBEAT=detailed turned on', async () => {
    vi.mocked(fetchHeartbeat).mockResolvedValue({ ...NORMAL, detailed: true, detailedByEnvironment: true, intervalSeconds: 2 });
    render(<HeartbeatPanel />);

    expect(await screen.findByText(/HEARTBEAT=detailed/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Detailed heartbeat/ })).toHaveAttribute('aria-disabled', 'true');
  });

  it('tells that the heartbeat is off with HEARTBEAT=off', async () => {
    vi.mocked(fetchHeartbeat).mockResolvedValue({ ...NORMAL, on: false });
    render(<HeartbeatPanel />);

    expect(await screen.findByText(/HEARTBEAT=off/)).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download the heartbeat' })).not.toBeInTheDocument();
  });

  it('shows the error when the heartbeat cannot be loaded', async () => {
    vi.mocked(fetchHeartbeat).mockRejectedValue(new Error('Could not load the heartbeat'));
    render(<HeartbeatPanel />);

    expect(await screen.findByText('Could not load the heartbeat')).toBeInTheDocument();
  });

  it('shows the error of a change that failed', async () => {
    vi.mocked(fetchHeartbeat).mockResolvedValue(NORMAL);
    vi.mocked(setHeartbeatDetailed).mockRejectedValue(new Error('Could not change the heartbeat'));
    render(<HeartbeatPanel />);

    const detailed = await screen.findByRole('switch', { name: /Detailed heartbeat/ });
    await waitFor(() => expect(detailed).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(detailed);
    expect(await screen.findByText('Could not change the heartbeat')).toBeInTheDocument();
  });
});
