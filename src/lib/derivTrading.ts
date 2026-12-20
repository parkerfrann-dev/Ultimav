import type {
  DerivAccountMode,
  DerivAccountProfile,
  DerivOpenPosition,
  DerivOrderRequest,
  DerivRiskGuardConfig,
} from '../types/market';

export const DERIV_DEFAULT_PAT_APP_ID = '35hS71sB2oWE3pgLMxXBP';
export const DERIV_ACCOUNT_STORAGE_KEY = 'meridian_deriv_account_v1';
export const DERIV_RISK_STORAGE_KEY = 'meridian_deriv_risk_v1';

export const DEFAULT_DERIV_ACCOUNT_PROFILE: DerivAccountProfile = {
  accountMode: 'demo',
  demoAccountId: '',
  realAccountId: '',
  appId: DERIV_DEFAULT_PAT_APP_ID,
  apiToken: '',
};

export const DEFAULT_DERIV_RISK_CONFIG: DerivRiskGuardConfig = {
  maxOpenPositions: 1,
  maxStakeUsd: 100,
  multiplier: 100,
};

/**
 * Multiplier ranges verified live from `contracts_for` on
 * wss://api.derivws.com/trading/v1/options/ws/public.
 */
export const DERIV_SYMBOL_MULTIPLIERS: Record<string, readonly number[]> = {
  cryBTCUSD: [100, 200, 300, 500, 800],
  cryETHUSD: [100, 200, 300, 500, 800],
  R_100: [40, 100, 200, 300, 400],
  '1HZ100V': [40, 100, 200, 300, 400],
  R_75: [50, 100, 200, 300, 500],
  R_50: [80, 200, 400, 600, 800],
};

export const DERIV_MULTIPLIER_OPTIONS = [40, 50, 80, 100, 200, 300, 400, 500, 600, 800] as const;

export function getValidMultipliersForSymbol(symbol: string): readonly number[] {
  return DERIV_SYMBOL_MULTIPLIERS[symbol] ?? [100, 200, 300, 500];
}

export function resolveValidMultiplier(symbol: string, preferred: number): number {
  const valid = getValidMultipliersForSymbol(symbol);
  if (valid.includes(preferred)) return preferred;
  if (valid.includes(100)) return 100;
  return valid[0] ?? 100;
}

export function getActiveAccountId(profile: DerivAccountProfile): string {
  return (
    profile.accountMode === 'real' ? profile.realAccountId : profile.demoAccountId
  ).trim();
}

export function classifyDerivAccountMode(
  accountId: string,
  accountType?: string | null,
): DerivAccountMode {
  const cleanType = (accountType ?? '').trim().toLowerCase();
  if (cleanType === 'demo' || cleanType === 'virtual') return 'demo';
  if (cleanType === 'real' || cleanType === 'live') return 'real';
  const upper = accountId.trim().toUpperCase();
  if (upper.startsWith('VRTC') || upper.startsWith('VRT') || upper.startsWith('DOT')) {
    return 'demo';
  }
  return 'real';
}

function sanitizeDiscoveredAccounts(
  raw: unknown,
): DerivAccountProfile['discoveredAccounts'] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<DerivAccountProfile['discoveredAccounts']> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const accountId = typeof obj.accountId === 'string' ? obj.accountId.trim().slice(0, 64) : '';
    if (!accountId || seen.has(accountId)) continue;
    seen.add(accountId);
    const balance =
      typeof obj.balance === 'number' && Number.isFinite(obj.balance) ? obj.balance : null;
    out.push({
      accountId,
      accountType: obj.accountType === 'real' ? 'real' : 'demo',
      currency:
        typeof obj.currency === 'string' && obj.currency.trim()
          ? obj.currency.trim().toUpperCase().slice(0, 12)
          : 'USD',
      balance,
      status: typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim() : 'active',
      group: typeof obj.group === 'string' && obj.group.trim() ? obj.group.trim() : null,
      source: obj.source === 'legacy' ? 'legacy' : 'options_v1',
    });
  }
  return out;
}

