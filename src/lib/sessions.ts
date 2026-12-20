import type { SessionInfo } from '../types/market';

export interface SessionBand {
  id: 'asia' | 'london' | 'overlap' | 'ny' | 'close';
  label: string;
  startHour: number;
  endHour: number;
  killzone: boolean;
}

export const UTC_SESSION_BANDS: SessionBand[] = [
  { id: 'asia', label: 'Asia', startHour: 0, endHour: 7, killzone: false },
  { id: 'london', label: 'Londres', startHour: 7, endHour: 12, killzone: true },
  { id: 'overlap', label: 'Overlap LON/NY', startHour: 12, endHour: 16, killzone: true },
  { id: 'ny', label: 'Nueva York', startHour: 16, endHour: 21, killzone: false },
  { id: 'close', label: 'Cierre', startHour: 21, endHour: 24, killzone: false },
];

export function formatUtcClock(now: Date = new Date()): string {
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  const ss = String(now.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} UTC`;
}

export function formatUtcTimestamp(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mo} ${hh}:${mm}`;
}

export function formatRemaining(totalMinutes: number): string {
  const mins = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

export function getActiveUtcSession(now: Date = new Date()): SessionInfo {
  const hour = now.getUTCHours();
  const minute = now.getUTCMinutes();
  const minutesOfDay = hour * 60 + minute;
  const utcTimeString = formatUtcClock(now);

  if (hour < 7) {
    return {
      id: 'asia',
      name: 'Sesión de Asia',
      shortName: 'Asia',
      windowUtc: '00:00 – 07:00 UTC',
      isKillzone: false,
      killzoneLabel: null,
      minutesRemaining: 7 * 60 - minutesOfDay,
      utcTimeString,
      description: 'Acumulación inicial (Pauta de Asia): fija AH/AL/AML, D.O y referencias DH/DL y WH/WL como liquidez.',
    };
  }

  if (hour < 12) {
    const isFrankfurt = hour === 7;
    const isLondonKillzone = hour >= 8 && hour < 10;
    return {
      id: 'london',
      name: 'Sesión de Londres',
      shortName: 'Londres',
      windowUtc: '07:00 – 12:00 UTC',
      isKillzone: isFrankfurt || isLondonKillzone,
      killzoneLabel: isFrankfurt
        ? 'Frankfurt (07–08) · Manipulación'
        : isLondonKillzone
          ? 'Killzone Londres (08–10)'
          : null,
      minutesRemaining: 12 * 60 - minutesOfDay,
      utcTimeString,
      description: isFrankfurt
        ? 'Sub-ventana horaria (no es sesión propia): primera hora post-Asia de manipulación y toma de liquidez (mercado alemán).'
        : isLondonKillzone
          ? 'Ventana de expansión europea: mitigación de la manipulación de Frankfurt, inyección de capital y barridos de Asia.'
          : 'Continuación o retroceso hacia zonas internas (AH/AL, AML, D.O) antes del solapamiento con Nueva York.',
    };
  }

  if (hour < 16) {
    return {
      id: 'overlap',
      name: 'Londres / NY Overlap',
      shortName: 'Overlap LON/NY',
      windowUtc: '12:00 – 16:00 UTC',
      isKillzone: true,
      killzoneLabel: 'Killzone Overlap (12–16)',
      minutesRemaining: 16 * 60 - minutesOfDay,
      utcTimeString,
      description: 'Mejor horario operativo: solapamiento Londres/NY, apertura bursátil de NY, continuación/reversión de Londres e inicio del margen London Close.',
    };
  }

  if (hour < 21) {
    return {
      id: 'ny',
      name: 'Sesión de Nueva York',
      shortName: 'Nueva York',
      windowUtc: '16:00 – 21:00 UTC',
      isKillzone: false,
      killzoneLabel: null,
      minutesRemaining: 21 * 60 - minutesOfDay,
      utcTimeString,
      description: 'Tramo NY y margen de London Close: toma de ganancias de posiciones abiertas desde la apertura diaria (D.O) y distribución.',
    };
  }

  return {
    id: 'close',
    name: 'Cierre de Jornada',
    shortName: 'Cierre',
    windowUtc: '21:00 – 00:00 UTC',
    isKillzone: false,
    killzoneLabel: null,
    minutesRemaining: 24 * 60 - minutesOfDay,
    utcTimeString,
    description: 'Baja liquidez institucional y spreads variables; priorizar preservación de capital.',
  };
}
