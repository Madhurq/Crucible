import type { Status } from '../api'

type BadgeStatus = Status | 'CHECKING' | 'DEGRADED'

const badgeStyles: Record<BadgeStatus, string> = {
  DEGRADED: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  UP: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  DOWN: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
  UNKNOWN: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  CHECKING: 'border-zinc-600/50 bg-zinc-700/20 text-zinc-400',
}

const dotStyles: Record<BadgeStatus, string> = {
  DEGRADED: 'bg-amber-400',
  UP: 'bg-emerald-400',
  DOWN: 'bg-rose-400',
  UNKNOWN: 'bg-amber-400',
  CHECKING: 'bg-zinc-500',
}

export function StatusBadge({ status }: { status: BadgeStatus }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wider ${badgeStyles[status]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dotStyles[status]}`} />
      {status}
    </span>
  )
}
