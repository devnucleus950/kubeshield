// Everything stored for one incident, computed from its session. Pure. The live
// correlator and the rebuild tool both call this one function, which is why a
// rebuild gives the same rows as the live run.
import { explainIncident, type Explanation } from './explain.js';
import type { Session } from './group.js';
import { activePosture, logicVersion, orderStages, scoreIncident, type RiskResult, type ScoringConfig } from './score.js';
import { buildTree, TREE_LIMITS, type ProcessTree, type TreeInput } from './tree.js';
import type { CorrDetection, PodIdentity } from './types.js';

export interface IncidentFacts {
  firstDetectionId: string;
  firstMs: number;
  lastMs: number;
  detectionCount: number;
  droppedCount: number;
  stages: string[];
  peakScore: number;
  risk: RiskResult;
  tree: ProcessTree;
  explanation: Explanation;
  logicVersion: string;
}

export interface MaterializeInput {
  session: Session;
  /** Pod identity, taken from the event of the incident's first linked detection. */
  pod: PodIdentity;
  /** One per event behind a linked detection (detectionIds: the linked ones it fired). */
  events: readonly TreeInput[];
  /** The pod's posture detections (any time; activePosture picks the ones that count). */
  posture: readonly Pick<CorrDetection, 'ruleId' | 'eventTimeMs' | 'suppressed'>[];
  ruleNames: ReadonlyMap<string, string>;
  /** End of the incident this one follows, if any (link back). */
  previousLastMs: number | null;
}

export interface MaterializeConfig {
  scoring: ScoringConfig;
  maxDetections: number;
  treeLimits?: { maxNodes: number; maxDepth: number; maxCmdline: number };
}

export function materializeIncident(input: MaterializeInput, config: MaterializeConfig): IncidentFacts {
  const { session } = input;
  const linked = session.linked;
  if (linked.length === 0) throw new Error('an incident needs at least one linked detection');
  const limits = config.treeLimits ?? TREE_LIMITS;
  const risk = scoreIncident(
    { detections: linked, postureRuleIds: activePosture(input.posture, session.lastMs, config.scoring.factors.posture.lookback_seconds) },
    config.scoring,
  );
  const tree = buildTree(input.events, limits);
  const explanation = explainIncident({
    namespace: input.pod.namespace,
    podName: input.pod.podName,
    workloadKind: input.pod.workloadKind,
    workloadName: input.pod.workloadName,
    detections: linked,
    ruleNames: input.ruleNames,
    risk,
    stageOrder: config.scoring.stage_order,
    firstMs: session.firstMs,
    lastMs: session.lastMs,
    droppedCount: session.capped.length,
    maxDetections: config.maxDetections,
    treeTruncated: tree.truncated,
    treeMaxNodes: limits.maxNodes,
    eventsWithoutProcess: tree.eventsWithoutProcess,
    previousGapMs: input.previousLastMs === null ? null : session.firstMs - input.previousLastMs,
  });
  return {
    firstDetectionId: linked[0]!.detectionId,
    firstMs: session.firstMs,
    lastMs: session.lastMs,
    detectionCount: linked.length,
    droppedCount: session.capped.length,
    stages: orderStages(linked.map((d) => d.stage), config.scoring.stage_order),
    peakScore: Math.max(...linked.map((d) => d.score)),
    risk,
    tree,
    explanation,
    logicVersion: logicVersion(config.scoring),
  };
}
