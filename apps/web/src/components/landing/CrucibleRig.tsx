import { useEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { useGSAP } from '@gsap/react'
import { prefersReducedMotion } from '../../router'

gsap.registerPlugin(ScrollTrigger, useGSAP)

/**
 * Total strike cycles across the whole landing page, mapped piecewise to
 * scroll below: 2 approaching the showcase, 4 synced to its chapters,
 * 6 through the remaining sections.
 */
const TOTAL_CYCLES = 12
const CYCLES_BEFORE_SHOWCASE = 2
const CYCLES_IN_SHOWCASE = 4

const CHAPTER_LABELS = ['Isolate', 'Pressurize', 'Multi-engine', 'Telemetry'] as const

const TICKS = Array.from({ length: 17 }, (_, i) => 34 + i * 11)

const SPARKS: Array<[number, number, number]> = [
  [-26, -14, 9], [-18, -22, 7], [-6, -27, 8], [8, -26, 7], [19, -21, 9], [27, -12, 8],
  [-30, -3, 7], [31, -2, 7], [-12, -18, 5], [14, -16, 5], [-22, -26, 6], [23, -25, 6],
]

type Segment = 'slam' | 'grind' | 'lift'

interface AudioEngine {
  ctx: AudioContext
  master: GainNode
  noise: AudioBuffer
  grind: { src: AudioBufferSourceNode; gain: GainNode } | null
  lastAt: number
}

/** Synthesized impact clang: low thud + inharmonic metal partials + noise hit. */
function playStrike(engine: AudioEngine, intensity = 1) {
  const { ctx, master, noise } = engine
  const now = ctx.currentTime

  const thud = ctx.createOscillator()
  const thudGain = ctx.createGain()
  thud.type = 'sine'
  thud.frequency.setValueAtTime(112, now)
  thud.frequency.exponentialRampToValueAtTime(41, now + 0.18)
  thudGain.gain.setValueAtTime(0.5 * intensity, now)
  thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.26)
  thud.connect(thudGain).connect(master)
  thud.start(now)
  thud.stop(now + 0.3)

  ;[196, 523, 1244, 2093, 3460].forEach((freq, i) => {
    const osc = ctx.createOscillator()
    const g = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = freq * (1 + (i % 2 === 0 ? 0.0015 : -0.0012))
    const peak = (0.2 / (i + 1)) * intensity
    const dur = 0.34 - i * 0.05
    g.gain.setValueAtTime(peak, now)
    g.gain.exponentialRampToValueAtTime(0.001, now + dur)
    osc.connect(g).connect(master)
    osc.start(now)
    osc.stop(now + dur + 0.05)
  })

  const hit = ctx.createBufferSource()
  hit.buffer = noise
  const hp = ctx.createBiquadFilter()
  hp.type = 'highpass'
  hp.frequency.value = 1800
  const hitGain = ctx.createGain()
  hitGain.gain.setValueAtTime(0.22 * intensity, now)
  hitGain.gain.exponentialRampToValueAtTime(0.001, now + 0.12)
  hit.connect(hp).connect(hitGain).connect(master)
  hit.start(now, Math.random() * 0.4)
  hit.stop(now + 0.14)
}

/** Soft rising whoosh as the pestle lifts out of the bowl. */
function playLift(engine: AudioEngine) {
  const { ctx, master, noise } = engine
  const now = ctx.currentTime
  const src = ctx.createBufferSource()
  src.buffer = noise
  src.playbackRate.value = 0.7
  const lp = ctx.createBiquadFilter()
  lp.type = 'lowpass'
  lp.frequency.setValueAtTime(340, now)
  lp.frequency.exponentialRampToValueAtTime(1800, now + 0.38)
  const g = ctx.createGain()
  g.gain.setValueAtTime(0.001, now)
  g.gain.exponentialRampToValueAtTime(0.13, now + 0.16)
  g.gain.exponentialRampToValueAtTime(0.001, now + 0.44)
  src.connect(lp).connect(g).connect(master)
  src.start(now, Math.random() * 0.4)
  src.stop(now + 0.48)
}