function cleanDerivTokenValue(raw?: string | null): string {
  let clean = (raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  for (let i = 0; i < 4; i++) {
    const prev = clean;
    clean = clean
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
      .replace(/^Bearer\s+/i, '')
      .replace(/[,;]+$/g, '')
      .trim();
    if (clean === prev) break;
  }
  return clean.slice(0, 4096);
}

function cleanDerivIdValue(raw?: string | null): string {
  let clean = (raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  for (let i = 0; i < 4; i++) {
    const prev = clean;
    clean = clean
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
      .replace(/[,;]+$/g, '')
      .trim();
    if (clean === prev) break;
  }
  return clean.slice(0, 64);
}

export function sanitizeDerivAccountProfile(
  raw?: Partial<DerivAccountProfile> | null,
): DerivAccountProfile {
  const mode: DerivAccountMode = raw?.accountMode === 'real' ? 'real' : 'demo';
  const demoAccountId =
    typeof raw?.demoAccountId === 'string' ? cleanDerivIdValue(raw.demoAccountId) : '';
  const realAccountId =
    typeof raw?.realAccountId === 'string' ? cleanDerivIdValue(raw.realAccountId) : '';
  const rawAppId = typeof raw?.appId === 'string' ? cleanDerivIdValue(raw.appId) : '';
  const appId = rawAppId || DERIV_DEFAULT_PAT_APP_ID;
  const apiToken =
    typeof raw?.apiToken === 'string' ? cleanDerivTokenValue(raw.apiToken) : '';
  const discoveredAccounts = sanitizeDiscoveredAccounts(raw?.discoveredAccounts);
  return {
    accountMode: mode,
    demoAccountId,
    realAccountId,
    appId,
    apiToken,
    ...(discoveredAccounts !== undefined ? { discoveredAccounts } : {}),
  };
}

export function sanitizeDerivRiskConfig(
  raw?: Partial<DerivRiskGuardConfig> | null,
): DerivRiskGuardConfig {
  const maxOpenPositions =
    typeof raw?.maxOpenPositions === 'number' && Number.isFinite(raw.maxOpenPositions)
      ? Math.max(1, Math.min(20, Math.round(raw.maxOpenPositions)))
      : DEFAULT_DERIV_RISK_CONFIG.maxOpenPositions;
  const maxStakeUsd =
    typeof raw?.maxStakeUsd === 'number' && Number.isFinite(raw.maxStakeUsd)
      ? Math.max(1, Math.min(100_000, Number(raw.maxStakeUsd.toFixed(2))))
      : DEFAULT_DERIV_RISK_CONFIG.maxStakeUsd;
  const multiplier =
    typeof raw?.multiplier === 'number' && Number.isFinite(raw.multiplier)
      ? Math.max(1, Math.min(1000, Math.round(raw.multiplier)))
      : DEFAULT_DERIV_RISK_CONFIG.multiplier;
  return { maxOpenPositions, maxStakeUsd, multiplier };
}

export function loadDerivAccountProfile(): DerivAccountProfile {
  if (typeof window === 'undefined') return { ...DEFAULT_DERIV_ACCOUNT_PROFILE };
  try {
    const raw = window.localStorage.getItem(DERIV_ACCOUNT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DERIV_ACCOUNT_PROFILE };
    return sanitizeDerivAccountProfile(JSON.parse(raw) as Partial<DerivAccountProfile>);
  } catch {
    return { ...DEFAULT_DERIV_ACCOUNT_PROFILE };
  }
}

export function saveDerivAccountProfile(profile: DerivAccountProfile): DerivAccountProfile {
  const clean = sanitizeDerivAccountProfile(profile);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(DERIV_ACCOUNT_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage quota / private mode errors
    }
  }
  return clean;
}

export function loadDerivRiskConfig(): DerivRiskGuardConfig {
  if (typeof window === 'undefined') return { ...DEFAULT_DERIV_RISK_CONFIG };
  try {
    const raw = window.localStorage.getItem(DERIV_RISK_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DERIV_RISK_CONFIG };
    return sanitizeDerivRiskConfig(JSON.parse(raw) as Partial<DerivRiskGuardConfig>);
  } catch {
    return { ...DEFAULT_DERIV_RISK_CONFIG };
  }
}

export function saveDerivRiskConfig(config: DerivRiskGuardConfig): DerivRiskGuardConfig {
  const clean = sanitizeDerivRiskConfig(config);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(DERIV_RISK_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage errors
    }
  }
  return clean;
}

export interface TradeRiskGuardResult {
  allowed: boolean;
  reasons: string[];
}

