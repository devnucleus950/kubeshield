// The signed-in header. Two layouts, as in the screenshots:
//   nav:    logo, mono nav (incidents, responses, audit; the rest "soon"), live dot, toggle
//   crumbs: logo, breadcrumb (incidents / <id> / ...), a slot on the right, toggle
// Both end with the sign-out button.
import Link from 'next/link';
import { SignOutButton } from './SignOutButton';
import type { ReactNode } from 'react';
import { Logo } from './Logo';
import { ServerThemeToggle } from './ServerThemeToggle';
import styles from './AppHeader.module.css';

const SOON = ['detections', 'workloads', 'rules'] as const;

export type Crumb = { label: string; href?: string };

export function AppHeader(props: {
  variant: 'nav' | 'crumbs';
  active?: 'incidents' | 'responses' | 'audit' | 'users';
  crumbs?: Crumb[];
  /** Right-hand slot before the toggle (live status, "graph view", RISK block). */
  right?: ReactNode;
  showUsers?: boolean;
  /** Admins only: requests waiting for approval, shown next to "responses". */
  awaiting?: number;
}) {
  return (
    <header className={styles.header}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Logo href="/app/incidents" />
      {props.variant === 'nav' ? (
        <nav className={styles.nav} aria-label="Main">
          <Link href="/app/incidents" className={styles.link} aria-current={props.active === 'incidents' ? 'page' : undefined}>
            incidents
          </Link>
          <Link href="/app/responses" className={styles.link} aria-current={props.active === 'responses' ? 'page' : undefined} prefetch={false}>
            responses
            {props.awaiting ? (
              <span className={styles.count} data-testid="awaiting-count">
                {props.awaiting}
                <span className="sr-only"> waiting for approval</span>
              </span>
            ) : null}
          </Link>
          <Link href="/app/audit" className={styles.link} aria-current={props.active === 'audit' ? 'page' : undefined} prefetch={false}>
            audit
          </Link>
          {SOON.map((s) => (
            <span key={s} className={styles.soon} aria-disabled="true" title="coming soon">
              {s}
              <span className={styles.soonTag}>soon</span>
            </span>
          ))}
          {props.showUsers ? (
            <Link href="/app/admin/users" className={styles.link} aria-current={props.active === 'users' ? 'page' : undefined}>
              users
            </Link>
          ) : null}
        </nav>
      ) : (
        <nav className={styles.crumbs} aria-label="Breadcrumb">
          <ol>
            {(props.crumbs ?? []).map((c, i, all) => (
              <li key={`${c.label}-${i}`}>
                {c.href && i < all.length - 1 ? <Link href={c.href}>{c.label}</Link> : <span aria-current={i === all.length - 1 ? 'page' : undefined}>{c.label}</span>}
              </li>
            ))}
          </ol>
        </nav>
      )}
      <div className={styles.right}>
        {props.right}
        <ServerThemeToggle />
        <SignOutButton />
      </div>
    </header>
  );
}
