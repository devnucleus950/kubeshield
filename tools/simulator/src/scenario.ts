// The shapes shared by every scenario.
import type { Rng } from './rng.js';

// One thing to send. `body` is the raw request body, because the malformed
// scenario needs bodies that are not valid JSON (or not even there).
export interface SimItem {
  offsetMs: number; // when it "happened", relative to the start of its run
  body: string;
  expect: 'accepted' | 'rejected';
  label: string;
  /** late-bridge only: which part of the scenario this item belongs to (see --part). */
  part?: 'bursts' | 'late';
}

export interface ScenarioContext {
  rng: Rng;
  namespace: string;
  start: Date; // the instant offsets are measured from
  /** Set by --pod or --container-id: aim every event at this (real) container instead of a made-up one. */
  target?: TargetContainer;
  /** two-pods: a second real pod (--pod given twice). */
  targets?: TargetContainer[];
  /** --spread: gap between consecutive events of the Phase 3 scenarios, in ms (default 3000). */
  spreadMs: number;
  /** late-bridge: --gap, the silence between its two bursts, in ms. */
  gapMs: number;
}

export interface TargetContainer {
  namespace?: string;
  pod?: string;
  containerId?: string;
  containerName?: string;
  image?: string;
  hostname?: string;
}

export interface Scenario {
  name: string;
  description: string;
  defaultRate?: number; // events per second when --rate is not given (otherwise: natural timing)
  /** Send items in the order build() returns them instead of by event time (late-bridge sends its late event last). */
  keepOrder?: boolean;
  build(ctx: ScenarioContext): SimItem[]; // one run of the scenario
}
