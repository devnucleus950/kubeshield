// The poller tells the header's live status what happened, through one window event.
export const POLL_EVENT = 'ks:poll';
export interface PollDetail {
  ok: boolean;
  at: number; // Date.now() of the answer
  paused?: boolean;
}
