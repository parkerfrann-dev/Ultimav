import type {
  BacktestAiAdvice,
  BacktestAiPreset,
  BacktestPresetParams,
  BacktestResult,
  BacktestSessionFilter,
} from '../types/market';
import { authFetch } from './auth';

export interface BacktestAiStatsPayload {
  parametrosActivos: BacktestResult['trace'] | {
    mode: BacktestResult['mode'];
    rr: number;
    entryMode: BacktestResult['entryMode'];
    trendOnly: boolean;
    sessionFilter: BacktestSessionFilter;
    blockOnMayorInducement: boolean;
    requirePullbackTiming: boolean;
    requireVolOrRsi: boolean;
    evaluatedClosedCandles: number;
  };
  resumenCorridaActual: {
    total: number;
    wins: number;
    losses: number;
    open: number;
    winRatePct: number;
    expectancyR: number;
    netR: number;
    maxDrawdownR: number;
    profitFactor: number | null;
    motivoPrincipalPerdidas: string;
    desglosePerdidas: BacktestResult['lossBreakdown'];
    bloqueos: {
      htf: number;
      timing: number;
      sesion: number;
      volRsi: number;
      ict: number;
    };
  };
  contextoIctSecundario: {
    etiquetas: BacktestResult['ictContext'];
    filtrosAbActivos: BacktestResult['ictFilters'];
  };
  comparativaPorModo: BacktestResult['modeComparison'];
  desglosePorSesion: BacktestResult['sessionBreakdown'];
  grillaCombinaciones: BacktestResult['combinationGrid'];
  reporteSobreajuste: BacktestResult['overfitting'];
}

export function buildBacktestAiPayload(backtest: BacktestResult): BacktestAiStatsPayload {
  const topCombos = [...backtest.combinationGrid]
    .sort((a, b) => {
      const aOk = a.closed >= 5 ? 1 : 0;
      const bOk = b.closed >= 5 ? 1 : 0;
      if (aOk !== bOk) return bOk - aOk;
      return b.expectancyR - a.expectancyR;
    })
    .slice(0, 6);

  const nonEmptySessions = backtest.sessionBreakdown.filter((s) => s.total > 0);

  return {
    parametrosActivos: backtest.trace ?? {
      mode: backtest.mode,
      rr: backtest.rr,
      entryMode: backtest.entryMode,
      trendOnly: backtest.trendOnly,
      sessionFilter: backtest.sessionFilter,
      blockOnMayorInducement: backtest.blockOnMayorInducement,
      requirePullbackTiming: backtest.requirePullbackTiming,
      requireVolOrRsi: backtest.requireVolOrRsi,
      evaluatedClosedCandles: backtest.evaluatedClosedCandles,
    },
    resumenCorridaActual: {
      total: backtest.total,
      wins: backtest.wins,
      losses: backtest.losses,
      open: backtest.open,
      winRatePct: backtest.winRate,
      expectancyR: backtest.expectancyR,
      netR: backtest.netR,
      maxDrawdownR: backtest.maxDrawdownR,
      profitFactor: backtest.profitFactor,
      motivoPrincipalPerdidas: backtest.dominantLossReason,
      desglosePerdidas: backtest.lossBreakdown,
      bloqueos: {
        htf: backtest.blockedByHtf,
        timing: backtest.blockedByTiming,
        sesion: backtest.blockedBySession,
        volRsi: backtest.blockedByVolRsi,
        ict: backtest.blockedByIct,
      },
    },
    contextoIctSecundario: {
      etiquetas: backtest.ictContext,
      filtrosAbActivos: backtest.ictFilters,
    },
    comparativaPorModo: backtest.modeComparison,
    desglosePorSesion: nonEmptySessions,
    grillaCombinaciones: topCombos,
    reporteSobreajuste: backtest.overfitting,
  };
}

