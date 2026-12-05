// hostile-cmdline (Phase 4 drill 9): a shell and a credential read whose command lines
// carry markup, a terminal escape, a bidi override and a zero-width space. The web app
// must show them as literal, harmless text. Control characters are built with
// String.fromCharCode so this source stays ASCII-only.
import { accepted, makeContainer } from '../events.js';
import { FIELDS, RULES } from '../rules.js';
import type { Scenario } from '../scenario.js';
import { event, proc, type Step } from './lineage.js';

const ESC = String.fromCharCode(0x1b);
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);

export const HOSTILE_SHELL = `bash -c "<script>alert('ks')</script>${ESC}[2J"`;
export const HOSTILE_READ = `cat /etc/shadow <img src=x onerror=alert(1)> ${RLO}txt.exe${ZWSP}`;

export const hostileCmdline: Scenario = {
  name: 'hostile-cmdline',
  description: 'A shell and a credential read with markup, an escape sequence and bidi characters in their command lines',
  defaultRate: 10,
  build(ctx) {
    const c = makeContainer(ctx.rng, ctx.target);
    const s = ctx.spreadMs;
    const steps: Step[] = [
      { at: 0, rule: RULES.shell, proc: proc('bash', HOSTILE_SHELL, 314, 1, 'sh') },
      { at: s, rule: RULES.sensitiveRead, proc: proc('cat', HOSTILE_READ, 320, 314, 'bash'), fields: { [FIELDS.fdName]: '/etc/shadow' } },
    ];
    return steps.map((st) => accepted(st.at, event(ctx, c, st)));
  },
};
