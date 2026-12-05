// The signed-out header (landing and sign-in): logo, anchor links, GitHub, toggle.
import { Logo } from './Logo';
import { ServerThemeToggle } from './ServerThemeToggle';
import styles from './PublicHeader.module.css';

export const GITHUB_URL = 'https://github.com/devnucleus950/kubeshield';

export function PublicHeader({ links = true }: { links?: boolean }) {
  return (
    <header className={styles.header}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Logo />
      <nav className={styles.nav} aria-label="Main">
        {links ? (
          <>
            <a href="/#how-it-works">How it works</a>
            <a href="/#demo">Demo</a>
          </>
        ) : null}
        <a href={GITHUB_URL} rel="noopener noreferrer">
          GitHub
        </a>
        <ServerThemeToggle />
      </nav>
    </header>
  );
}