/** Looping band-passed noise for the grind, gain driven by scroll progress. */
function grindStart(engine: AudioEngine) {
  if (engine.grind) return
  const { ctx, master, noise } = engine
  const src = ctx.createBufferSource()
  src.buffer = noise
  src.loop = true
  const bp = ctx.createBiquadFilter()
  bp.type = 'bandpass'
  bp.frequency.value = 540
  bp.Q.value = 0.7
  const gain = ctx.createGain()
  gain.gain.value = 0
  src.connect(bp).connect(gain).connect(master)
  src.start()
  gain.gain.setTargetAtTime(0.14, ctx.currentTime, 0.05)
  engine.grind = { src, gain }
}

function grindStop(engine: AudioEngine) {
  const grind = engine.grind
  if (!grind) return
  engine.grind = null
  const now = engine.ctx.currentTime
  grind.gain.gain.setTargetAtTime(0, now, 0.03)
  try {
    grind.src.stop(now + 0.16)
  } catch {
    /* already stopped */
  }
}

function createAudioEngine(): AudioEngine | null {
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  const ctx = new Ctor()
  const master = ctx.createGain()
  master.gain.value = 0.9
  const comp = ctx.createDynamicsCompressor()
  comp.threshold.value = -18
  comp.ratio.value = 6
  master.connect(comp).connect(ctx.destination)
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
  const data = noise.getChannelData(0)
  for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1
  return { ctx, master, noise, grind: null, lastAt: 0 }
}

/**
 * Signature interaction #1 — scroll-driven side crucible (left edge).
 *
 * A fixed precision rig themed per color mode (white instrument in light
 * mode, graphite in dark — colors come from CSS variables on .rig-theme).
 * It has NO idle animation: pestle, sparks, ghost trail, dust, embers,
 * heat waves and aura only move while scrolling, across the whole page
 * (12 cycles; middle 4 locked to the showcase chapters). Per cycle:
 * slam down (0–35%), grind at bottom dead centre with bowl recoil, glow
 * flare and spark burst (35–60%), lift back up (60–100%).
 *
 * Sound is synthesized with WebAudio (impact clang on entering the
 * grind, looping grind noise while grinding, lift whoosh) and only
 * starts after a user gesture; a toggle mutes it, and everything is
 * torn down on unmount so the workbench stays silent.
 */
