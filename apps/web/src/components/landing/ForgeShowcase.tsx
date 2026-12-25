import { useEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { useGSAP } from '@gsap/react'
import { prefersReducedMotion } from '../../router'

gsap.registerPlugin(ScrollTrigger, useGSAP)

interface Chapter {
  id: string
  index: string
  code: string
  verb: string
  title: string
  body: string
  points: string[]
  image: string
  width: number
  height: number
  alt: string
  badges: string[]
}

const CHAPTERS: Chapter[] = [
  {
    id: 'isolate',
    index: '01',
    code: 'Isolate',
    verb: 'Ephemeral Container Isolation',
    title: 'Load runners never starve your target.',
    body: 'Every run gets its own Docker bridge network and disposable namespace. The k6 or Hurl worker lives in a sealed pod, so your application gets the full machine — not whatever CPU the load generator forgot to leave behind.',
    points: ['Isolated bridge network per run', 'Ephemeral pods, created on demand', 'Zero port collisions on the host'],
    image: '/images/isolation-pods.jpg',
    width: 2200,
    height: 1238,
    alt: 'Sealed industrial isolation pods linked by glowing amber conduits',
    badges: ['bridge: crucible-iso-7c1', 'netns: ephemeral'],
  },
  {
    id: 'pressurize',
    index: '02',
    code: 'Pressurize',
    verb: 'Hardware Throttling & Extreme Stress',
    title: 'Cap it. Spike it. Watch it crack.',
    body: 'cgroups pin CPU and RAM per container. Push load until the real bottleneck gives way — latency cliffs, saturation, OOMKill. Crucible detects the kill, records the exact ceiling, and fails the run honestly instead of faking a pass.',
    points: ['cgroups CPU / RAM caps', 'OOMKill + exit-code detection', 'Stress, spike & soak profiles'],
    image: '/images/stress-press.jpg',
    width: 2200,
    height: 1238,
    alt: 'Industrial hydraulic press bearing down on a glowing amber circuit core',
    badges: ['cgroup.cpu.max = 50000', 'OOMKill → FAIL'],
  },
  {
    id: 'multi-engine',
    index: '03',
    code: 'Multi-engine',
    verb: 'Two engines, one pipeline',
    title: 'Two engines. One pipeline.',
    body: 'Smoke checks and load tests run through the same pipeline. Pick a cartridge, set the profile, and Crucible provisions the right container image. Nothing is installed on, or leaked into, your host.',
    points: ['Container-per-engine execution', 'Identical teardown for every profile', 'Results normalised into one stream'],
    image: '/images/hero-lab.jpg',
    width: 2400,
    height: 1347,
    alt: 'Dark server racks with amber and green cabling in a hardware lab',
    badges: ['2 engines loaded', 'image pinned by digest'],
  },
  {
    id: 'telemetry',
    index: '04',
    code: 'Telemetry',
    verb: 'Deterministic Live Telemetry',
    title: 'Every millisecond, streamed live.',
    body: 'p95 / p99 latency, throughput and container events stream into the workbench as the run happens — never scraped after the fact. When the run ends, guaranteed defer teardown removes every container and network. Deterministically. Every time.',
    points: ['Live p95 / p99 + RPS stream', 'Container lifecycle event log', 'Guaranteed defer teardown'],
    image: '/images/control-room-dark.jpg',
    width: 2400,
    height: 1800,
    alt: 'Dim industrial control room console with gauges and monitors',
    badges: ['stream: live', 'teardown: deferred'],
  },
] as Chapter[]

const ENGINES = ['Hurl [SMOKE]', 'k6 [LOAD / STRESS / SPIKE / SOAK]'] as const

function TelemetryHud() {
  const [p95, setP95] = useState(84)
  const [rps, setRps] = useState(1248)

  useEffect(() => {
    if (prefersReducedMotion()) return undefined
    const id = window.setInterval(() => {
      setP95((v) => Math.max(41, Math.min(162, v + Math.round((Math.random() - 0.48) * 18))))
      setRps((v) => Math.max(860, Math.min(1780, v + Math.round((Math.random() - 0.5) * 90))))
    }, 1400)
    return () => window.clearInterval(id)
  }, [])

  return (
    <div className="pointer-events-none absolute bottom-4 left-4 max-w-[280px] rounded-lg border border-white/10 bg-[#0c0c0e]/90 p-3 font-mono text-[10px] leading-5 text-zinc-300 tabular-nums sm:bottom-5 sm:left-5">
      <div className="mb-1 flex items-center justify-between gap-6">
        <span className="text-amber-300">Example telemetry</span>
        <span className="text-zinc-500">Example data</span>
      </div>
      <p>
        p95 <span className="text-zinc-50">{p95}ms</span> · p99 <span className="text-zinc-50">{p95 + 38}ms</span> · RPS{' '}
        <span className="text-zinc-50">{rps.toLocaleString()}</span>
      </p>
      <p className="text-zinc-500">[DEFER] container crucible-k6-8f2a removed in 42ms</p>
    </div>
  )
}

function EngineChips() {
  const [active, setActive] = useState(1)
  return (
    <div className="absolute bottom-4 left-1/2 flex w-max max-w-[92%] -translate-x-1/2 flex-wrap justify-center gap-1.5 sm:bottom-5">
      {ENGINES.map((engine, i) => (
        <button
          key={engine}
          type="button"
          aria-pressed={active === i}
          onClick={() => setActive(i)}
          className={`pointer-events-auto rounded-md border px-2.5 py-1.5 font-mono text-[10px] transition-colors ${
            active === i
              ? 'border-amber-400/60 bg-[#0c0c0e] text-amber-200'
              : 'border-white/15 bg-[#0c0c0e]/85 text-zinc-300 hover:border-white/35 hover:text-zinc-50'
          }`}
        >
          {engine}
        </button>
      ))}
    </div>
  )
}

function HudCorners() {
  const base = 'pointer-events-none absolute h-5 w-5 border-amber-400/70'
  return (
    <>
      <span className={`${base} left-3 top-3 border-l-2 border-t-2`} />
      <span className={`${base} right-3 top-3 border-r-2 border-t-2`} />
      <span className={`${base} bottom-3 left-3 border-b-2 border-l-2`} />
      <span className={`${base} bottom-3 right-3 border-b-2 border-r-2`} />
    </>
  )
}

/**
 * Signature interaction #2 — pinned scroll-swapping showcase.
 * GSAP pins this section for +=300% of scroll; the four chapters crossfade
 * in sync with the side Crucible strikes (same trigger / start / end).
 * With prefers-reduced-motion it gracefully degrades to a static stack.
 */
export function ForgeShowcase() {
  const sectionRef = useRef<HTMLElement>(null)
  const counterRef = useRef<HTMLSpanElement>(null)
  const [reduced] = useState(() => prefersReducedMotion())

  useGSAP(
    () => {
      if (reduced) return
      const root = sectionRef.current
      if (!root) return
      const panels = gsap.utils.toArray<HTMLElement>('.forge-panel', root)
      const steps = gsap.utils.toArray<HTMLElement>('.forge-step', root)
      if (!panels.length || !steps.length) return

      gsap.set(panels, { autoAlpha: 0 })
      gsap.set(panels[0], { autoAlpha: 1 })
      gsap.set(steps, { autoAlpha: 0, y: 14 })
      gsap.set(steps[0], { autoAlpha: 1, y: 0 })

      const tl = gsap.timeline({
        defaults: { ease: 'none' },
        scrollTrigger: {
          trigger: root,
          start: 'top top',
          end: '+=300%',
          pin: true,
          scrub: 0.55,
          invalidateOnRefresh: true,
          onUpdate: (self) => {
            const idx = Math.min(3, Math.floor(self.progress * 4))
            if (counterRef.current) {
              counterRef.current.textContent = `Chapter ${idx + 1} of 4: ${CHAPTERS[idx].code}`
            }
            // Single source of truth for the side CrucibleRig: both read the
            // same scrubbed progress, so strikes land exactly on chapters.
            window.dispatchEvent(
              new CustomEvent<number>('crucible:forge-progress', { detail: self.progress }),
            )
          },
          onRefresh: (self) => {
            window.dispatchEvent(
              new CustomEvent<number>('crucible:forge-progress', { detail: self.progress }),
            )
          },
        },
      })

      panels.forEach((panel, i) => {
        const img = panel.querySelector('img')
        if (img) tl.fromTo(img, { scale: 1.08 }, { scale: 1, duration: 1, ease: 'none' }, i)
        if (i > 0) {
          tl.fromTo(panel, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.3, ease: 'power1.inOut' }, i)
          tl.to(panels[i - 1], { autoAlpha: 0, duration: 0.3, ease: 'power1.inOut' }, i)
        }
        if (i > 0) {
          tl.fromTo(
            steps[i],
            { autoAlpha: 0, y: 14 },
            { autoAlpha: 1, y: 0, duration: 0.3, ease: 'power1.out' },
            i,
          )
          tl.to(steps[i - 1], { autoAlpha: 0, y: -10, duration: 0.3, ease: 'power1.in' }, i)
        }
      })
    },
    { scope: sectionRef, dependencies: [reduced] },
  )

  if (reduced) {
    return (
      <section id="forge-showcase" className="relative mx-auto w-full max-w-7xl px-5 py-24 lg:pl-32 lg:pr-10">
        <div className="space-y-16">
          {CHAPTERS.map((c) => (
            <article key={c.id} className="grid items-center gap-6 lg:grid-cols-2">
              <div className="relative overflow-hidden rounded-lg border border-zinc-200 dark:border-white/10">
                <img src={c.image} alt={c.alt} width={c.width} height={c.height} className="h-72 w-full object-cover" loading="lazy" />
                <HudCorners />
              </div>
              <div>
                <p className="font-mono text-xs text-amber-700 dark:text-amber-300">
                  Chapter {c.index}: {c.code}. {c.verb}
                </p>
                <h3 className="mt-3 font-display text-3xl font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">{c.title}</h3>
                <p className="mt-3 leading-7 text-zinc-600 dark:text-zinc-400">{c.body}</p>
              </div>
            </article>
          ))}
        </div>
      </section>
    )
  }

  return (
    <section id="forge-showcase" ref={sectionRef} className="relative overflow-hidden">
      <div className="flex min-h-svh flex-col justify-center px-5 py-24 lg:pl-32 lg:pr-10">
        <div className="mx-auto w-full max-w-7xl">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 className="font-display text-3xl font-semibold tracking-tight text-zinc-950 dark:text-zinc-50 sm:text-4xl">
              Four chapters. One strike each.
            </h2>
            <span ref={counterRef} className="font-mono text-xs text-zinc-500 tabular-nums">
              Chapter 1 of 4: Isolate
            </span>
          </div>

          <div className="mt-8 grid items-center gap-8 lg:grid-cols-[minmax(300px,420px)_1fr]">
            {/* Narrative steps */}
            <div className="relative h-64 sm:h-56 lg:h-[380px]">
              {CHAPTERS.map((c, i) => (
                <article
                  key={c.id}
                  className="forge-step absolute inset-x-0 top-0"
                  style={i > 0 ? { opacity: 0 } : undefined}
                >
                  <p className="font-mono text-[11px] text-amber-700 dark:text-amber-300">
                    Chapter {c.index}: {c.code}
                  </p>
                  <h3 className="mt-2 font-display text-xl font-semibold tracking-tight text-zinc-950 dark:text-zinc-50 sm:text-2xl lg:text-[28px] lg:leading-tight">
                    {c.title}
                  </h3>
                  <p className="mt-2 block text-[13px] leading-5 text-zinc-600 dark:text-zinc-400 sm:text-sm sm:leading-6 lg:mt-3 lg:leading-7">{c.body}</p>
                  <ul className="mt-3 hidden space-y-1.5 lg:block">
                    {c.points.map((p) => (
                      <li key={p} className="flex items-center gap-2 font-mono text-[11px] text-zinc-500 dark:text-zinc-500">
                        <span className="h-1 w-1 bg-amber-400" /> {p}
                      </li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>

            {/* Instrument-monitor viewport */}
            <div className="relative h-[42svh] overflow-hidden rounded-lg border border-zinc-200 bg-[#0c0c0e] dark:border-white/10 lg:h-[62svh]">
              {CHAPTERS.map((c, i) => (
                <div key={c.id} className="forge-panel absolute inset-0" style={i > 0 ? { opacity: 0 } : undefined}>
                  <img
                    src={c.image}
                    alt={c.alt}
                    width={c.width}
                    height={c.height}
                    fetchPriority={i === 0 ? 'high' : 'auto'}
                    className="h-full w-full object-cover"
                    loading={i === 0 ? 'eager' : 'lazy'}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-black/20" />
                  <HudCorners />
                  <div className="absolute right-4 top-4 flex flex-wrap justify-end gap-1.5 font-mono text-[9px] sm:right-5 sm:top-5">
                    {c.badges.map((b) => (
                      <span key={b} className="rounded border border-white/15 bg-[#0c0c0e]/85 px-2 py-1 text-zinc-200">
                        {b}
                      </span>
                    ))}
                  </div>
                  {c.id === 'multi-engine' && <EngineChips />}
                  {c.id === 'telemetry' && <TelemetryHud />}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
