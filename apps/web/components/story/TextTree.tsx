// The process tree as text ("05 / Who started what", and the graph page's fallback).
// Danger processes (a detection at credential access or later) in signal text. The box
// characters are hidden from screen readers, which hear "level N" instead.
import type { Detection, ProcessNode } from '../../lib/schemas';
import { treeRows } from '../../lib/story';
import styles from './Story.module.css';

export function TextTree({ roots, detections, truncated }: { roots: readonly ProcessNode[]; detections: readonly Detection[]; truncated: boolean }) {
  const { rows, cut } = treeRows(roots, detections);
  return (
    <div className={styles.treeBody}>
      {truncated || cut ? (
        <p className={styles.treeNote} role="note">
          This tree is cut short: the full set of processes was too large to keep.
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className={styles.muted}>No processes were recorded for this incident.</p>
      ) : (
        <ol className={styles.tree} data-testid="text-tree">
          {rows.map((r, i) =>
            r.kind === 'container' ? (
              <li key={`c-${i}`} className={styles.treeContainer}>
                {r.label}
              </li>
            ) : (
              <li key={`n-${r.nodeId}-${i}`} className={r.danger ? styles.treeDanger : r.stub ? styles.treeStub : styles.treeRow} data-danger={r.danger ? 'true' : 'false'}>
                <span className={styles.treeProc}>
                  <span aria-hidden="true" className={styles.treePrefix}>
                    {r.prefix}
                  </span>
                  <span className="sr-only">level {r.prefix.length / 3 + 1}, </span>
                  <span className={styles.treeLabel}>{r.label}</span> <span className={styles.treePid}>{r.pid}</span>
                </span>
                <span className={styles.treeRules}>{r.rules}</span>
              </li>
            ),
          )}
        </ol>
      )}
    </div>
  );
}
