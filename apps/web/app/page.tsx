// Landing page (section 9): public, no session needed, and no API call. Hero, how it
// works, the four-step demo (static data from the real kill-chain incident) and an honest
// footer. Section 8 rule 4: the main call to action is the one neutral use of tangerine.
import Link from 'next/link';
import { DemoTabs } from '../components/landing/DemoTabs';
import { PublicHeader } from '../components/PublicHeader';
import { capitalise } from '../lib/format';
import { DEMO, HERO_TAGS } from '../lib/landing-demo';
import styles from '../components/landing/Landing.module.css';

const STEPS = [
  { word: 'Watch', title: 'See every process', text: 'A sensor sees what runs inside each container: programs, files opened, network connections.' },
  { word: 'Judge', title: 'Flag what’s odd', text: 'Rules mark the suspicious events and tie each one to the real pod and app it came from.' },
  { word: 'Connect', title: 'Join the dots', text: 'Related alerts on one pod become one incident, with a family tree of who started what.' },
  { word: 'Explain', title: 'Tell the story', text: 'A risk score you can add up by hand, and plain words on what happened and what to check.' },
];

export default function Landing() {
  return (
    <>
      <PublicHeader />
      <main id="main" className={styles.page}>
        <section className={styles.hero} aria-labelledby="hero-heading">
          <div className={styles.heroText}>
            <p className={styles.kicker}>
              <span className="live-dot" aria-hidden="true" /> Kubernetes runtime security
            </p>
            <h1 id="hero-heading" className={styles.heroTitle}>
              Twenty alerts. <span className={styles.signalLine}>One story.</span>
            </h1>
            <p className={styles.lede}>
              KubeShield watches what runs inside your containers, stays quiet while things are normal, and when something goes wrong, hands you one incident that
              explains itself.
            </p>
            <div className={styles.ctas}>
              <a href="#demo" className={styles.buttonSignal}>
                See the demo
              </a>
              <Link href="/login" className={styles.buttonOutline}>
                Sign in
              </Link>
            </div>
          </div>
          <figure className={styles.frame} aria-label={`${DEMO.detections.length} alerts on one pod become one incident scoring ${DEMO.score}`}>
            <p className={styles.frameHead}>
              {DEMO.namespace} · {DEMO.first} → {DEMO.last}
            </p>
            {HERO_TAGS.map((t, i) => (
              <span key={t} className={`${styles.tag} ${styles[`tag${i + 1}`]}`} aria-hidden="true">
                {t}
              </span>
            ))}
            <div className={styles.card} aria-hidden="true">
              <p className={styles.cardHead}>Incident · {DEMO.band}</p>
              <p className={styles.cardScore}>
                <span className={styles.cardNum}>{DEMO.score}</span>
                <span className={styles.cardFacts}>
                  {DEMO.detections.length} alerts · {DEMO.seconds} s
                </span>
              </p>
              <p className={styles.cardTitle}>{capitalise(DEMO.headline)}</p>
            </div>
          </figure>
        </section>

        <section id="how-it-works" className={styles.section} aria-labelledby="how-heading">
          <p className="marker">01 / How it works</p>
          <h2 id="how-heading" className={styles.sectionTitle}>
            From a raw event to a story a person can read.
          </h2>
          <ol className={styles.steps}>
            {STEPS.map((s, i) => (
              <li key={s.word} className={i === STEPS.length - 1 ? styles.stepLast : styles.step}>
                <p className={styles.stepWord}>{s.word}</p>
                <h3 className={styles.stepTitle}>{s.title}</h3>
                <p className={styles.stepText}>{s.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="demo" className={styles.section} aria-labelledby="demo-heading">
          <p className="marker">02 / Demo</p>
          <h2 id="demo-heading" className={`${styles.sectionTitle} ${styles.wide}`}>
            Watch one attack become one incident
          </h2>
          <p className={styles.sectionLede}>A simulated attack on a payments pod, step by step, using real KubeShield output.</p>
          <DemoTabs />
        </section>

        <footer className={styles.footer}>
          <span className={styles.footerName}>KubeShield</span>
          <span>An open learning project. Watch, judge, connect and explain are built, and so are responses that need a second person to approve them; real Falco is next.</span>
        </footer>
      </main>
    </>
  );
}
