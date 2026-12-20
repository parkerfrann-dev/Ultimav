import { UTC_SESSION_BANDS } from '../lib/sessions';
import type { SessionInfo } from '../types/market';

interface SessionBarProps {
  session: SessionInfo;
}

export function SessionBar({ session }: SessionBarProps) {
  const now = new Date();
  const pctOfDay = ((now.getUTCHours() * 60 + now.getUTCMinutes()) / (24 * 60)) * 100;

  return (
    <div className="space-y-2">
      <div className="relative h-2.5 w-full rounded-sm overflow-hidden flex bg-slate-900">
        {UTC_SESSION_BANDS.map((band) => {
          const widthPct = ((band.endHour - band.startHour) / 24) * 100;
          const isActive = session.id === band.id;
          let bg = 'bg-slate-800/70';
          if (band.id === 'overlap') {
            bg = isActive ? 'bg-amber-400/90' : 'bg-amber-500/30';
          } else if (band.id === 'london') {
            bg = isActive ? 'bg-blue-400/90' : 'bg-blue-500/25';
          } else if (isActive) {
            bg = 'bg-slate-300/75';
          }
          return (
            <div
              key={band.id}
              style={{ width: `${widthPct}%` }}
              title={`${band.label} (${String(band.startHour).padStart(2, '0')}:00–${String(band.endHour).padStart(2, '0')}:00 UTC)`}
              className={`h-full border-r border-[#07080D] last:border-r-0 transition-colors ${bg}`}
            />
          );
        })}
        <div
          style={{ left: `${pctOfDay}%` }}
          className="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]"
          aria-hidden="true"
        />
      </div>

      <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500">
        <span>00</span>
        <span>07 LON</span>
        <span className="text-amber-400/90">12–16 KZ</span>
        <span>21</span>
        <span>24 UTC</span>
      </div>
    </div>
  );
}
