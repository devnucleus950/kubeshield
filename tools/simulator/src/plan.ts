// Turns "run this scenario N times" into one ordered list of things to send.
import { createRng } from './rng.js';
import type { Scenario, SimItem, TargetContainer } from './scenario.js';

export interface PlanItem extends SimItem {
  run: number; // which repetition (0-based); each run uses its own new pod
}

export interface PlanOptions {
  count: number;
  seed: number;
  namespace: string;
  start: Date;
  target?: TargetContainer;
  targets?: TargetContainer[];
  spreadMs?: number;
  gapMs?: number;
  /** late-bridge: send only one part. */
  part?: 'bursts' | 'late';
}

export const DEFAULT_SPREAD_MS = 3000;
export const DEFAULT_GAP_MS = 1_200_000; // 20 min: more than the default 15 min quiet period, less than twice it

const STAGGER_MS = 1000; // runs begin a little apart, like separate incidents

export function buildPlan(scenario: Scenario, opts: PlanOptions): PlanItem[] {
  const master = createRng(opts.seed);
  const items: PlanItem[] = [];
  for (let run = 0; run < opts.count; run++) {
    const rng = master.fork(); // each run gets its own pod, IPs and pids
    const stagger = run * STAGGER_MS + (run > 0 ? rng.int(0, 500) : 0);
    // Shift the run's clock too, so `time` inside each event matches when it is sent.
    const start = new Date(opts.start.getTime() + stagger);
    const ctx = {
      rng,
      namespace: opts.namespace,
      start,
      target: opts.target,
      targets: opts.targets,
      spreadMs: opts.spreadMs ?? DEFAULT_SPREAD_MS,
      gapMs: opts.gapMs ?? DEFAULT_GAP_MS,
    };
    for (const item of scenario.build(ctx)) {
      if (opts.part && item.part !== opts.part) continue;
      items.push({ ...item, offsetMs: item.offsetMs + stagger, run });
    }
  }
  if (scenario.keepOrder) return items;
  return items.sort((a, b) => a.offsetMs - b.offsetMs); // stable: ties keep their order
}
