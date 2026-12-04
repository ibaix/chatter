import { Switch } from '@toolpath/ui';
import { useEffect, useId, useState } from 'react';
import { fetchHeartbeat, heartbeatDownloadUrl, setHeartbeatDetailed, type HeartbeatState } from '../../api/diagnostics';
import { Notice } from '../../components/ui/Notice';
import { Panel } from '../../components/ui/Panel';
import { errorMessageOf } from '../../utils/errorMessage';
import { formatDateTime } from '../../utils/formatters';
import { DOWNLOAD_LINK } from './LogPanel';

/**
 * The heartbeat ("flight recorder"): Chatter writes the health of Chatter and of the computer to a file, and each line
 * goes to the card at once. After a power cut or a crash of the whole computer, the last lines tell what happened.
 * The detailed mode helps to find why a Pi stops. The user cannot always use SSH, so the switch is here.
 */
export function HeartbeatPanel() {
  const [state, setState] = useState<HeartbeatState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const labelId = useId();

  useEffect(() => {
    fetchHeartbeat().then(setState, (failure: unknown) => setError(errorMessageOf(failure, 'Could not load the heartbeat')));
  }, []);

  const change = async (detailed: boolean) => {
    setError(null);
    try {
      setState(await setHeartbeatDetailed(detailed));
    } catch (failure) {
      setError(errorMessageOf(failure, 'Could not change the heartbeat'));
    }
  };

  return (
    <Panel
      title="Heartbeat"
      description="Chatter writes the memory, the load, the temperature and the FANUC connections to a file each 30 seconds. Each line goes to the card at once, so the last lines stay after a power cut."
    >
      <div className="flex flex-col gap-4 px-5 py-4">
        {state && !state.on && (
          <p className="m-0 text-sm text-zinc-300">The heartbeat is off, because HEARTBEAT=off is set for the server.</p>
        )}
        {state?.on !== false && (
          <div className="flex items-center justify-between gap-4">
            <div id={labelId} className="flex flex-col gap-0.5">
              <span className="font-bold">Detailed heartbeat</span>
              <span className="text-sm text-zinc-200">{detailText(state)}</span>
            </div>
            <Switch
              aria-labelledby={labelId}
              checked={state?.detailed ?? false}
              onCheckedChange={change}
              disabled={state === null || state.detailedByEnvironment}
            />
          </div>
        )}
        {error && <Notice tone="error" title={error} />}
        {state?.on !== false && (
          <div>
            <a className={DOWNLOAD_LINK} href={heartbeatDownloadUrl()} download>Download the heartbeat</a>
          </div>
        )}
      </div>
    </Panel>
  );
}

function detailText(state: HeartbeatState | null): string {
  if (state?.detailedByEnvironment) return 'On: a line each 2 seconds, because HEARTBEAT=detailed is set for the server.';
  if (state?.detailed) {
    const end = state.detailedUntil ? ` It goes back to a line each 30 seconds at ${formatDateTime(state.detailedUntil)}.` : '';
    return 'On: a line each 2 seconds, and a line for each FANUC connect and disconnect. It stays on after a restart.'
      + `${end} Turn it off when you know the cause of the problem, because it writes more to the card.`;
  }
  return 'A line each 2 seconds, and a line for each FANUC connect and disconnect. Use it to find why the computer stops. '
    + 'It stays on after a restart. After 7 days, it goes back to a line each 30 seconds.';
}