export function CrucibleRig() {
  const rootRef = useRef<HTMLDivElement>(null)
  const chapterRef = useRef<HTMLSpanElement>(null)
  const pctRef = useRef<HTMLSpanElement>(null)
  const timelineRef = useRef<gsap.core.Timeline | null>(null)
  const audioRef = useRef<AudioEngine | null>(null)
  const phaseRef = useRef<{ cycle: number; segment: Segment }>({ cycle: -1, segment: 'lift' })
  const soundOnRef = useRef(true)
  const [reduced] = useState(() => prefersReducedMotion())
  const [soundOn, setSoundOn] = useState(true)

  useGSAP(
    () => {
      if (reduced) return
      const root = rootRef.current
      if (!root) return

      const q = (sel: string) => root.querySelector(sel)
      const pestle = q('#crucible-pestle')
      const bowl = q('#crucible-bowl')
      const glow = q('#crucible-glow')
      const sparks = q('#crucible-sparks')
      const ring = q('#crucible-ring')
      const ghost = q('#crucible-ghost')
      const dust = q('#crucible-dust')
      const embers = q('#crucible-embers')
      const heat = q('#crucible-heat')
      const aura = q('#crucible-aura')
      if (!pestle || !bowl || !glow || !sparks || !ring) return

      gsap.set(pestle, { y: 0, x: 0, rotation: 0, transformOrigin: '50% 88%' })
      gsap.set(bowl, { y: 0 })
      gsap.set(glow, { scale: 1, opacity: 0.8, transformOrigin: '50% 50%' })
      gsap.set(sparks, { autoAlpha: 0, scale: 0.6, transformOrigin: '50% 50%' })
      gsap.set(ring, { autoAlpha: 0, scale: 0.5, transformOrigin: '50% 50%' })
      if (ghost) gsap.set(ghost, { autoAlpha: 0 })
      if (dust) gsap.set(dust, { autoAlpha: 0, scale: 0.6, transformOrigin: '50% 50%' })
      if (embers) gsap.set(embers, { autoAlpha: 0, y: 0 })
      if (heat) gsap.set(heat, { autoAlpha: 0, y: 0 })
      if (aura) gsap.set(aura, { autoAlpha: 0.25, scale: 0.85, transformOrigin: '50% 50%' })

      // Paused timeline, seeked from whole-page scroll progress (below).
      const tl = gsap.timeline({ defaults: { ease: 'none' }, paused: true })
      timelineRef.current = tl

      for (let k = 0; k < TOTAL_CYCLES; k += 1) {
        const s = k // each cycle occupies exactly 1 timeline unit
        // Ghost trail while accelerating downward (0%–35%)
        if (ghost) {
          tl.fromTo(ghost, { autoAlpha: 0 }, { autoAlpha: 0.55, duration: 0.16, ease: 'power1.out' }, s)
          tl.to(ghost, { autoAlpha: 0, duration: 0.19, ease: 'power1.in' }, s + 0.16)
        }
        // Phase A — slam down into the bowl (0%–35%)
        tl.to(pestle, { y: 64, duration: 0.35, ease: 'power2.in' }, s)
        // Phase B — THE GRIND (35%–60%): rotation -7 -> +7 -> 0, x -3 -> +3 -> 0
        tl.to(pestle, { rotation: -7, x: -3, duration: 0.09, ease: 'power1.inOut' }, s + 0.35)
        tl.to(pestle, { rotation: 7, x: 3, duration: 0.08, ease: 'power1.inOut' }, s + 0.44)
        tl.to(pestle, { rotation: 0, x: 0, duration: 0.08, ease: 'power1.inOut' }, s + 0.52)
        // Bowl recoil (2px), glow flare, spark burst + impact ring
        tl.to(bowl, { y: 2, duration: 0.09, ease: 'power2.out' }, s + 0.35)
        tl.to(bowl, { y: 0, duration: 0.16, ease: 'power2.inOut' }, s + 0.44)
        tl.to(glow, { scale: 1.9, opacity: 1, duration: 0.12, ease: 'power2.out' }, s + 0.35)
        tl.to(glow, { scale: 1, opacity: 0.8, duration: 0.25, ease: 'power1.inOut' }, s + 0.47)
        tl.fromTo(
          sparks,
          { autoAlpha: 0, scale: 0.6 },
          { autoAlpha: 1, scale: 1.25, duration: 0.13, ease: 'power2.out' },
          s + 0.35,
        )
        tl.to(sparks, { autoAlpha: 0, scale: 1.5, duration: 0.12, ease: 'power1.in' }, s + 0.48)
        tl.fromTo(
          ring,
          { autoAlpha: 0.9, scale: 0.5 },
          { autoAlpha: 0, scale: 1.6, duration: 0.25, ease: 'power1.out' },
          s + 0.35,
        )
        // Dust puff, falling embers, heat waves and panel aura during the grind
        if (dust) {
          tl.fromTo(
            dust,
            { autoAlpha: 0, scale: 0.6 },
            { autoAlpha: 0.55, scale: 1.5, duration: 0.18, ease: 'power1.out' },
            s + 0.35,
          )
          tl.to(dust, { autoAlpha: 0, scale: 1.9, duration: 0.12, ease: 'power1.out' }, s + 0.5)
        }
        if (embers) {
          tl.fromTo(
            embers,
            { autoAlpha: 0, y: 0 },
            { autoAlpha: 1, y: 20, duration: 0.16, ease: 'power1.out' },
            s + 0.38,
          )
          tl.to(embers, { autoAlpha: 0, y: 30, duration: 0.1, ease: 'power1.in' }, s + 0.54)
        }
        if (heat) {
          tl.fromTo(heat, { autoAlpha: 0, y: 2 }, { autoAlpha: 0.8, y: -3, duration: 0.12 }, s + 0.36)
          tl.to(heat, { autoAlpha: 0, y: -7, duration: 0.16, ease: 'power1.out' }, s + 0.48)
        }
        if (aura) {
          tl.fromTo(
            aura,
            { autoAlpha: 0.25, scale: 0.85 },
            { autoAlpha: 0.65, scale: 1.25, duration: 0.14, ease: 'power2.out' },
            s + 0.35,
          )
          tl.to(aura, { autoAlpha: 0.25, scale: 1, duration: 0.3, ease: 'power1.inOut' }, s + 0.49)
        }
        // Phase C — keep scrolling: lift back to ready height (60%–100%)
        tl.to(pestle, { y: 0, duration: 0.4, ease: 'power2.out' }, s + 0.6)
      }
    },
    { scope: rootRef, dependencies: [reduced] },
  )

  // Audio unlock: browsers require a gesture before AudioContext can run.
  useEffect(() => {
    if (reduced) return undefined
    const unlock = () => {
      if (!audioRef.current) {
        if (!soundOnRef.current) return
        audioRef.current = createAudioEngine()
      }
      const engine = audioRef.current
      if (engine && engine.ctx.state === 'suspended' && soundOnRef.current) {
        void engine.ctx.resume()
      }
    }
    window.addEventListener('pointerdown', unlock)
    window.addEventListener('keydown', unlock)
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
      const engine = audioRef.current
      audioRef.current = null
      if (engine) {
        grindStop(engine)
        void engine.ctx.close().catch(() => undefined)
      }
    }
  }, [reduced])

  const toggleSound = () => {
    const next = !soundOn
    setSoundOn(next)
    soundOnRef.current = next
    const engine = audioRef.current
    if (!engine) return
    if (next) {
      engine.master.gain.setTargetAtTime(0.9, engine.ctx.currentTime, 0.03)
      void engine.ctx.resume()
    } else {
      grindStop(engine)
      engine.master.gain.setTargetAtTime(0, engine.ctx.currentTime, 0.02)
    }
  }

  // Drive the paused strike timeline (and SFX phases) from whole-page
  // scroll progress, mapped piecewise so strikes stay locked to the
  // showcase chapters while the rig keeps cycling everywhere else.
  useEffect(() => {
    if (reduced) return undefined

    const measure = () => {
      const doc = document.documentElement
      const total = Math.max(1, doc.scrollHeight - window.innerHeight)
      const section = document.querySelector('#forge-showcase')
      const spacer = (section?.closest('.pin-spacer') ?? section) as HTMLElement | null
      let pinStart = total * 0.25
      let pinDistance = window.innerHeight * 3
      if (section && spacer) {
        pinStart = spacer.getBoundingClientRect().top + window.scrollY
        pinDistance = Math.max(1, spacer.offsetHeight - (section as HTMLElement).offsetHeight)
      }
      return { total, pinStart, pinDistance, pinEnd: pinStart + pinDistance }
    }

    let m = measure()

    const applyAudio = (cycles: number) => {
      const engine = audioRef.current
      if (!engine || !soundOnRef.current || engine.ctx.state !== 'running') return
      const cycle = Math.floor(cycles)
      const frac = cycles - cycle
      const segment: Segment = frac < 0.35 ? 'slam' : frac < 0.6 ? 'grind' : 'lift'
      const prev = phaseRef.current
      const entered = segment !== prev.segment || cycle !== prev.cycle
      if (entered) {
        const now = performance.now()
        if (segment === 'grind') {
          if (now - engine.lastAt > 140) {
            playStrike(engine, 0.95)
            engine.lastAt = now
          }
          grindStart(engine)
        } else if (segment === 'lift') {
          grindStop(engine)
          if (now - engine.lastAt > 140) {
            playLift(engine)
            engine.lastAt = now
          }
        } else {
          grindStop(engine)
        }
        phaseRef.current = { cycle, segment }
      }
      if (segment === 'grind' && engine.grind) {
        const level = Math.sin(((frac - 0.35) / 0.25) * Math.PI)
        engine.grind.gain.gain.setTargetAtTime(0.16 * Math.max(0.15, level), engine.ctx.currentTime, 0.05)
      }
    }

    const apply = () => {
      const y = window.scrollY
      const { total, pinStart, pinDistance, pinEnd } = m
      const afterCycles = TOTAL_CYCLES - CYCLES_BEFORE_SHOWCASE - CYCLES_IN_SHOWCASE
      let cycles: number
      let label = 'Crucible rig'
      if (y <= pinStart) {
        cycles = (y / Math.max(1, pinStart)) * CYCLES_BEFORE_SHOWCASE
      } else if (y <= pinEnd) {
        const local = (y - pinStart) / pinDistance
        cycles = CYCLES_BEFORE_SHOWCASE + local * CYCLES_IN_SHOWCASE
        label = CHAPTER_LABELS[Math.min(3, Math.floor(local * 4))]
      } else {
        cycles =
          CYCLES_BEFORE_SHOWCASE +
          CYCLES_IN_SHOWCASE +
          ((y - pinEnd) / Math.max(1, total - pinEnd)) * afterCycles
      }
      timelineRef.current?.progress(Math.min(1, Math.max(0, cycles / TOTAL_CYCLES)))
      if (chapterRef.current) chapterRef.current.textContent = label
      if (pctRef.current) {
        pctRef.current.textContent = `${String(Math.round((y / total) * 100)).padStart(3, '0')}%`
      }
      applyAudio(Math.min(cycles, TOTAL_CYCLES - 0.001))
    }

    const onResize = () => {
      m = measure()
      apply()
    }

    window.addEventListener('scroll', apply, { passive: true })
    window.addEventListener('resize', onResize)
    window.addEventListener('load', onResize)
    void document.fonts?.ready.then(onResize)
    apply()
    return () => {
      window.removeEventListener('scroll', apply)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('load', onResize)
    }
  }, [reduced])

  return (
    <>
      {/* Full-height instrument rail the panel rides on, so the left
          gutter reads as a designed track rather than empty space. */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed bottom-0 left-[84px] top-0 z-30 hidden w-px bg-zinc-200 dark:bg-white/10 lg:block"
      >
        {[6, 18, 30, 42, 54, 66, 78, 90].map((top, i) => (
          <span
            key={top}
            className={`absolute left-0 h-px bg-zinc-300 dark:bg-zinc-600 ${i % 2 === 0 ? 'w-3' : 'w-2'}`}
            style={{ top: `${top}%` }}
          />
        ))}
      </div>
      <div
        ref={rootRef}
      className="rig-theme pointer-events-none fixed left-4 top-1/2 z-40 hidden -translate-y-1/2 flex-col items-center rounded-lg border border-zinc-200 bg-white px-2 pb-2 pt-3 dark:border-white/10 dark:bg-[#0c0c0e] lg:flex"
    >
      <div
        id="crucible-aura"
        className="pointer-events-none absolute h-44 w-44 rounded-full opacity-25"
        style={{
          left: 'calc(50% - 88px)',
          top: 'calc(62% - 88px)',
          background: 'radial-gradient(circle, rgba(245,158,11,0.4), transparent 65%)',
        }}
      />
      <div className="relative mb-2 flex w-[118px] flex-col items-center gap-0.5 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
        <span ref={chapterRef} className="text-amber-700 dark:text-amber-300/90">
          Crucible rig
        </span>
        <span ref={pctRef} className="text-zinc-400 dark:text-zinc-500">
          000%
        </span>
      </div>

      <svg viewBox="0 0 120 300" className="relative h-[300px] w-[118px]" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="rig-steel" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" style={{ stopColor: 'var(--rig-steel-lo)' }} />
            <stop offset="45%" style={{ stopColor: 'var(--rig-steel-hi)' }} />
            <stop offset="100%" style={{ stopColor: 'var(--rig-steel-lo2)' }} />
          </linearGradient>
          <linearGradient id="rig-graphite" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: 'var(--rig-graphite-1)' }} />
            <stop offset="60%" style={{ stopColor: 'var(--rig-graphite-2)' }} />
            <stop offset="100%" style={{ stopColor: 'var(--rig-graphite-3)' }} />
          </linearGradient>
          <radialGradient id="rig-molten" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#fde68a" />
            <stop offset="45%" stopColor="#f59e0b" />
            <stop offset="100%" stopColor="#ea580c" stopOpacity="0" />
          </radialGradient>
          <filter id="rig-blur" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="3.2" />
          </filter>
        </defs>

        {/* Outer precision steel frame */}
        <rect x="10" y="8" width="100" height="284" rx="4" style={{ stroke: 'var(--rig-line-strong)' }} strokeWidth="1.2" />
        <rect x="16" y="14" width="88" height="272" rx="3" style={{ stroke: 'var(--rig-line-faint)' }} strokeWidth="1" />
        {TICKS.map((y, i) => (
          <g key={y} style={{ stroke: 'var(--rig-line-mid)' }} strokeWidth="1">
            <line x1="10" y1={y} x2={i % 4 === 0 ? 20 : 16} y2={y} />
            <line x1="110" y1={y} x2={i % 4 === 0 ? 100 : 104} y2={y} />
          </g>
        ))}
        {/* Corner brackets */}
        <g stroke="#f59e0b" strokeWidth="1.8" opacity="0.9">
          <path d="M10 22 V8 H24" />
          <path d="M96 8 H110 V22" />
          <path d="M110 278 V292 H96" />
          <path d="M24 292 H10 V278" />
        </g>
        {/* Frame bolts */}
        {([22, 98] as const).map((x) =>
          ([22, 278] as const).map((y) => (
            <circle key={`${x}-${y}`} cx={x} cy={y} r="1.8" style={{ fill: 'var(--rig-bolt)', stroke: 'var(--rig-line-strong)' }} strokeWidth="0.8" />
          )),
        )}

        {/* Guide rails */}
        <line x1="44" y1="30" x2="44" y2="214" style={{ stroke: 'var(--rig-line-faint)' }} strokeDasharray="3 5" />
        <line x1="76" y1="30" x2="76" y2="214" style={{ stroke: 'var(--rig-line-faint)' }} strokeDasharray="3 5" />
        <rect x="38" y="26" width="44" height="8" rx="2" fill="url(#rig-steel)" opacity="0.9" style={{ stroke: 'var(--rig-line-strong)' }} strokeWidth="0.8" />
        <circle cx="44" cy="30" r="2" style={{ fill: 'var(--rig-bolt)' }} />
        <circle cx="76" cy="30" r="2" style={{ fill: 'var(--rig-bolt)' }} />

        {/* Slam ghost trail (motion smear above the pestle) */}
        <g id="crucible-ghost" opacity="0" transform="translate(0 -16)">
          <path
            d="M54 34 H66 Q69 34 69 38 V92 C69 100 74 104 74 116 V150 Q74 176 60 176 Q46 176 46 150 V116 C46 104 51 100 51 92 V38 Q51 34 54 34 Z"
            style={{ fill: 'var(--rig-ghost)' }}
          />
        </g>

        {/* Pestle / drop hammer — one solid silhouette: grip shaft flaring
            into a rounded grinding bulb, no pointed tip. */}
        <g id="crucible-pestle">
          <path
            d="M54 34 H66 Q69 34 69 38 V92 C69 100 74 104 74 116 V150 Q74 176 60 176 Q46 176 46 150 V116 C46 104 51 100 51 92 V38 Q51 34 54 34 Z"
            fill="url(#rig-steel)"
            style={{ stroke: 'var(--rig-line-strong)' }}
            strokeWidth="1.2"
          />
          {/* Shaft highlight and grip knurl rings */}
          <rect x="54.5" y="42" width="3" height="126" style={{ fill: 'var(--rig-shade)' }} />
          {[52, 68, 84].map((y) => (
            <line key={y} x1="51.5" y1={y} x2="68.5" y2={y} style={{ stroke: 'var(--rig-line-mid)' }} strokeWidth="1.4" />
          ))}
          {/* Machined collar ring where shaft meets the bulb */}
          <path d="M51 100 H69 L71 108 H49 Z" style={{ fill: 'var(--rig-dark-fill)', stroke: 'var(--rig-line-strong)' }} strokeWidth="1" />
          {/* Amber band across the bulb */}
          <rect x="46" y="140" width="28" height="6" fill="#f59e0b" opacity="0.95" />
          {/* Bulb contour lines */}
          <path d="M51 158 Q60 164 69 158" style={{ stroke: 'var(--rig-line-mid)' }} strokeWidth="1.2" fill="none" />
          <path d="M54 168 Q60 172 66 168" style={{ stroke: 'var(--rig-line-faint)' }} strokeWidth="1.2" fill="none" />
        </g>

        {/* Heat waves rising off the melt during the grind */}
        <g id="crucible-heat" opacity="0" stroke="#f59e0b" strokeWidth="1.4" strokeLinecap="round" fill="none" style={{ stroke: 'var(--rig-heat)' }}>
          <path d="M48 222 q2 -6 0 -11 q-2 -5 0 -10" />
          <path d="M60 220 q2 -6 0 -12 q-2 -6 0 -11" />
          <path d="M72 222 q2 -6 0 -11 q-2 -5 0 -10" />
        </g>

        {/* Sparks + impact ring, tucked at the bowl rim */}
        <g id="crucible-sparks" opacity="0">
          {SPARKS.map(([dx, dy, len], i) => (
            <g key={i} transform="translate(60 230)">
              <line
                x1={dx * 0.45}
                y1={dy * 0.45}
                x2={dx}
                y2={dy + len * 0.35}
                stroke={i % 3 === 0 ? '#fde68a' : '#f59e0b'}
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <circle cx={dx * 1.18} cy={dy * 1.18} r={i % 2 === 0 ? 1.7 : 1.1} fill="#fbbf24" />
            </g>
          ))}
        </g>
        <ellipse id="crucible-ring" cx="60" cy="230" rx="30" ry="6" stroke="#f59e0b" strokeWidth="1.4" opacity="0" />

        {/* Dust puffs kicked off the rim during the grind */}
        <g id="crucible-dust" opacity="0" style={{ fill: 'var(--rig-dust)' }}>
          <circle cx="34" cy="224" r="6" />
          <circle cx="86" cy="223" r="7.5" />
          <circle cx="52" cy="219" r="4.5" />
          <circle cx="70" cy="220" r="5" />
        </g>

        {/* Crucible mortar / bowl */}
        <g id="crucible-bowl">
          <path
            d="M22 228 H98 L90 262 Q60 274 30 262 Z"
            fill="url(#rig-graphite)"
            style={{ stroke: 'var(--rig-line-strong)' }}
            strokeWidth="1.2"
          />
          {/* Solid rim lip, then the hollow cavity recessed inside it */}
          <ellipse cx="60" cy="228" rx="38" ry="8" fill="url(#rig-graphite)" style={{ stroke: 'var(--rig-line-strong)' }} strokeWidth="1.2" />
          <path d="M32 224 Q60 217 88 224" style={{ stroke: 'var(--rig-line-mid)' }} strokeWidth="1" fill="none" />
          <ellipse cx="60" cy="229" rx="30" ry="6.5" style={{ fill: 'var(--rig-bowl-in)', stroke: 'var(--rig-line-mid)' }} strokeWidth="1" />
          <path d="M32 230 Q60 245 88 230 Q60 237 32 230 Z" style={{ fill: 'var(--rig-shade)' }} opacity="0.55" />
          <ellipse id="crucible-glow" cx="60" cy="230" rx="21" ry="4.8" fill="url(#rig-molten)" filter="url(#rig-blur)" opacity="0.8" />
          <ellipse cx="60" cy="230" rx="10" ry="2.4" fill="#fde68a" opacity="0.95" />
          <path d="M30 240 Q60 250 90 240" style={{ stroke: 'var(--rig-line-mid)' }} strokeWidth="1" fill="none" />
          {[34, 86].map((x) => (
            <g key={x}>
              <circle cx={x} cy="246" r="2.4" style={{ fill: 'var(--rig-bolt)', stroke: 'var(--rig-line-strong)' }} strokeWidth="0.9" />
              <circle cx={x} cy="262" r="2.4" style={{ fill: 'var(--rig-bolt)', stroke: 'var(--rig-line-strong)' }} strokeWidth="0.9" />
            </g>
          ))}
          <path d="M30 262 Q60 274 90 262" stroke="#f59e0b" strokeWidth="1.6" opacity="0.7" />
        </g>

        {/* Embers that spill off the bowl during the grind */}
        <g id="crucible-embers" opacity="0">
          {([36, 48, 60, 72, 84] as const).map((x, i) => (
            <circle key={x} cx={x} cy={266 + (i % 2) * 4} r={i % 2 === 0 ? 1.8 : 1.3} fill={i % 2 === 0 ? '#f59e0b' : '#ea580c'} />
          ))}
        </g>

        {/* Pedestal */}
        <rect x="34" y="274" width="52" height="7" rx="2" style={{ fill: 'var(--rig-dark-fill)', stroke: 'var(--rig-line-mid)' }} strokeWidth="1" />
        <rect x="42" y="281" width="36" height="5" rx="1.5" style={{ fill: 'var(--rig-bowl-in)', stroke: 'var(--rig-line-faint)' }} strokeWidth="1" />
      </svg>

      <button
        type="button"
        onClick={toggleSound}
        aria-pressed={soundOn}
        aria-label={soundOn ? 'Mute rig sound effects' : 'Unmute rig sound effects'}
        className="pointer-events-auto relative mt-1 inline-flex min-h-[44px] items-center gap-1.5 rounded px-3 font-mono text-[10px] text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
      >
        {soundOn ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 9.5v5h3.5L12 19V5L7.5 9.5H4Z" />
            <path strokeLinecap="round" d="M15.5 9.5a3.8 3.8 0 0 1 0 5M18 7a7.2 7.2 0 0 1 0 10" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 9.5v5h3.5L12 19V5L7.5 9.5H4Z" />
            <path strokeLinecap="round" d="m16 9.5 5 5M21 9.5l-5 5" />
          </svg>
        )}
        {soundOn ? 'Sound on' : 'Muted'}
        </button>
      </div>
    </>
  )
}
