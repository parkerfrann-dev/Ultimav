export type Timeframe = '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d';

export type DataSource = 'binance' | 'yahoo' | 'deriv' | 'simulated';

export type DerivSymbol = 'cryBTCUSD' | 'cryETHUSD' | 'R_100' | 'R_75' | 'R_50' | '1HZ100V';

export interface Candle {
  time: number; // Unix seconds UTC
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketFeedResult {
  symbol: string;
  interval: Timeframe;
  source: DataSource;
  candles: Candle[];
  fetchedAt: string;
  volumeIsProxy?: boolean;
  notice?: string;
}

export interface SessionInfo {
  id: 'asia' | 'london' | 'overlap' | 'ny' | 'close';
  name: string;
  shortName: string;
  windowUtc: string;
  isKillzone: boolean;
  killzoneLabel: string | null;
  minutesRemaining: number;
  utcTimeString: string;
  description: string;
}

export interface LiquidityLevel {
  id: string;
  type: 'EQH' | 'EQL';
  price: number;
  touches: number;
  firstTime: number;
  lastTime: number;
  swept: boolean;
}

export interface FairValueGap {
  id: string;
  direction: 'bullish' | 'bearish';
  top: number;
  bottom: number;
  midpoint: number; // 50% CE
  sizePct: number;
  time: number; // candle index 2 (displacement completion)
  barIndex: number;
  mitigation: 'active' | 'partial' | 'mitigated';
  mitigatedTime?: number;
}

export interface OrderBlock {
  id: string;
  direction: 'bullish' | 'bearish';
  top: number;
  bottom: number;
  time: number;
  barIndex: number;
  impulsePct: number;
  mitigated: boolean;
}

export interface StructureEvent {
  id: string;
  kind: 'BOS' | 'CHoCH';
  direction: 'bullish' | 'bearish';
  price: number;
  time: number;
  barIndex: number;
}

export interface SmcAnalysis {
  bias: 'alcista' | 'bajista' | 'rango';
  atr: number;
  swingsHigh: Array<{ index: number; time: number; price: number }>;
  swingsLow: Array<{ index: number; time: number; price: number }>;
  liquidity: LiquidityLevel[];
  fvgs: FairValueGap[];
  orderBlocks: OrderBlock[];
  structure: StructureEvent[];
  lastStructure: StructureEvent | null;
}

export interface DxyMacroFilter {
  correlation: number; // -1 to +1 (expected negative for inverse)
  dxyPrice: number;
  dxyChangePct: number;
  btcChangePct: number;
  dxyTrend: 'alcista' | 'bajista' | 'lateral';
  btcTrend: 'alcista' | 'bajista' | 'lateral';
  alignment: 'confluencia_alcista' | 'confluencia_bajista' | 'divergencia_alcista' | 'divergencia_bajista' | 'neutral';
  label: string;
  summary: string;
  alignedBars: number;
}

export type BacktestMode = 'CANDLE_CLOSE' | 'ZONE_CLOSE' | 'TRANSITION' | 'FVG_LEGACY';

export type BacktestSessionFilter = 'all' | 'killzone' | 'post_asia';

export type BacktestSessionBucket =
  | 'asia'
  | 'frankfurt'
  | 'london'
  | 'overlap'
  | 'ny'
  | 'close';

export type BacktestLossReason =
  | 'SL temprano'
  | 'Falta de timing'
  | 'Bloqueo HTF'
  | 'Whipsaw'
  | 'SL estructural';

export interface BacktestTrade {
  id: string;
  mode: BacktestMode;
  patternLabel: string;
  fvgId: string;
  direction: 'long' | 'short';
  entryTime: number;
  exitTime?: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  outcome: 'win' | 'loss' | 'open';
  rMultiple: number;
  fvgSizePct: number;
  entryMode: 'midpoint' | 'edge';
  filterNotes: string;
  sessionBucket?: BacktestSessionBucket;
  barsHeld?: number;
  lossReason?: BacktestLossReason;
  orderFlowSoftFilterScore?: number;
  orderFlowDecision?: OrderFlowSoftFilterDecision;
  orderFlowFallbackUsed?: boolean;
  orderFlowSizeMultiplier?: number;
}

export interface BacktestModeMetrics {
  mode: BacktestMode;
  label: string;
  total: number;
  wins: number;
  losses: number;
  open: number;
  winRate: number;
  netR: number;
  expectancyR: number;
  maxDrawdownR: number;
  profitFactor: number | null;
  blockedByHtf: number;
  blockedByTiming: number;
  blockedBySession: number;
  blockedByVolRsi: number;
  blockedByIct?: number;
  dominantLossReason?: BacktestLossReason | 'Sin pérdidas';
}

export interface BacktestSessionBreakdown {
  bucket: BacktestSessionBucket;
  label: string;
  windowUtc: string;
  total: number;
  wins: number;
  losses: number;
  open: number;
  winRate: number;
  expectancyR: number;
  netR: number;
  maxDrawdownR: number;
  profitFactor: number | null;
  dominantLossReason: BacktestLossReason | 'Sin pérdidas';
}

export interface BacktestComboSummary {
  key: string;
  mode: BacktestMode;
  modeLabel: string;
  rr: number;
  sessionFilter: BacktestSessionFilter;
  total: number;
  closed: number;
  winRate: number;
  expectancyR: number;
  netR: number;
  maxDrawdownR: number;
  profitFactor: number | null;
  dominantLossReason: BacktestLossReason | 'Sin pérdidas';
  smallSample: boolean;
}

export interface BacktestOverfittingReport {
  sampleLevel: 'insuficiente' | 'pequena' | 'moderada' | 'solida';
  closedTrades: number;
  singleSessionDominant: boolean;
  dominantSessionLabel: string | null;
  dominantSessionSharePct: number;
  isSimulatedData: boolean;
  requiresClosedCandleValidation: boolean;
  warnings: string[];
}

export interface BacktestTraceParameters {
  pair: string;
  timeframeLabel: string;
  feedSource: string;
  isSimulated: boolean;
  closedCandlesOnly: boolean;
  evaluatedClosedCandles: number;
  mode: BacktestMode;
  rr: number;
  entryMode: 'midpoint' | 'edge';
  trendOnly: boolean;
  sessionFilter: BacktestSessionFilter;
  activeSessionsCovered: string[];
  asiaPattern: string;
  asiaLevels: {
    ah: number | null;
    al: number | null;
    aml: number | null;
    dailyOpen: number | null;
  };
  inducement: {
    dominantTier: string;
    htfBlocked: boolean;
    blockOnMayorInducement: boolean;
    countsByTier: { mayor: number; medium: number; minor: number };
  };
  pullbackTiming: {
    filterRequired: boolean;
    currentlyOk: boolean | null;
  };
  vector: {
    detected: boolean;
    direction: string;
    prioritizeS2d: boolean;
    maxRvol: number | null;
  };
  volumeRsi: {
    filterRequired: boolean;
    currentRvol: number | null;
    recentSpikes: number | null;
    currentRsi: number | null;
    lastDivergence: string | null;
  };
  cooldownRule: string;
  ictContext?: {
    pdZone: IctPdZone;
    pdPct: number;
    cisd: 'bullish' | 'bearish' | null;
    ifvg: 'bullish' | 'bearish' | null;
    lrlrDirection: 'bullish' | 'bearish' | 'none';
    lrlrCount: number;
    lrlrTargetPrice: number | null;
    macroCaution: boolean;
    macroWindowLabel: string | null;
    dataHigh: number | null;
    dataLow: number | null;
    smtNote: string;
    filtersEnabled: IctFilterFlags;
  };
}

export type IctPdZone = 'premium' | 'discount' | 'equilibrium';

export interface IctMacroFlag {
  inCautionWindow: boolean;
  windowLabel: string | null;
  detail: string;
}

export interface IctContextSnapshot {
  pdZone: IctPdZone;
  pdPct: number;
  rangeHigh: number | null;
  rangeLow: number | null;
  equilibrium: number | null;
  cisd: 'bullish' | 'bearish' | null;
  ifvg: 'bullish' | 'bearish' | null;
  lrlr: {
    direction: 'bullish' | 'bearish' | 'none';
    count: number;
    targetPrice: number | null;
  };
  macro: IctMacroFlag;
  dataHigh: number | null;
  dataLow: number | null;
  smtNote: string;
}

export interface IctFilterFlags {
  pd: boolean;
  cisd: boolean;
  ifvg: boolean;
  avoidMacro: boolean;
}

export interface BacktestPresetParams {
  mode: BacktestMode;
  rr: number;
  entryMode: 'midpoint' | 'edge';
  trendOnly: boolean;
  sessionFilter: BacktestSessionFilter;
  blockOnMayorInducement: boolean;
  requirePullbackTiming: boolean;
  requireVolOrRsi: boolean;
  ictFilters?: IctFilterFlags;
}

export interface BacktestAiPreset {
  id: string;
  title: string;
  rationale: string;
  expectedEffect: string;
  riskNote: string;
  params: BacktestPresetParams;
}

export interface BacktestAiAdvice {
  diagnosis: string;
  keyFindings: string[];
  mainRisk: string;
  presets: BacktestAiPreset[];
  model: string;
  generatedAt: string;
  degraded?: boolean;
  fallback?: boolean;
  cached?: boolean;
  aiError?: string;
}

export interface BacktestResult {
  mode: BacktestMode;
  rr: number;
  entryMode: 'midpoint' | 'edge';
  trendOnly: boolean;
  sessionFilter: BacktestSessionFilter;
  blockOnMayorInducement: boolean;
  requirePullbackTiming: boolean;
  requireVolOrRsi: boolean;
  total: number;
  wins: number;
  losses: number;
  open: number;
  winRate: number;
  netR: number;
  expectancyR: number;
  maxDrawdownR: number;
  profitFactor: number | null;
  blockedByHtf: number;
  blockedByTiming: number;
  blockedBySession: number;
  blockedByVolRsi: number;
  blockedByIct: number;
  ictFilters: IctFilterFlags;
  ictContext: IctContextSnapshot;
  evaluatedClosedCandles: number;
  trades: BacktestTrade[];
  equityCurve: Array<{ time: number; equity: number }>;
  modeComparison: BacktestModeMetrics[];
  lossBreakdown: Record<BacktestLossReason, number>;
  dominantLossReason: BacktestLossReason | 'Sin pérdidas';
  sessionBreakdown: BacktestSessionBreakdown[];
  combinationGrid: BacktestComboSummary[];
  overfitting: BacktestOverfittingReport;
  trace?: BacktestTraceParameters;
  orderFlowAuditLog?: OrderFlowAuditRecord[];
  orderFlowSkippedCount?: number;
}

export interface ChartOverlays {
  eqhl: boolean;
  fvg: boolean;
  ob: boolean;
  structure: boolean;
  kairos: boolean;
}

export type AiProviderMode = 'auto' | 'gemini_only' | 'cloud_first';

export interface AiUsageSnapshot {
  primaryProvider: string;
  primaryConfigured: boolean;
  secondaryProvider: string;
  secondaryConfigured: boolean;
  secondaryProviderKind?: 'anthropic_claude' | 'openai_compatible' | 'gemini_lite';
  providerMode?: AiProviderMode;
  timeoutsMs?: {
    analysis: number;
    watcher: number;
    audit: number;
    secondary: number;
  };
  activeProvider: 'gemini-primary' | 'cloud-secondary' | 'technical-only';
  requestsToday: number;
  requestsLimitDaily: number;
  remainingPct: number;
  secondaryRequestsToday: number;
  cacheHitsToday: number;
  lastFailoverReason: string | null;
  lastFailoverAtUtc: string | null;
  quotaExhaustedUntilUtc: string | null;
  quotaState: 'ok' | 'low' | 'exhausted';
  updatedAtUtc: string;
  inFlightRequests?: number;
  lastResponseAtUtc?: string | null;
  lastLatencyMs?: number | null;
  lastError?: string | null;
  lastErrorAtUtc?: string | null;
  consecutiveFailures?: number;
}

export type DerivAccountMode = 'demo' | 'real';

export interface DerivDiscoveredAccount {
  accountId: string;
  accountType: DerivAccountMode;
  currency: string;
  balance: number | null;
  status: string;
  group: string | null;
  source: 'options_v1' | 'legacy';
}

export interface DerivAccountProfile {
  accountMode: DerivAccountMode;
  demoAccountId: string;
  realAccountId: string;
  appId: string;
  apiToken: string;
  discoveredAccounts?: DerivDiscoveredAccount[];
}

export interface DerivOpenPosition {
  contractId: number;
  symbol: string;
  contractType: string;
  direction: 'long' | 'short' | 'other';
  longcode: string;
  buyPrice: number;
  bidPrice: number;
  profit: number;
  profitPct: number;
  currency: string;
  entrySpot: number | null;
  currentSpot: number | null;
  multiplier: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  purchaseTime: number | null;
  isValidToSell: boolean;
}

export interface DerivRiskGuardConfig {
  maxOpenPositions: number;
  maxStakeUsd: number;
  multiplier: number;
}

export interface DerivOrderRequest {
  symbol: string;
  direction: 'long' | 'short';
  stakeUsd: number;
  stopLossUsd: number | null;
  takeProfitUsd: number | null;
  multiplier: number;
  currency?: string;
}

export interface DerivConnectionState {
  status: 'ok' | 'degraded' | 'error';
  detail: string;
  endpoint: string;
  appId?: string;
  authMode?: 'public' | 'pat_otp';
  accountMode?: DerivAccountMode;
  activeAccountId?: string | null;
  balance?: number | null;
  currency?: string | null;
  loginid?: string | null;
  reconnectAttempts?: number;
  reconnecting?: boolean;
  tokenConfigured: boolean;
  tokenSource: 'runtime' | 'env' | 'none';
  usingBinanceBackup: boolean;
  lastError?: string | null;
  lastCheckedAtUtc: string | null;
  lastErrorAtUtc: string | null;
}

export interface ServerStatus {
  geminiConfigured: boolean;
  discordEnvConfigured: boolean;
  discordPublicKeyConfigured?: boolean;
  discordAppIdConfigured?: boolean;
  discordInteractionsConfigured?: boolean;
  derivTokenConfigured?: boolean;
  derivEndpoint?: string;
  derivConnection?: DerivConnectionState;
  aiUsage?: AiUsageSnapshot;
  servicePaused?: boolean;
  authSource?: 'env' | 'runtime' | 'none';
}

export type ConnectionCheckStatus = 'idle' | 'testing' | 'ok' | 'error' | 'simulated';

export interface ConnectionCheckResult {
  service: 'deriv' | 'market_backup' | 'ai' | 'discord';
  status: 'ok' | 'error' | 'simulated';
  latencyMs?: number;
  detail: string;
  price?: number;
  checkedAt: string;
}

export type PngAlertPolicy = 'ready_caution' | 'all';

export interface RsiPoint {
  time: number;
  value: number;
}

export interface VolumePoint {
  time: number;
  volume: number;
  avgVolume: number;
  rvol: number;
  isSpike: boolean;
  buyRatioPct: number;
  sellRatioPct: number;
  deltaSign: 'buy' | 'sell';
}

export interface RsiDivergence {
  id: string;
  kind: 'bullish' | 'bearish';
  time: number;
  barIndex: number;
  price: number;
  prevPrice: number;
  rsi: number;
  prevRsi: number;
}

export interface QuantitativeOverlay {
  rsiSeries: RsiPoint[];
  volumeSeries: VolumePoint[];
  divergences: RsiDivergence[];
  currentRsi: number;
  currentRvol: number;
  avgBuyRatioPct: number;
  avgSellRatioPct: number;
  recentSpikes: number;
  lastDivergence: RsiDivergence | null;
}

export interface ZoneConfirmation {
  id: string;
  timeframe: 'M5' | 'M3' | 'M1';
  zoneType: 'OB Demanda' | 'OB Oferta' | 'EQH' | 'EQL';
  priceRangeLabel: string;
  direction: 'bullish' | 'bearish';
  rvol: number;
  hasVolumeSpike: boolean;
  buyPct: number;
  sellPct: number;
  divergenceLabel: string;
  hasAlignedDivergence: boolean;
  verdict: 'Confirmada' | 'En observación' | 'Filtrada';
  reason: string;
}

export interface MtfVerdict {
  state: 'long_aligned' | 'short_aligned' | 'wait_confirmation' | 'filtered_false';
  headline: string;
  summary: string;
  m5Bias: 'alcista' | 'bajista' | 'rango';
  m1Bias: 'alcista' | 'bajista' | 'rango';
  alignedZonesCount: number;
  filteredZonesCount: number;
}

export type AsiaPattern = 'Alcista' | 'Bajista' | 'Rango';

export type KairosScenario =
  | 'London Knockout'
  | 'Retail Heaven'
  | 'Asia Whipsaw / Cycle and Destroy'
  | 'Consolidación Post-Asia';

export type InducementTier = 'Mayor' | 'Medium' | 'Minor';

export type KairosTriggerKind =
  | 'Cierre de Vela'
  | 'Cierre de Zona'
  | 'Transición'
  | 'Ninguno';

export type KairosAlertState = 'READY' | 'WATCH' | 'CAUTION' | 'BLOCKED';

export interface KairosDailyLevels {
  dailyOpen: number | null;
  asiaHigh: number | null;
  asiaLow: number | null;
  asiaMidline: number | null;
  asiaIsPreviousSession: boolean;
  asiaHighSwept: boolean;
  asiaLowSwept: boolean;
  frankfurtSweptHigh: boolean;
  frankfurtSweptLow: boolean;
  pdh: number | null;
  pdl: number | null;
  wh: number | null;
  wl: number | null;
  htfEqh: number | null;
  htfEql: number | null;
}

export interface InducementEvent {
  id: string;
  tier: InducementTier;
  formation?: 'VOL/VEL' | 'Miniciclo AMD';
  label: string;
  price: number;
  direction: 'bullish_sweep' | 'bearish_sweep'; // bullish_sweep = swept low looking up; bearish_sweep = swept high looking down
  time: number;
  active: boolean;
}

export interface KairosVectorInfo {
  detected: boolean;
  direction: 'bullish' | 'bearish' | 'none';
  consecutiveBars: number;
  maxRvol: number;
  prioritizeS2d?: boolean;
  note: string;
}

export interface KairosTriggerInfo {
  kind: KairosTriggerKind;
  direction: 'long' | 'short' | 'none';
  confirmed: boolean;
  candleTime: number | null;
  poiId: string;
  poiLabel: string;
  detail: string;
}

export interface KairosAnalysis {
  levels: KairosDailyLevels;
  asiaPattern: AsiaPattern;
  scenario: KairosScenario;
  scenarioNote: string;
  inducements: InducementEvent[];
  dominantInducementTier: InducementTier | 'Ninguno';
  htfBlocked: boolean;
  htfBlockReason: string | null;
  pullbackTimingOk: boolean;
  pullbackTimingNote: string;
  vector: KairosVectorInfo;
  trigger: KairosTriggerInfo;
  alertState: KairosAlertState;
  actionShort: string;
  lastClosedCandleTime: number | null;
}

export type WatcherAiVerdict = 'Confirmar' | 'Observar' | 'Descartar';

export type WatcherAiFallback = 'block' | 'send_technical';

export interface WatcherAiReview {
  verdict: WatcherAiVerdict;
  summaryLines: string[];
  summaryText: string;
  reason: string;
  model: string;
  generatedAt: string;
  pair: string;
  execTf: '1m' | '3m';
  direction: 'long' | 'short' | 'none';
  closedCandleTime: number;
  degraded?: boolean;
  fallback?: boolean;
  cached?: boolean;
  aiError?: string;
  providerUsed?: 'gemini-primary' | 'cloud-secondary' | 'technical-only';
  failoverUsed?: boolean;
  aiUsage?: AiUsageSnapshot;
}

export interface WatcherStatusSnapshot {
  state: 'idle' | 'analyzing' | 'sent' | 'discarded' | 'blocked' | 'error';
  message: string;
  updatedAtUtc: string | null;
}

export interface KairosAlertLogEntry {
  id: string;
  timestampUtc: string;
  state: KairosAlertState;
  pair: string;
  execTf: '1m' | '3m';
  poiKey: string;
  status: 'enviada' | 'suprimida' | 'error' | 'prueba';
  detail: string;
  imageAttached?: boolean;
  aiVerdict?: WatcherAiVerdict | 'Sin resumen IA';
}

export type OrderBookMarket = 'futures' | 'spot';

export type OrderBookGrouping = 10 | 50 | 100 | 250;

export type OrderBookStatus = 'live' | 'degraded' | 'offline';

export type OrderBookFeedMode = 'FUTURES_LIVE' | 'SPOT_ONLY' | 'SIMULATED' | 'OFFLINE';

export interface ObiMetric {
  value: number; // -1 to +1: (bidVol - askVol) / (bidVol + askVol)
  pct: number; // -100 to +100
  bidVol: number;
  askVol: number;
  depthUsed: number;
  pressure: 'compra' | 'venta' | 'equilibrio';
}

export type CvdDivergenceKind =
  | 'bullish_absorption'
  | 'bearish_absorption'
  | 'none';

export interface CvdPoint {
  time: number;
  delta: number;
  cvd: number;
}

export interface CvdSummary {
  latest: number;
  deltaRecent: number;
  trend: 'alcista' | 'bajista' | 'lateral';
  divergence: CvdDivergenceKind;
  absorptionHint: string;
  pivotTime: number | null;
  recentPoints: CvdPoint[];
}

export interface OrderFlowSignalSummary {
  symbol: string;
  execTf: '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d';
  htfBias: 'alcista' | 'bajista' | 'rango';
  ltfBias: 'alcista' | 'bajista' | 'rango';
  amdPhase: string;
  inducement: string;
  pdZone: IctPdZone;
  pdPct: number;
  cisd: 'bullish' | 'bearish' | null;
  ifvg: 'bullish' | 'bearish' | null;
  cvd: {
    latest: number;
    deltaRecent: number;
    trend: CvdSummary['trend'];
    divergence: CvdDivergenceKind;
    absorptionHint: string;
  };
  obi: ObiMetric | null;
  keyLevels: {
    lastClose: number | null;
    dailyOpen: number | null;
    ah: number | null;
    al: number | null;
    aml: number | null;
    pdh: number | null;
    pdl: number | null;
    eqh: number | null;
    eql: number | null;
    obTop: number | null;
    obBottom: number | null;
  };
  confidence: {
    score: number; // 0-100
    label: 'baja' | 'media' | 'alta';
    reasons: string[];
  };
  feedMode: OrderBookFeedMode;
  isSimulated: boolean;
  timestampUtc: string;
  softFilter?: OrderFlowSoftFilterEvaluation;
}

export type OrderFlowSoftFilterDecision = 'full' | 'reduced' | 'skip';

export interface OrderFlowSoftFilterConfig {
  asset: string;
  deriv_symbol: DerivSymbol | string;
  enabled: boolean;
  mode: 'soft_filter';
  account_risk: {
    max_daily_loss_pct: number;
    max_total_drawdown_pct: number;
    caution_threshold_ratio: number;
  };
  fallback_mode: {
    allow_without_dom_or_tape: boolean;
    neutral_score: number;
    default_decision: 'full' | 'reduced';
    reduced_when_simulated: boolean;
  };
  scoring: {
    full_size_min_score: number;
    reduced_size_min_score: number;
    extreme_contradiction_skip_score: number;
    min_contradicting_pillars_for_skip: number;
  };
  absorption: {
    delta_div_lookback: number;
    min_imbalance_ratio: number;
    absorption_weight: number;
  };
  aggression: {
    tape_velocity_window_ms: number;
    spike_multiplier: number;
    aggression_weight: number;
  };
  exhaustion: {
    exhaustion_bars: number;
    vol_decay_threshold: number;
    exhaustion_weight: number;
  };
  balance: {
    vp_lookback_sessions: number;
    va_rejection_tolerance: number;
    balance_weight: number;
  };
  risk_base: {
    atr_multiplier: number;
    adjusted_breakeven: boolean;
    ema_fast: number;
    ema_slow: number;
    rsi_period: number;
  };
  optional_hooks: {
    vwap: {
      enabled: boolean;
      max_distance_pct: number;
      weight_bonus: number;
    };
    gamma: {
      enabled: boolean;
      positive_gamma_reversion_bias: boolean;
      negative_gamma_acceleration_bias: boolean;
      weight_bonus: number;
    };
  };
  resilience: {
    max_retries: number;
    base_delay_ms: number;
    max_delay_ms: number;
    jitter_ratio: number;
  };
}

export interface OrderFlowFootprintBar {
  time: number; // unix sec
  buyVolume: number;
  sellVolume: number;
  delta?: number;
  high?: number;
  low?: number;
  close?: number;
}

export interface OrderFlowTapeTrade {
  timeMs: number;
  price: number;
  qty: number;
  side: 'buy' | 'sell';
}

export interface OrderFlowVwapContext {
  vwap: number;
  upperBand?: number;
  lowerBand?: number;
}

export interface OrderFlowGammaContext {
  regime: 'positive' | 'negative' | 'neutral';
  netGex?: number;
  flipLevel?: number;
}

export interface OrderFlowAccountRiskState {
  daily_loss_pct?: number;
  total_drawdown_pct?: number;
}

export interface OrderFlowEvaluationContext {
  signal_id?: string;
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  smc_valid: boolean;
  technical_base?: {
    ema15?: number | null;
    ema50?: number | null;
    rsi14?: number | null;
    atr?: number | null;
    atr_stop_distance?: number | null;
    breakeven_ready?: boolean;
    breakeven_price?: number | null;
    has_liquidity_sweep?: boolean;
    in_order_block?: boolean;
  };
  account_risk?: OrderFlowAccountRiskState | null;
  candles: Candle[];
  in_ob_or_liquidity_zone?: boolean;
  feed_available?: boolean;
  feed_mode?: OrderBookFeedMode;
  is_synthetic_or_simulated?: boolean;
  footprint_bars?: OrderFlowFootprintBar[];
  tape_trades?: OrderFlowTapeTrade[];
  depth_bids?: Array<{ price: number; qty: number }>;
  depth_asks?: Array<{ price: number; qty: number }>;
  vwap_context?: OrderFlowVwapContext | null;
  gamma_context?: OrderFlowGammaContext | null;
  now_ms?: number;
}

export interface OrderFlowPillarScore {
  name: 'absorption' | 'aggression' | 'exhaustion' | 'balance';
  label: string;
  score: number; // 0..100
  weight: number;
  available: boolean;
  contradicting: boolean;
  detail: string;
}

export interface OrderFlowVolumeProfile {
  vah: number | null;
  poc: number | null;
  val: number | null;
  totalVolume: number;
  sessionsEvaluated: number;
  volumeSource?: 'real' | 'range_proxy';
}

export interface OrderFlowAuditRecord {
  signal_id: string;
  smc_valid: boolean;
  orderflow_score: number;
  fallback_used: boolean;
  decision: OrderFlowSoftFilterDecision;
  size_multiplier: number;
  reason: string;
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  timestamp_utc: string;
  account_risk_status?: 'ok' | 'caution' | 'breached';
  pillar_scores: {
    absorption: number;
    aggression: number;
    exhaustion: number;
    balance: number;
  };
}

export interface OrderFlowSoftFilterEvaluation {
  mode: 'ACTIVE_FLOW' | 'FALLBACK_MODE';
  fallback_used: boolean;
  smc_valid: boolean;
  technical_base_valid: boolean;
  orderflow_score: number; // 0..100
  decision: OrderFlowSoftFilterDecision;
  size_multiplier: number; // 1.0 | 0.65 | 0.5 | 0
  reason: string;
  account_risk_status: 'ok' | 'caution' | 'breached';
  pillars: {
    absorption: OrderFlowPillarScore;
    aggression: OrderFlowPillarScore;
    exhaustion: OrderFlowPillarScore;
    balance: OrderFlowPillarScore;
  };
  volume_profile: OrderFlowVolumeProfile;
  optional_hooks_applied: {
    vwap_active: boolean;
    vwap_adjustment: number;
    vwap_note: string | null;
    gamma_active: boolean;
    gamma_adjustment: number;
    gamma_note: string | null;
  };
  warnings: string[];
  audit: OrderFlowAuditRecord;
}

export interface OrderBookLevel {
  price: number;
  qty: number;
  notional: number;
  cumulativeQty: number;
  cumulativeNotional: number;
  depthPct: number;
  isWall: boolean;
}

export interface OrderBookImbalanceRange {
  rangePct: number;
  bidQty: number;
  askQty: number;
  bidNotional: number;
  askNotional: number;
  imbalancePct: number; // positive = bid heavy, negative = ask heavy
}

export type OrderBookWallStatus = 'nueva' | 'persistente' | 'retirada' | 'tocada';

export interface OrderBookWall {
  id: string;
  side: 'bid' | 'ask';
  price: number;
  distancePct: number;
  notional: number;
  peakNotional: number;
  ratioToMedian: number;
  seenCount: number;
  ageSec: number;
  status: OrderBookWallStatus;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface OrderBookDeltaWindow {
  windowSec: number;
  buyQty: number;
  sellQty: number;
  netQty: number;
  buyNotional: number;
  sellNotional: number;
  netNotional: number;
  buyPct: number;
  sellPct: number;
  tradeCount: number;
  coverageSec: number;
  available: boolean;
}

export interface OrderBookCompactSummary {
  market: OrderBookMarket;
  marketLabel: string;
  status: OrderBookStatus;
  midPrice: number;
  spreadUsd: number;
  spreadBps: number;
  imbalance05Pct: number;
  imbalance10Pct: number;
  nearestWallAbove: { price: number; notionalM: number; status: OrderBookWallStatus } | null;
  nearestWallBelow: { price: number; notionalM: number; status: OrderBookWallStatus } | null;
  delta1mNetNotionalK: number | null;
  delta5mNetNotionalK: number | null;
  delta1mBuyPct: number | null;
  delta5mBuyPct: number | null;
  obiTop30?: number | null;
  obiPressure?: ObiMetric['pressure'] | null;
  feedMode?: OrderBookFeedMode;
  updatedAt: string;
}

export type OrderBookTriggerSource = 'manual' | 'movement';

export interface OrderBookSnapshot {
  symbol: 'BTCUSDT';
  market: OrderBookMarket;
  marketLabel: string;
  status: OrderBookStatus;
  feedMode?: OrderBookFeedMode;
  notice?: string;
  group: OrderBookGrouping;
  cacheMs: number;
  cached: boolean;
  triggerSource: OrderBookTriggerSource;
  triggerReason?: string | null;
  fetchedAt: string;
  ageMs: number;
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadUsd: number;
  spreadBps: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  obi?: ObiMetric;
  imbalance: {
    pct05: OrderBookImbalanceRange;
    pct10: OrderBookImbalanceRange;
  };
  walls: {
    active: OrderBookWall[];
    vanished: OrderBookWall[];
    nearestAbove: OrderBookWall | null;
    nearestBelow: OrderBookWall | null;
  };
  delta: {
    m1: OrderBookDeltaWindow;
    m5: OrderBookDeltaWindow;
  };
  summary: OrderBookCompactSummary;
}

export type WatcherRadarOutcome =
  | 'enviada'
  | 'descartada_ia'
  | 'observar_ia'
  | 'bloqueada'
  | 'espera'
  | 'error'
  | 'sin_resumen_ia';

export interface WatcherRadarFilters {
  session: string;
  sessionOk: boolean;
  htfBlocked: boolean;
  htfReason: string | null;
  inducement: string;
  triggerKind: string;
  triggerDirection: string;
  triggerConfirmed: boolean;
}

export interface WatcherRadarEntry {
  id: string;
  timestampUtc: string;
  pair: string;
  execTf: '1m' | '3m';
  dataOrigin: 'real' | 'simulado';
  sourceLabel: string;
  closedCandleTimeUtc: string | null;
  closedPrice: number | null;
  alertState: KairosAlertState;
  filters: WatcherRadarFilters;
  outcome: WatcherRadarOutcome;
  reason: string;
  aiVerdict: WatcherAiVerdict | 'Sin resumen IA' | null;
  aiSummaryShort: string | null;
  orderBookTriggered: boolean;
  orderBookStatus: 'ok' | 'error' | 'omitido';
}

export interface WatcherTelemetrySnapshot {
  latest: WatcherRadarEntry | null;
  history: WatcherRadarEntry[];
}

export type EntryConfirmationState =
  | 'CANDIDATA_A_VERIFICAR'
  | 'CONFIRMADA'
  | 'RETEST_ZONA'
  | 'INVALIDADA'
  | 'EJECUTADA';

export type EntryConfirmationSide = 'LONG' | 'SHORT';

export interface EntryPreTradeSnapshot {
  capturedAtUtc: string;
  biasHtf: 'alcista' | 'bajista' | 'rango';
  biasLtf: 'alcista' | 'bajista' | 'rango';
  lastStructure: {
    kind: string;
    direction: 'bullish' | 'bearish';
    price: number;
    time: number;
  } | null;
  liquidityPools: Array<{
    type: string;
    price: number;
    swept: boolean;
  }>;
  activeFvgs: Array<{
    direction: 'bullish' | 'bearish';
    bottom: number;
    top: number;
    midpoint: number;
    mitigation: string;
  }>;
  activeOrderBlocks: Array<{
    direction: 'bullish' | 'bearish';
    bottom: number;
    top: number;
    impulsePct: number;
  }>;
  pdZone: string;
  pdPct: number;
  cisd: 'bullish' | 'bearish' | null;
  ifvg: 'bullish' | 'bearish' | null;
  cvdDelta: number;
  cvdDivergence: CvdDivergenceKind;
  obi: number | null;
  contextCandles: Candle[];
}

export interface EntryConfirmationRecord {
  id: string;
  symbol: string;
  tf: Timeframe;
  side: EntryConfirmationSide;
  state: EntryConfirmationState;
  timestampUtc: string;
  candleTime: number;
  entryPrice: number | null;
  zoneLow: number;
  zoneHigh: number;
  retestZone: string;
  retestCondition: string;
  invalidationPrice: number;
  tp1: number;
  tp2: number;
  cvdDelta: number;
  cvdDivergence: CvdDivergenceKind;
  obi: number | null;
  htfBias: 'alcista' | 'bajista' | 'rango';
  ltfBias: 'alcista' | 'bajista' | 'rango';
  smcPhase: string;
  feedMode: OrderBookFeedMode;
  isSimulated: boolean;
  aiStatus: string;
  aiNote?: string | null;
  reason: string;
  exitPrice?: number | null;
  exitTime?: number | null;
  closedReason?: 'SL' | 'TP1' | 'TP2' | 'INVALIDADA' | null;
  failureDiagnosis?: string | null;
  preTradeSnapshot?: EntryPreTradeSnapshot | null;
  softFilter?: OrderFlowSoftFilterEvaluation;
}

export interface DiscordConsultExchange {
  id: string;
  source: 'discord' | 'panel';
  question: string;
  answer: string;
  model: string;
  fallback: boolean;
  cached: boolean;
  timestampUtc: string;
}

export interface DiscordCommandsStatus {
  webhookConfigured: boolean;
  publicKeyConfigured: boolean;
  appIdConfigured: boolean;
  interactionsReady: boolean;
  contextHydrated: boolean;
  contextUpdatedAtUtc: string | null;
  commands: Array<{ name: string; description: string; deferred: boolean }>;
  lastExchange: DiscordConsultExchange | null;
  history: DiscordConsultExchange[];
}

export type CapitalRiskUnit = 'USD' | 'PCT';

export interface CapitalRiskConfig {
  initialCapitalUsd: number;
  profitTargetPct: number;
  dailyDrawdownLimitPct: number;
  maxDrawdownLimitPct: number;
  riskPerTradePct: number;
  leverage: number;
}

export interface DailyEquityBar {
  dateUtc: string; // YYYY-MM-DD
  trades: number;
  wins: number;
  losses: number;
  winratePct: number;
  pnlUsd: number;
  pnlPct: number;
  startBalanceUsd: number;
  endBalanceUsd: number;
  dailyDrawdownUsd: number;
  dailyDrawdownPct: number;
}

export interface CapitalRiskSummary {
  config: CapitalRiskConfig;
  balanceUsd: number;
  equityUsd: number;
  uplUsd: number;
  uplPct: number;
  realizedPnlUsd: number;
  totalReturnPct: number;
  profitTargetUsd: number;
  targetProgressPct: number; // clamped 0..100 for circular gauge arc
  targetCompletionPct: number; // signed exact % of profit target achieved
  highWaterMarkUsd: number;
  currentDailyDrawdownUsd: number;
  currentDailyDrawdownPct: number;
  maxDailyDrawdownUsd: number;
  maxDailyDrawdownPct: number;
  dailyDrawdownLimitUsd: number;
  currentTotalDrawdownUsd: number;
  currentTotalDrawdownPct: number;
  maxTotalDrawdownUsd: number;
  maxTotalDrawdownPct: number;
  maxDrawdownLimitUsd: number;
  marginUsedUsd: number;
  marginLevelPct: number | null;
  openPositionsCount: number;
  closedTradesCount: number;
  winsCount: number;
  lossesCount: number;
  tp1Count: number;
  tp2Count: number;
  candidatesCount: number;
  invalidatedCount: number;
  winratePct: number;
  startingDayEquityUsd: number;
  dataSourceMode: 'radar_confirmations' | 'bot_executions';
  dataSourceLabel: string;
  magicNumberFilter?: string | null;
  dailySeries: DailyEquityBar[];
  currentDateUtc: string;
  updatedAtUtc: string;
}

export type AdaptiveFilterAction = 'BLOCK' | 'INVERT_DIRECTION' | 'HOLD';

export interface AdaptiveFilterContextConditions {
  session_utc: string;
  atr_regime: string;
  ema_alignment: string;
  rsi_band: string;
}

export interface AdaptiveFilterRuleJson {
  pattern_signature: string;
  failures_window: number;
  action: AdaptiveFilterAction;
  cooldown_minutes: number;
  context_conditions: AdaptiveFilterContextConditions;
  confidence_notes: string;
  requires_backtest_validation: boolean;
}

export interface AdaptiveRuleOosValidation {
  evaluatedAtUtc: string;
  datasetLabel: string;
  timeframe: '1m' | '3m' | '5m' | string;
  oosTrades: number;
  oosWins: number;
  oosLosses: number;
  oosWinRate: number;
  oosProfitFactor: number | null;
  oosNetR: number;
  baselineOosTrades: number;
  baselineOosProfitFactor: number | null;
  baselineOosNetR: number;
  passedThreshold: boolean; // requires oosTrades >= 20 && oosProfitFactor >= 1.35
  appliedMode: 'BLOCK' | 'INVERT_DIRECTION';
  summary: string;
}

export interface AuditedTradeRecord {
  id: string;
  source: 'radar' | 'imported_json' | 'imported_csv';
  symbol: string;
  timeframe: '1m' | '3m' | '5m' | '15m' | '1h' | string;
  direction: 'long' | 'short';
  outcome: 'win' | 'loss' | 'open';
  closedReason?: 'SL' | 'TP1' | 'TP2' | 'TP' | 'INVALIDADA' | 'BE' | string;
  timestampSec: number;
  timestampUtc: string;
  timestampGmt3: string;
  sessionUtc: string;
  sessionGmt3: string;
  hourUtc: number;
  hourGmt3: number;
  entryPrice: number;
  exitPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  rMultiple: number;
  pnlUsd?: number | null;
  spreadBps?: number | null;
  spreadAbnormal: boolean;
  patternSignature: string;
  hasBos: boolean;
  hasLiquiditySweep: boolean;
  hasUnmitigatedFvg: boolean;
  ema15?: number | null;
  ema50?: number | null;
  emaAlignment: string;
  rsi14?: number | null;
  rsiBand: string;
  atr?: number | null;
  atrRatio?: number | null;
  atrRegime: string;
  enrichedFromCandles: boolean;
  notes?: string;
}

export interface AuditPatternSummary {
  patternSignature: string;
  total: number;
  closed: number;
  wins: number;
  lossesSl: number;
  openCount: number;
  winRatePct: number;
  profitFactor: number | null;
  netR: number;
  topHoursUtc: Array<{ label: string; total: number; wins: number; losses: number; winRatePct: number }>;
  topHoursGmt3: Array<{ label: string; total: number; wins: number; losses: number; winRatePct: number }>;
  spreadAbnormalCount: number;
}

export interface AuditContextComparisonRow {
  patternSignature: string;
  dimension: 'session_utc' | 'atr_regime' | 'ema_alignment' | 'rsi_band';
  dimensionLabel: string;
  bucketValue: string;
  bucketGmt3Hint?: string;
  total: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number | null;
  netR: number;
  status: 'worked' | 'failed' | 'neutral' | 'insufficient';
}

export interface AuditRuleProposal {
  id: string;
  patternSignature: string;
  candidateHypothesis: AdaptiveFilterAction;
  rule: AdaptiveFilterRuleJson;
  bestPositiveContext: string | null;
  worstFailureContext: string | null;
  totalSample: number;
  failuresInContext: number;
  contextWinRatePct: number;
  contextProfitFactor: number | null;
  positiveContextWinRatePct: number | null;
  positiveContextProfitFactor: number | null;
  overfittingRisks: string[];
  minValidationRequirement: string;
  oosValidation: AdaptiveRuleOosValidation | null;
  promotedToProduction: boolean;
}

export interface QuantAuditReport {
  generatedAtUtc: string;
  scopeLabel: string;
  totalRecordsInLedger: number;
  auditedClosedCount: number;
  winsCount: number;
  lossesSlCount: number;
  openCount: number;
  overallWinRatePct: number;
  overallProfitFactor: number | null;
  overallNetR: number;
  patterns: AuditPatternSummary[];
  contextComparisons: AuditContextComparisonRow[];
  proposals: AuditRuleProposal[];
  globalOverfittingWarnings: string[];
  strictTextReport: string;
}

export interface QuantAuditAiSynthesis {
  executiveSummary: string;
  contextInsights: string[];
  overfittingCaution: string;
  promotionVerdict: string;
  model: string;
  providerUsed?: 'gemini-primary' | 'cloud-secondary' | 'technical-only';
  failoverUsed?: boolean;
  fallback?: boolean;
  cached?: boolean;
  aiError?: string;
  generatedAt: string;
}

export type AppView =
  | 'terminal'
  | 'mtf'
  | 'orderbook'
  | 'radar'
  | 'auditoria'
  | 'backtest'
  | 'ai'
  | 'apis'
  | 'console'
  | 'export';

