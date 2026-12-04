import type { Scenario } from '../scenario.js';
import { baseline } from './baseline.js';
import { burst } from './burst.js';
import { fileTamper } from './fileTamper.js';
import { killChain } from './killChain.js';
import { malformed } from './malformed.js';
import { benignNoise, lateBridge, pidReuse, twoPods } from './phase3.js';
import { privilegedContainer } from './privilegedContainer.js';
import { shellAttack } from './shellAttack.js';

export const SCENARIOS: readonly Scenario[] = [
  baseline, shellAttack, privilegedContainer, fileTamper, burst, malformed,
  // Phase 3: process lineage and chosen event times
  killChain, benignNoise, twoPods, pidReuse, lateBridge,
];

export function findScenario(name: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.name === name);
}
