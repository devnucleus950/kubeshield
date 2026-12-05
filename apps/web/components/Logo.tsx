// The logo mark: a square outline with a small tangerine square at its corner, then the name.
import Link from 'next/link';
import styles from './Logo.module.css';

export function LogoMark({ size = 24 }: { size?: number }) {
  return (
    <svg className={styles.mark} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect className={styles.outline} x="1" y="1" width="19" height="19" />
      <rect className={styles.corner} x="15" y="15" width="9" height="9" />
    </svg>
  );
}

export function Logo({ href = '/' }: { href?: string }) {
  return (
    <Link href={href} className={styles.logo} aria-label="KubeShield home">
      <LogoMark />
      <span className={styles.name}>KubeShield</span>
    </Link>
  );
}