export function evaluateTradeRiskGuard(params: {
  connected: boolean;
  authorized: boolean;
  hasToken: boolean;
  accountMode: DerivAccountMode;
  activeAccountId: string;
  stakeUsd: number;
  stopLossUsd: number | null;
  takeProfitUsd: number | null;
  openPositionsCount: number;
  maxOpenPositions: number;
  maxStakeUsd: number;
}): TradeRiskGuardResult {
  const reasons: string[] = [];

  if (!params.hasToken) {
    reasons.push('Falta API Token con permisos Read y Trade (pestaña APIs).');
  }
  if (!params.activeAccountId.trim()) {
    reasons.push(
      params.accountMode === 'real'
        ? 'Falta Account ID Real (ROT... / CR...) — detectalo desde APIs.'
        : 'Falta Account ID Demo (DOT... / VRTC...) — detectalo desde APIs.',
    );
  }
  if (!params.connected || !params.authorized) {
    reasons.push('La cuenta Deriv no está autenticada vía OTP en este momento.');
  }

  const maxOpen = Math.max(1, Math.round(params.maxOpenPositions));
  if (params.openPositionsCount >= maxOpen) {
    reasons.push(
      `Bloqueo de seguridad: ya hay ${params.openPositionsCount} operación(es) abierta(s) (límite máx.: ${maxOpen}).`,
    );
  }

  if (!Number.isFinite(params.stakeUsd) || params.stakeUsd <= 0) {
    reasons.push('El Monto/Stake debe ser mayor a $0 USD.');
  } else if (params.stakeUsd > params.maxStakeUsd) {
    reasons.push(
      `Bloqueo de seguridad: el monto ($${params.stakeUsd.toFixed(2)}) supera el límite máximo ($${params.maxStakeUsd.toFixed(2)} USD).`,
    );
  }

  if (params.stopLossUsd !== null) {
    if (!Number.isFinite(params.stopLossUsd) || params.stopLossUsd <= 0) {
      reasons.push('El Stop Loss debe ser mayor a $0 USD (o vacío).');
    } else if (Number.isFinite(params.stakeUsd) && params.stopLossUsd > params.stakeUsd) {
      reasons.push('El Stop Loss no puede superar el Monto/Stake en contratos multiplicadores.');
    }
  }

  if (params.takeProfitUsd !== null) {
    if (!Number.isFinite(params.takeProfitUsd) || params.takeProfitUsd <= 0) {
      reasons.push('El Take Profit debe ser mayor a $0 USD (o vacío).');
    }
  }

  return {
    allowed: reasons.length === 0,
    reasons,
  };
}

export function buildMultiplierProposalPayload(
  order: DerivOrderRequest,
): Record<string, unknown> {
  const stake = Number(order.stakeUsd.toFixed(2));
  const underlyingSymbol = order.symbol.trim();
  const payload: Record<string, unknown> = {
    proposal: 1,
    amount: stake,
    basis: 'stake',
    contract_type: order.direction === 'short' ? 'MULTDOWN' : 'MULTUP',
    currency: (order.currency || 'USD').trim().toUpperCase() || 'USD',
    multiplier: resolveValidMultiplier(underlyingSymbol, order.multiplier),
    // Official api.derivws.com Options API v1 requires `underlying_symbol` (rejects legacy `symbol`)
    underlying_symbol: underlyingSymbol,
  };

  const limitOrder: Record<string, number> = {};
  if (
    typeof order.stopLossUsd === 'number' &&
    Number.isFinite(order.stopLossUsd) &&
    order.stopLossUsd > 0
  ) {
    limitOrder.stop_loss = Number(order.stopLossUsd.toFixed(2));
  }
  if (
    typeof order.takeProfitUsd === 'number' &&
    Number.isFinite(order.takeProfitUsd) &&
    order.takeProfitUsd > 0
  ) {
    limitOrder.take_profit = Number(order.takeProfitUsd.toFixed(2));
  }
  if (Object.keys(limitOrder).length > 0) {
    payload.limit_order = limitOrder;
  }

  return payload;
}

export function summarizeOpenPositions(positions: DerivOpenPosition[]): {
  count: number;
  totalFloatingPnl: number;
  totalStake: number;
} {
  let totalFloatingPnl = 0;
  let totalStake = 0;
  for (const pos of positions) {
    totalFloatingPnl += Number.isFinite(pos.profit) ? pos.profit : 0;
    totalStake += Number.isFinite(pos.buyPrice) ? pos.buyPrice : 0;
  }
  return {
    count: positions.length,
    totalFloatingPnl: Number(totalFloatingPnl.toFixed(2)),
    totalStake: Number(totalStake.toFixed(2)),
  };
}

