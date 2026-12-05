// Stage squares (section 9): four squares in the order execution, discovery, credential
// access, command and control. Present = filled (--text for the first two, --signal for
// the last two); absent = outlined. Any other stage the API reports is listed as text.
export const SQUARE_STAGES = ['execution', 'discovery', 'credential_access', 'command_and_control'] as const;
export const SQUARE_LETTERS = ['E', 'D', 'C', 'X'] as const;

/** Stages drawn as danger (tangerine): credential access and everything that follows it. */
export const DANGER_STAGES: ReadonlySet<string> = new Set(['credential_access', 'command_and_control', 'lateral_movement', 'collection', 'exfiltration', 'impact']);

/** Stage ids may come as snake_case (incident stages) or with spaces (timeline entries). */
export const stageKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '_');
export const stageText = (s: string) => stageKey(s).replace(/_/g, ' ');
export const isDanger = (s: string) => DANGER_STAGES.has(stageKey(s));

export interface SquareModel {
  squares: { stage: string; letter: string; present: boolean; tone: 'text' | 'signal' }[];
  others: string[];
  label: string;
}

export function stageSquares(stages: readonly string[]): SquareModel {
  const present = new Set(stages.map(stageKey));
  const squares = SQUARE_STAGES.map((stage, i) => ({
    stage,
    letter: SQUARE_LETTERS[i]!,
    present: present.has(stage),
    tone: (i < 2 ? 'text' : 'signal') as 'text' | 'signal',
  }));
  const known = new Set<string>(SQUARE_STAGES);
  const others = [...new Set(stages.map(stageKey))].filter((s) => !known.has(s)).map(stageText);
  const listed = [...squares.filter((s) => s.present).map((s) => stageText(s.stage)), ...others];
  return { squares, others, label: listed.length ? `Stages: ${listed.join(', ')}` : 'No stages' };
}