export async function requestBacktestAiAdvice(
  payload: BacktestAiStatsPayload,
  userGoal?: string,
): Promise<BacktestAiAdvice> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await authFetch('/api/backtest/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: payload,
        goal: userGoal?.trim() || '',
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as Partial<BacktestAiAdvice> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || `Error del asistente IA (HTTP ${res.status}).`);
    }
    if (!data.diagnosis || !Array.isArray(data.presets)) {
      throw new Error('La respuesta del asistente IA no tuvo el formato estructurado esperado.');
    }

    return {
      diagnosis: data.diagnosis,
      keyFindings: Array.isArray(data.keyFindings) ? data.keyFindings : [],
      mainRisk: data.mainRisk || 'Validar resultados fuera de muestra antes de operar.',
      presets: data.presets.slice(0, 3),
      model: data.model || 'gemini-helium',
      generatedAt: data.generatedAt || new Date().toISOString(),
      degraded: Boolean(data.degraded),
      fallback: Boolean(data.fallback),
      cached: Boolean(data.cached),
      aiError: typeof data.aiError === 'string' ? data.aiError : undefined,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Tiempo de espera agotado al auditar el backtest con Gemini.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface PresetOverfittingCheck {
  tags: string[];
  highRisk: boolean;
  estimatedClosedTrades: number | null;
}

export function evaluatePresetOverfitting(
  preset: BacktestAiPreset,
  backtest: BacktestResult,
): PresetOverfittingCheck {
  const tags: string[] = [];
  let highRisk = false;

  const combo = backtest.combinationGrid.find(
    (c) => c.mode === preset.params.mode && c.rr === preset.params.rr,
  );
  const estimatedClosedTrades = combo ? combo.closed : null;

  if (estimatedClosedTrades !== null) {
    if (estimatedClosedTrades < 15) {
      tags.push(`Muestra crítica (${estimatedClosedTrades} cerrados < 30)`);
      highRisk = true;
    } else if (estimatedClosedTrades < 30) {
      tags.push(`Muestra chica (${estimatedClosedTrades} cerrados < 30)`);
      highRisk = true;
    } else if (estimatedClosedTrades < 50) {
      tags.push(`Muestra moderada (${estimatedClosedTrades} cerrados < 50)`);
    }
  } else if (backtest.overfitting.sampleLevel !== 'solida') {
    tags.push('Muestra < 50 trades en corrida base');
    highRisk = true;
  }

  if (
    preset.params.sessionFilter === 'killzone' ||
    backtest.overfitting.singleSessionDominant
  ) {
    tags.push(
      preset.params.sessionFilter === 'killzone'
        ? 'Concentrado en Killzone (revisar régimen)'
        : `Un solo régimen (${backtest.overfitting.dominantSessionSharePct}% ${backtest.overfitting.dominantSessionLabel ?? ''})`,
    );
    highRisk = true;
  }

  if (backtest.overfitting.isSimulatedData) {
    tags.push('Datos simulados — validar en velas cerradas');
    highRisk = true;
  } else if (highRisk) {
    tags.push('Validar en velas cerradas reales');
  }

  return { tags, highRisk, estimatedClosedTrades };
}

const SESSION_LABELS: Record<BacktestSessionFilter, string> = {
  all: 'Todas',
  killzone: 'Killzone',
  post_asia: 'Post-Asia',
};

export function describePresetDiff(
  next: BacktestPresetParams,
  current: BacktestResult,
): string[] {
  const diffs: string[] = [];
  if (next.mode !== current.mode) diffs.push(`Modo: ${current.mode} → ${next.mode}`);
  if (next.rr !== current.rr) diffs.push(`RR: 1:${current.rr} → 1:${next.rr}`);
  if (next.entryMode !== current.entryMode) {
    diffs.push(
      `Entrada: ${current.entryMode === 'midpoint' ? '50% Imb' : 'Borde'} → ${next.entryMode === 'midpoint' ? '50% Imb' : 'Borde'}`,
    );
  }
  if (next.sessionFilter !== current.sessionFilter) {
    diffs.push(
      `Sesión: ${SESSION_LABELS[current.sessionFilter]} → ${SESSION_LABELS[next.sessionFilter]}`,
    );
  }
  if (next.trendOnly !== current.trendOnly) {
    diffs.push(`Solo BOS/CHoCH: ${current.trendOnly ? 'SÍ' : 'NO'} → ${next.trendOnly ? 'SÍ' : 'NO'}`);
  }
  if (next.blockOnMayorInducement !== current.blockOnMayorInducement) {
    diffs.push(
      `Bloq. HTF: ${current.blockOnMayorInducement ? 'SÍ' : 'NO'} → ${next.blockOnMayorInducement ? 'SÍ' : 'NO'}`,
    );
  }
  if (next.requirePullbackTiming !== current.requirePullbackTiming) {
    diffs.push(
      `Timing: ${current.requirePullbackTiming ? 'SÍ' : 'NO'} → ${next.requirePullbackTiming ? 'SÍ' : 'NO'}`,
    );
  }
  if (next.requireVolOrRsi !== current.requireVolOrRsi) {
    diffs.push(
      `Vol/RSI: ${current.requireVolOrRsi ? 'SÍ' : 'NO'} → ${next.requireVolOrRsi ? 'SÍ' : 'NO'}`,
    );
  }
  if (next.ictFilters) {
    const curIct = current.ictFilters;
    if (next.ictFilters.pd !== curIct.pd) {
      diffs.push(`ICT P/D: ${curIct.pd ? 'SÍ' : 'NO'} → ${next.ictFilters.pd ? 'SÍ' : 'NO'}`);
    }
    if (next.ictFilters.cisd !== curIct.cisd) {
      diffs.push(`ICT CISD: ${curIct.cisd ? 'SÍ' : 'NO'} → ${next.ictFilters.cisd ? 'SÍ' : 'NO'}`);
    }
    if (next.ictFilters.ifvg !== curIct.ifvg) {
      diffs.push(`ICT IFVG: ${curIct.ifvg ? 'SÍ' : 'NO'} → ${next.ictFilters.ifvg ? 'SÍ' : 'NO'}`);
    }
    if (next.ictFilters.avoidMacro !== curIct.avoidMacro) {
      diffs.push(
        `Evitar macro NY: ${curIct.avoidMacro ? 'SÍ' : 'NO'} → ${next.ictFilters.avoidMacro ? 'SÍ' : 'NO'}`,
      );
    }
  }
  return diffs.length > 0 ? diffs : ['Reevaluación de parámetros actuales'];
}
