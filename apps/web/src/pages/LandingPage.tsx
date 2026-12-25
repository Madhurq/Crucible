import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import Lenis from 'lenis'
import { navigate, prefersReducedMotion } from '../router'
import type { TestType } from '../api'
import { CrucibleRig } from '../components/landing/CrucibleRig'
import { ForgeShowcase } from '../components/landing/ForgeShowcase'
import { LiveBench } from '../components/landing/LiveBench'

gsap.registerPlugin(ScrollTrigger)

const GITHUB_URL = 'https://github.com/Madhurq/Crucible'
const THEME_KEY = 'crucible-theme'

type Theme = 'light' | 'dark'

function initialTheme(): Theme {
  try {
    return window.localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** Let Cmd/Ctrl/Shift+click and middle-click keep their native new-tab behavior. */
function isModifiedClick(e: MouseEvent<HTMLAnchorElement>) {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0
}

function workbenchClick(e: MouseEvent<HTMLAnchorElement>) {
  if (isModifiedClick(e)) return
  e.preventDefault()
  navigate('/workbench')
}

function Emblem({ className = 'h-8 w-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 40 40" fill="none" className={className} aria-hidden="true">
      <rect x="3" y="3" width="34" height="34" rx="8" stroke="rgba(245,158,11,0.55)" strokeWidth="1.4" />
      <path d="M11 17h18l-3.2 10.2a4 4 0 0 1-3.8 2.8h-4a4 4 0 0 1-3.8-2.8L11 17Z" fill="#18181b" stroke="currentColor" strokeWidth="1.3" />
      <ellipse cx="20" cy="17" rx="9" ry="2.4" fill="#0c0c0e" stroke="rgba(255,255,255,0.35)" />
      <ellipse cx="20" cy="17.4" rx="4.6" ry="1.2" fill="#f59e0b" />
      <rect x="18.2" y="6.5" width="3.6" height="8" rx="1" fill="#a1a1aa" />
      <rect x="18.2" y="12.8" width="3.6" height="2" fill="#f59e0b" />
    </svg>
  )
}

const SPEC_ROWS: Array<[string, string]> = [
  ['External APIs', '0'],
  ['Container control', 'Go orchestrator with the Moby SDK'],
  ['API server', 'Spring Boot 4.2 with gRPC'],
  ['Data store', 'PostgreSQL'],
  ['Per-run limits', 'Hard CPU and memory caps'],
  ['Teardown', 'Guaranteed on every exit path'],
]

const ENGINES_BENTO: Array<{ title: string; body: string; tags: string; foot: string; profile?: TestType }> = [
  {
    profile: 'SMOKE',
    title: 'Smoke assertions',
    body: 'Quick health and contract checks. Hurl requests run in a sealed container and fail the run on the first broken assertion.',
    tags: 'Hurl',
    foot: 'GET /health returns 200',
  },
  {
    profile: 'LOAD',
    title: 'Load and soak',
    body: 'Sustained virtual-user load for minutes or hours, streamed live while p95 and throughput are measured.',
    tags: 'k6',
    foot: 'Sustained load, measured live',
  },
  {
    profile: 'STRESS',
    title: 'Stress and spike',
    body: 'Ramp load until the service saturates, or spike without warning. The run records where latency breaks and whether the container is OOM-killed.',
    tags: 'k6',
    foot: 'Ceiling detected and reported',
  },
  {
    title: 'Throttling limits',
    body: 'Set hard CPU and memory limits per container and check that the service slows down predictably instead of collapsing.',
    tags: 'cgroups v2',
    foot: 'cpu.max and mem.max enforced',
  },
  {
    title: 'Custom test suites',
    body: 'Bring your own scripts and targets. Suites run from pinned container images with the same isolation as the built-in engines.',
    tags: 'Custom image',
    foot: 'Digest pinned per run',
  },
]

function CopyPill() {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const copy = async () => {
    try {
      await navigator.clipboard.writeText('docker compose up --build')
    } catch {
      /* clipboard unavailable — the command is on screen to copy manually */
    }
    setCopied(true)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 2000)
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="inline-flex items-center gap-4 rounded-md border border-zinc-300 bg-white px-4 py-2.5 font-mono text-sm text-zinc-900 transition-colors hover:border-zinc-400 dark:border-white/15 dark:bg-[#0c0c0e] dark:text-zinc-100 dark:hover:border-white/30"
      aria-live="polite"
    >
      <span>
        <span className="mr-2 text-amber-600 dark:text-amber-400">$</span>docker compose up --build
      </span>
      <span className="text-[13px] font-medium text-amber-700 dark:text-amber-400">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

const primaryCta =
  'inline-flex items-center rounded-md bg-amber-500 px-5 py-3 text-sm font-medium text-zinc-950 transition-colors hover:bg-amber-400'

export default function LandingPage() {
  const rootRef = useRef<HTMLDivElement>(null)
  const lenisRef = useRef<Lenis | null>(null)
  const [theme, setTheme] = useState<Theme>(() => initialTheme())
  const [benchProfile, setBenchProfile] = useState<TestType>('LOAD')

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_KEY, theme)
    } catch {
      /* storage unavailable — theme simply will not persist */
    }
    // Keep browser chrome (scrollbar, overscroll, theme-color) in sync.
    const dark = theme === 'dark'
    const root = document.documentElement
    root.style.colorScheme = theme
    root.style.setProperty('--page-bg', dark ? '#09090b' : '#ffffff')
    root.style.setProperty('--sb-track', dark ? '#09090b' : '#ffffff')
    root.style.setProperty('--sb-thumb', dark ? '#27272a' : '#d4d4d8')
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#09090b' : '#ffffff')
  }, [theme])

  // Restore neutral chrome defaults for the (always dark) workbench.
  useEffect(
    () => () => {
      const root = document.documentElement
      root.style.colorScheme = ''
      root.style.removeProperty('--page-bg')
      root.style.removeProperty('--sb-track')
      root.style.removeProperty('--sb-thumb')
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#09090b')
    },
    [],
  )

  // Lenis smooth scroll, wired into GSAP's ticker + ScrollTrigger.
  // Cleanup destroys Lenis and every ScrollTrigger (via useGSAP revert in
  // the showcase/rig), so entering /workbench never inherits a stuck
  // scroll lock.
  useEffect(() => {
    if (prefersReducedMotion()) return undefined
    const lenis = new Lenis({ lerp: 0.09, smoothWheel: true })
    lenisRef.current = lenis
    lenis.on('scroll', ScrollTrigger.update)
    const tick = (time: number) => lenis.raf(time * 1000)
    gsap.ticker.add(tick)
    gsap.ticker.lagSmoothing(0)
    return () => {
      gsap.ticker.remove(tick)
      lenis.destroy()
      lenisRef.current = null
    }
  }, [])

  const scrollTo = (hash: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (isModifiedClick(e)) return
    e.preventDefault()
    const target = document.querySelector(hash)
    if (!target) return
    if (lenisRef.current) lenisRef.current.scrollTo(target as HTMLElement, { offset: -64, duration: 1.2 })
    else target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  const tryInBench = (profile: TestType) => {
    setBenchProfile(profile)
    const target = document.querySelector('#bench')
    if (!target) return
    if (lenisRef.current) lenisRef.current.scrollTo(target as HTMLElement, { offset: -80, duration: 1.2 })
    else target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  const navLink =
    'text-sm text-zinc-600 transition-colors hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-50'
  const heading = 'text-zinc-950 dark:text-zinc-50'
  const body = 'text-zinc-600 dark:text-zinc-400'
  const hairline = 'border-zinc-200 dark:border-white/10'
  const toggleLabel = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'

  return (
    <div
      ref={rootRef}
      data-theme={theme}
      className={`${theme === 'dark' ? 'dark ' : ''}relative min-h-screen overflow-x-clip bg-white font-sans text-zinc-950 antialiased transition-colors duration-300 dark:bg-[#09090b] dark:text-zinc-50`}
    >
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[70] focus:rounded-md focus:bg-amber-500 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-zinc-950"
      >
        Skip to content
      </a>

      {/* ---------- Top bar ---------- */}
      <header className={`fixed inset-x-0 top-0 z-50 border-b bg-white/95 dark:bg-[#09090b]/95 ${hairline}`}>
        <nav className="mx-auto flex h-16 max-w-7xl items-center px-5 lg:pl-32 lg:pr-10" aria-label="Primary">
          <a href="#top" onClick={scrollTo('#top')} className="flex items-center gap-3">
            <Emblem className="h-7 w-7" />
            <span className="font-display text-[17px] font-semibold tracking-tight">Crucible</span>
          </a>
          <div className="ml-10 hidden items-center gap-7 md:flex">
            <a href="#architecture" onClick={scrollTo('#architecture')} className={navLink}>Architecture</a>
            <a href="#engines" onClick={scrollTo('#engines')} className={navLink}>Engines</a>
            <a href="#showcase" onClick={scrollTo('#showcase')} className={navLink}>Showcase</a>
            <a href="#stack" onClick={scrollTo('#stack')} className={navLink}>How it works</a>
          </div>
          <div className="ml-auto flex items-center gap-3 sm:gap-5">
            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              aria-label={toggleLabel}
              aria-pressed={theme === 'dark'}
              title={toggleLabel}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-md border transition-colors ${hairline} text-zinc-600 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white`}
            >
              {theme === 'dark' ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-[18px] w-[18px]" aria-hidden="true">
                  <circle cx="12" cy="12" r="4" />
                  <path strokeLinecap="round" d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5 5l1.4 1.4M17.6 17.6 19 19M19 5l-1.4 1.4M6.4 17.6 5 19" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-[18px] w-[18px]" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20 13.2A8.5 8.5 0 0 1 10.8 4 8.5 8.5 0 1 0 20 13.2Z" />
                </svg>
              )}
            </button>
            <a href={GITHUB_URL} target="_blank" rel="noreferrer" className={`${navLink} hidden sm:block`}>
              GitHub
            </a>
            <a
              href="/workbench"
              onClick={workbenchClick}
              className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-amber-400"
            >
              Open workbench
            </a>
          </div>
        </nav>
      </header>

      <main id="main" tabIndex={-1} className="outline-none">
        {/* ---------- Hero ---------- */}
        <section id="top" className="relative overflow-hidden">
          <img
            src="/images/stress-press.jpg"
            alt=""
            aria-hidden="true"
            width={1800}
            height={1013}
            fetchPriority="high"
            className="absolute inset-0 h-full w-full object-cover object-[72%_18%] opacity-55 dark:opacity-45"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-white via-white/80 to-white/15 dark:from-[#09090b] dark:via-[#09090b]/80 dark:to-[#09090b]/25" />
          <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-white to-transparent dark:from-[#09090b]" />
          <div className="blueprint-grid absolute inset-0 opacity-60 [mask-image:radial-gradient(ellipse_at_75%_40%,black,transparent_70%)]" />
          <div className="relative mx-auto grid w-full max-w-7xl items-center gap-16 px-5 pb-28 pt-40 lg:grid-cols-[1.05fr_0.95fr] lg:pl-32 lg:pr-10">
            <div>
              <h1 className={`font-display text-[clamp(2.75rem,6vw,4.75rem)] font-semibold leading-[1.02] tracking-[-0.015em] ${heading}`}>
                Break your code before production does
              </h1>
              <p className={`mt-6 max-w-xl text-[17px] leading-7 ${body}`}>
                Crucible is a local-first testing workbench. It runs smoke, load, stress, spike and soak tests in
                isolated Docker containers, streams the results live, and removes every container when the run ends.
              </p>
              <p className="mt-4 text-[15px] leading-6 text-zinc-500">
                No external APIs, no telemetry, no AI. It runs entirely on your machine.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <a href="/workbench" onClick={workbenchClick} className={primaryCta}>
                  Launch workbench
                </a>
                <a
                  href="#stack"
                  onClick={scrollTo('#stack')}
                  className="inline-flex items-center rounded-md border border-zinc-300 px-5 py-3 text-sm font-medium text-zinc-800 transition-colors hover:border-zinc-400 hover:bg-zinc-900/[0.03] dark:border-white/15 dark:text-zinc-200 dark:hover:border-white/35 dark:hover:bg-white/[0.03]"
                >
                  How it works
                </a>
              </div>
              <p className="mt-9 text-sm text-zinc-500">
                Go orchestrator, Spring Boot 4.2 with gRPC, PostgreSQL, Docker Engine.
              </p>
            </div>

            <div id="bench" className="relative scroll-mt-24">
              {/* Artifact cards layered over the bench, like scraps on a bench */}
              <div
                aria-hidden="true"
                className="absolute -right-3 -top-7 z-10 hidden w-56 rotate-2 rounded-lg border border-zinc-200 bg-white p-3 shadow-lg shadow-black/10 xl:block dark:border-white/10 dark:bg-[#111114]"
              >
                <p className="font-mono text-[9px] text-zinc-500">container</p>
                <p className="font-mono text-[12px] font-semibold text-zinc-900 dark:text-zinc-50">crucible-k6-8f2a</p>
                <p className="mt-1.5 font-mono text-[10px] leading-4 text-zinc-500 tabular-nums">
                  network crucible-iso
                  <br />
                  cpu.max=0.5 mem=512M
                  <br />
                  <span className="text-emerald-600 dark:text-emerald-400">status created</span>
                </p>
              </div>
              <div
                aria-hidden="true"
                className="absolute -bottom-7 -left-3 z-10 hidden w-52 -rotate-2 rounded-lg border border-zinc-200 bg-white p-3 shadow-lg shadow-black/10 xl:block dark:border-white/10 dark:bg-[#111114]"
              >
                <p className="font-mono text-[10px] font-semibold text-zinc-900 dark:text-zinc-50">[DEFER] teardown</p>
                <p className="mt-1 font-mono text-[10px] leading-4 text-zinc-500 tabular-nums">
                  removed in 42ms
                  <br />0 networks left behind
                </p>
              </div>
              <div aria-hidden="true" className="absolute -left-44 top-36 z-10 hidden -rotate-3 flex-col items-start xl:flex">
                <span className="font-hand text-[26px] leading-none text-amber-700 dark:text-amber-300">
                  it cleans up after itself
                </span>
                <svg viewBox="0 0 64 32" className="ml-16 mt-1 h-8 w-16 text-amber-700 dark:text-amber-300" fill="none" aria-hidden="true">
                  <path d="M4 4 C 20 26, 40 28, 56 20" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  <path d="M48 14 L57 20 L48 26" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <LiveBench profile={benchProfile} onProfileChange={setBenchProfile} />
            </div>
          </div>
        </section>

        {/* ---------- Architecture, as a spec table ---------- */}
        <section id="architecture" className={`scroll-mt-16 border-y bg-zinc-50 dark:bg-[#0c0c0e] ${hairline}`}>
          <div className="mx-auto max-w-7xl px-5 py-14 lg:pl-32 lg:pr-10">
            <h2 className={`font-display text-2xl font-semibold tracking-tight ${heading}`}>What you run it on</h2>
            <dl className="mt-8 grid gap-x-12 md:grid-cols-2">
              {SPEC_ROWS.map(([label, value]) => (
                <div key={label} className={`flex items-baseline justify-between gap-6 border-t py-4 ${hairline}`}>
                  <dt className="text-sm text-zinc-500">{label}</dt>
                  <dd className={`text-right text-sm font-medium tabular-nums ${heading}`}>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {/* ---------- Pinned forge showcase ---------- */}
        <div id="showcase" className="relative scroll-mt-16">
          <ForgeShowcase />
        </div>

        {/* Fixed side rig (left) — mounted after the showcase; it drives
            strikes across the whole page, mapped piecewise to scroll. */}
        <CrucibleRig />

        {/* ---------- Engines ---------- */}
        <section id="engines" className={`scroll-mt-16 border-b ${hairline}`}>
          <div className="mx-auto max-w-7xl px-5 py-24 lg:pl-32 lg:pr-10">
            <h2 className={`max-w-2xl font-display text-4xl font-semibold tracking-tight sm:text-[2.75rem] sm:leading-[1.1] ${heading}`}>
              Every test type, one pipeline
            </h2>
            <p className={`mt-5 max-w-2xl leading-7 ${body}`}>
              Each profile runs in its own container with the same isolation and teardown. Pick the engine, set the
              limits, and read the results as they stream in.
            </p>

            <div className={`mt-14 border-t ${hairline}`}>
              {ENGINES_BENTO.map((card) => (
                <article
                  key={card.title}
                  className={`grid gap-2 border-b px-2 py-7 transition-colors duration-200 hover:bg-zinc-900/[0.02] dark:hover:bg-white/[0.02] md:grid-cols-[230px_1fr_210px] md:gap-8 ${hairline}`}
                >
                  <h3 className={`font-display text-lg font-medium tracking-tight ${heading}`}>{card.title}</h3>
                  <p className={`max-w-xl text-[15px] leading-6 ${body}`}>{card.body}</p>
                  <div className="font-mono text-[11px] leading-5 tabular-nums md:text-right">
                    <p className="text-zinc-500 dark:text-zinc-400">{card.tags}</p>
                    <p className="text-zinc-500 dark:text-zinc-600">{card.foot}</p>
                    {card.profile && (
                      <button
                        type="button"
                        onClick={() => tryInBench(card.profile as TestType)}
                        className="mt-2 font-sans text-[12px] font-medium text-amber-700 underline decoration-amber-500/40 underline-offset-4 transition-colors hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200"
                      >
                        Try in bench
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
            <p className="mt-6 max-w-2xl text-sm leading-6 text-zinc-500">
              Two engines ship today: Hurl for smoke checks and k6 for load, stress, spike and soak. JMeter, Nuclei
              and Playwright adapters are planned, not included yet.
            </p>
          </div>
        </section>

        {/* ---------- How a run works ---------- */}
        <section id="stack" className="scroll-mt-16 bg-zinc-50 dark:bg-[#0c0c0e]">
          <div className="mx-auto max-w-7xl px-5 py-28 lg:pl-32 lg:pr-10">
            <h2 className={`font-display text-4xl font-semibold tracking-tight sm:text-[2.75rem] sm:leading-[1.1] ${heading}`}>
              How a run works
            </h2>

            <div className="mt-14 grid gap-10 md:grid-cols-3 md:gap-8">
              {[
                {
                  n: '01',
                  title: 'Set the target',
                  body: 'Point Crucible at a URL, a repository, or a container image. The target is recorded with the run, so the same test can be repeated exactly.',
                },
                {
                  n: '02',
                  title: 'Run it in isolation',
                  body: 'Crucible creates a separate Docker network and starts the test container with fixed CPU and memory limits. The load generator cannot take resources from the service under test.',
                },
                {
                  n: '03',
                  title: 'Read the results, then clean up',
                  body: 'Latency, throughput and container events stream into the workbench during the run. Afterwards, deferred teardown removes the containers and network, including after failures.',
                },
              ].map((step) => (
                <div key={step.n} className={`border-t pt-6 ${hairline}`}>
                  <p className="font-mono text-sm text-zinc-500 tabular-nums">{step.n}</p>
                  <h3 className={`mt-3 font-display text-xl font-medium tracking-tight ${heading}`}>{step.title}</h3>
                  <p className={`mt-3 max-w-sm text-[15px] leading-6 ${body}`}>{step.body}</p>
                </div>
              ))}
            </div>

            <p className="mt-16 max-w-3xl text-[15px] leading-7 text-zinc-500">
              Built with Go and the Moby SDK, Spring Boot 4.2 and gRPC, PostgreSQL, and Docker. Engines today are k6
              and Hurl.
            </p>
          </div>
        </section>

        {/* ---------- Closing ---------- */}
        <section className={`border-t ${hairline}`}>
          <div className="mx-auto max-w-7xl px-5 py-24 lg:pl-32 lg:pr-10">
            <div className="max-w-3xl">
              <h2 className={`font-display text-[clamp(2.4rem,6vw,4.25rem)] font-semibold leading-[1.05] tracking-[-0.015em] ${heading}`}>
                One command. Zero mercy.
              </h2>
              <p className={`mt-5 max-w-xl leading-7 ${body}`}>
                Start the whole workbench locally and test your service the way production will — deliberately, and on
                your own machine.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-4">
                <CopyPill />
                <a href="/workbench" onClick={workbenchClick} className={primaryCta}>
                  Open live workbench
                </a>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* ---------- Footer ---------- */}
      <footer className={`border-t bg-white dark:bg-[#09090b] ${hairline}`}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-4 px-5 py-8 lg:pl-32 lg:pr-10">
          <span className="flex items-center gap-2.5">
            <Emblem className="h-6 w-6" />
            <span className="font-display text-sm font-semibold">Crucible</span>
          </span>
          <span className="text-[13px] text-zinc-500">© {new Date().getFullYear()}. Local-first testing workbench.</span>
          <nav className="ml-auto flex items-center gap-6 text-sm text-zinc-500" aria-label="Footer">
            <a href="#architecture" onClick={scrollTo('#architecture')} className="transition-colors hover:text-zinc-950 dark:hover:text-zinc-200">Architecture</a>
            <a href="#engines" onClick={scrollTo('#engines')} className="transition-colors hover:text-zinc-950 dark:hover:text-zinc-200">Engines</a>
            <a href="/workbench" onClick={workbenchClick} className="transition-colors hover:text-zinc-950 dark:hover:text-zinc-200">Workbench</a>
            <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-zinc-950 dark:hover:text-zinc-200">GitHub</a>
          </nav>
        </div>
      </footer>
    </div>
  )
}