export function formatDerivMoney(
  value: number | null | undefined,
  currency = 'USD',
  withSign = false,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = withSign ? (value > 0 ? '+' : value < 0 ? '-' : '') : value < 0 ? '-' : '';
  const abs = Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}$${abs} ${currency}`;
}

export interface AutoTpSlUsdInput {
  capitalUsd: number;
  riskPerTradePct: number;
  profitTargetPct?: number;
  maxStakeUsd?: number;
  availableBalanceUsd?: number | null;
  entryPrice?: number | null;
  stopLossPrice?: number | null;
  takeProfitPrice?: number | null;
}

export interface AutoTpSlUsdResult {
  capitalUsd: number;
  riskPerTradePct: number;
  profitTargetPct: number;
  riskUsd: number;
  stakeUsd: number;
  stopLossUsd: number;
  takeProfitUsd: number;
  rewardRiskRatio: number;
  cappedByMaxStake: boolean;
  cappedByBalance: boolean;
  source: 'signal_rr' | 'profit_target';
}

function roundMoney2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Computes Stake, Stop Loss (USD), and Take Profit (USD) automatically from account
 * capital and risk settings. When a trigger provides entry/SL/TP prices, uses the
 * exact reward:risk ratio of that setup; otherwise falls back to profitTargetPct / riskPerTradePct.
 * On Deriv multiplier contracts, max loss is bounded by stake, so stopLossUsd <= stakeUsd.
 */
export function computeAutoTpSlUsd(input: AutoTpSlUsdInput): AutoTpSlUsdResult {
  const safeCapital =
    Number.isFinite(input.capitalUsd) && input.capitalUsd > 0 ? input.capitalUsd : 100;
  const safeRiskPct =
    Number.isFinite(input.riskPerTradePct) && input.riskPerTradePct > 0
      ? Math.min(100, input.riskPerTradePct)
      : 1;
  const safeTargetPct =
    typeof input.profitTargetPct === 'number' &&
    Number.isFinite(input.profitTargetPct) &&
    input.profitTargetPct > 0
      ? input.profitTargetPct
      : safeRiskPct * 2;

  const rawRiskUsd = safeCapital * (safeRiskPct / 100);
  const riskUsd = roundMoney2(Math.max(0.5, rawRiskUsd));

  let rewardRiskRatio = 2;
  let source: AutoTpSlUsdResult['source'] = 'profit_target';

  if (
    typeof input.entryPrice === 'number' &&
    typeof input.stopLossPrice === 'number' &&
    typeof input.takeProfitPrice === 'number' &&
    Number.isFinite(input.entryPrice) &&
    Number.isFinite(input.stopLossPrice) &&
    Number.isFinite(input.takeProfitPrice)
  ) {
    const slDist = Math.abs(input.entryPrice - input.stopLossPrice);
    const tpDist = Math.abs(input.takeProfitPrice - input.entryPrice);
    if (slDist > 0 && tpDist > 0) {
      rewardRiskRatio = Math.max(0.25, Math.min(20, tpDist / slDist));
      source = 'signal_rr';
    }
  }

  if (source === 'profit_target') {
    const targetToRisk = safeTargetPct / safeRiskPct;
    rewardRiskRatio = Number.isFinite(targetToRisk) && targetToRisk > 0
      ? Math.max(0.5, Math.min(10, targetToRisk))
      : 2;
  }

  let effectiveStake = riskUsd;
  let cappedByMaxStake = false;
  let cappedByBalance = false;

  if (
    typeof input.maxStakeUsd === 'number' &&
    Number.isFinite(input.maxStakeUsd) &&
    input.maxStakeUsd > 0 &&
    effectiveStake > input.maxStakeUsd
  ) {
    effectiveStake = input.maxStakeUsd;
    cappedByMaxStake = true;
  }

  if (
    typeof input.availableBalanceUsd === 'number' &&
    Number.isFinite(input.availableBalanceUsd) &&
    input.availableBalanceUsd > 0 &&
    effectiveStake > input.availableBalanceUsd
  ) {
    effectiveStake = input.availableBalanceUsd;
    cappedByBalance = true;
  }

  const stakeUsd = roundMoney2(Math.max(0.5, effectiveStake));
  const stopLossUsd = roundMoney2(Math.min(riskUsd, stakeUsd));
  const takeProfitUsd = roundMoney2(Math.max(0.5, stopLossUsd * rewardRiskRatio));

  return {
    capitalUsd: roundMoney2(safeCapital),
    riskPerTradePct: roundMoney2(safeRiskPct),
    profitTargetPct: roundMoney2(safeTargetPct),
    riskUsd,
    stakeUsd,
    stopLossUsd,
    takeProfitUsd,
    rewardRiskRatio: roundMoney2(rewardRiskRatio),
    cappedByMaxStake,
    cappedByBalance,
    source,
  };
}

