'use client';
// "02 / Demo": four steps (Events, Detections, Incident, Explanation) with Back and Next.
// Static data from the real kill-chain incident (lib/landing-demo.ts); no API call.
// A WAI-ARIA tablist: arrow keys, Home and End move between tabs; Back/Next do the same.
import { useRef, useState, type KeyboardEvent } from 'react';
import { DEMO } from '../../lib/landing-demo';
import { capitalise } from '../../lib/format';
import { isDanger, stageText } from '../../lib/stages';
import { StageSquares } from '../StageSquares';
import styles from './Landing.module.css';

const STEPS = ['Events', 'Detections', 'Incident', 'Explanation'] as const;

export function DemoTabs() {
  const [step, setStep] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  const go = (n: number, focus = false) => {
    const next = Math.max(0, Math.min(STEPS.length - 1, n));
    setStep(next);
    if (focus) tabs.current[next]?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowRight: step + 1, ArrowLeft: step - 1, Home: 0, End: STEPS.length - 1 };
    if (e.key in keys) {
      e.preventDefault();
      go(keys[e.key]!, true);
    }
  };

  return (
    <div className={styles.demo}>
      <div role="tablist" aria-label="Demo steps" className={styles.tabs} onKeyDown={onKey}>
        {STEPS.map((s, i) => (
          <button
            key={s}
            ref={(el) => {
              tabs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`demo-tab-${i}`}
            aria-selected={step === i}
            aria-controls="demo-panel"
            tabIndex={step === i ? 0 : -1}
            className={styles.tab}
            onClick={() => go(i)}
          >
            {i + 1} · {s}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="demo-panel" aria-labelledby={`demo-tab-${step}`} className={styles.panel} tabIndex={0} data-testid="demo-panel">
        {step === 0 ? <Events /> : step === 1 ? <Detections /> : step === 2 ? <IncidentStep /> : <Explanation />}
      </div>
      <div className={styles.demoNav}>
        <button type="button" className={styles.buttonOutline} onClick={() => go(step - 1)} disabled={step === 0}>
          ← Back
        </button>
        <button type="button" className={styles.buttonSignal} onClick={() => go(step + 1)} disabled={step === STEPS.length - 1}>
          Next step →
        </button>
      </div>
    </div>
  );
}

function Events() {
  return (
    <>
      <h3 className={styles.panelTitle}>The sensor reports everything, raw.</h3>
      <pre className={styles.code}>
        {DEMO.events.map((e) => `${e.time} ${e.kind.padEnd(4)} ${e.text}`).join('\n')}
      </pre>
      <p className={styles.panelNote}>
        Pod {DEMO.pod}, namespace {DEMO.namespace}. Most events in a real cluster are harmless; the sensor sends them all.
      </p>
    </>
  );
}

function Detections() {
  return (
    <>
      <h3 className={styles.panelTitle}>Rules mark what is odd: {DEMO.detections.length} detections.</h3>
      <table className={styles.demoTable}>
        <thead>
          <tr>
            <th scope="col">time</th>
            <th scope="col">rule</th>
            <th scope="col">what it means</th>
            <th scope="col">stage</th>
            <th scope="col">score</th>
          </tr>
        </thead>
        <tbody>
          {DEMO.detections.map((d, i) => (
            <tr key={i} className={isDanger(d.stage) ? styles.dangerRow : undefined}>
              <td>{d.time}</td>
              <td>{d.rule}</td>
              <td>{d.name}</td>
              <td>{stageText(d.stage)}</td>
              <td>{d.score}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function IncidentStep() {
  return (
    <>
      <h3 className={styles.panelTitle}>
        {DEMO.detections.length} detections on one pod become one incident.
      </h3>
      <div className={styles.incidentRow}>
        <div className={styles.miniRisk} role="img" aria-label={`risk ${DEMO.score}, ${DEMO.band}`}>
          <span aria-hidden="true">{DEMO.score}</span>
        </div>
        <div>
          <p className={styles.mono}>
            {DEMO.band} · {DEMO.first} → {DEMO.last} UTC · {DEMO.seconds} s
          </p>
          <StageSquares stages={[...DEMO.stages]} />
        </div>
      </div>
      <ul className={styles.factorList}>
        {DEMO.factors.map((f) => (
          <li key={f.key}>
            <span className={f.key === 'clamp' ? styles.dangerText : styles.points}>{f.key === 'base' ? f.points : f.points > 0 ? `+${f.points}` : f.points}</span> {f.label}
          </li>
        ))}
      </ul>
    </>
  );
}

function Explanation() {
  return (
    <>
      <h3 className={styles.panelTitle}>{capitalise(DEMO.headline)}.</h3>
      <p className={styles.panelText}>{DEMO.summary}</p>
      <p className={styles.panelLabel}>What to check</p>
      <ol className={styles.checkList}>
        {DEMO.whatToCheck.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
    </>
  );
}
