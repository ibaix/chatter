import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchHeartbeat, setHeartbeatDetailed, type HeartbeatState } from '../../api/diagnostics';
import { HeartbeatPanel } from './HeartbeatPanel';

vi.mock('../../api/diagnostics', () => ({
  fetchHeartbeat: vi.fn(),
  setHeartbeatDetailed: vi.fn(),
  heartbeatDownloadUrl: () => '/api/heartbeat/download',
}));

// jsdom has no PointerEvent, and the Switch of the Toolpath UI package makes one on a click
globalThis.PointerEvent ??= MouseEvent as typeof PointerEvent;

const NORMAL: HeartbeatState = { on: true, detailed: false, detailedByEnvironment: false, intervalSeconds: 30 };

describe('HeartbeatPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('turns on the detailed heartbeat, and links the download', async () => {
    vi.mocked(fetchHeartbeat).mockResolvedValue(NORMAL);
    vi.mocked(setHeartbeatDetailed).mockResolvedValue({ ...NORMAL, detailed: true, intervalSeconds: 2 });
    render(<HeartbeatPanel />);

    const detailed = await screen.findByRole('switch', { name: /Detailed heartbeat/ });
    await waitFor(() => expect(detailed).not.toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByText(/each 30 seconds/)).toBeInTheDocument();
    fireEvent.click(detailed);

    expect(setHeartbeatDetailed).toHaveBeenCalledWith(true);
    expect(await screen.findByText(/^On: a line each 2 seconds, and a line for each FANUC connect/)).toBeInTheDocument();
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
