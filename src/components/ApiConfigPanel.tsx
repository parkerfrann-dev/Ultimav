import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  Power,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  AiProviderMode,
  AiUsageSnapshot,
  ConnectionCheckResult,
  DerivAccountMode,
  DerivAccountProfile,
  DerivConnectionState,
  DerivSymbol,
  PngAlertPolicy,
  ServerStatus,
} from '../types/market';
import type { AIProviderSystemConfig, AIProviderType } from '../lib/aiProviderRouter';
import {
  DERIV_PAT_APP_ID,
  DERIV_WS_PUBLIC_URL,
  buildDerivPublicWsUrl,
  diagnoseDerivTokenIssue,
  isDerivOAuthToken,
  isValidDerivAppId,
  normalizeDerivAppId,
  normalizeDerivBearerToken,
  type DerivAuthMode,
} from '../lib/derivWsClient';
import { formatDerivMoney, getActiveAccountId } from '../lib/derivTrading';
import {
  discoverDerivAccounts,
  setServerAiProviderMode,
  testApiConnection,
  testBrowserDerivConnection,
} from '../lib/marketApi';
import { authFetch } from '../lib/auth';

interface ApiConfigPanelProps {
  serverStatus: ServerStatus;
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  isMtfSimulated: boolean;
  btcSourceLabel: string;
  dxySourceLabel: string;
  autoAlertsEnabled: boolean;
  onToggleAutoAlerts: (enabled: boolean) => void;
  attachChartPng: boolean;
  onToggleAttachChartPng: (enabled: boolean) => void;
  pngPolicy: PngAlertPolicy;
  onChangePngPolicy: (policy: PngAlertPolicy) => void;
  sendingTestAlert: boolean;
  testAlertFeedback: { type: 'ok' | 'error'; text: string } | null;
  onSendTestAlert: () => void;
  onApplyAndRefreshDeriv: () => void;
  derivConnection: DerivConnectionState | null;
  derivAccountProfile: DerivAccountProfile;
  onChangeDerivAccountProfile: (next: DerivAccountProfile) => void;
  preferBinanceBackup: boolean;
  onTogglePreferBinanceBackup: (enabled: boolean) => void;
  onUpdateDerivCredentials: (creds: {
    apiToken?: string;
    accountId?: string;
    accountMode?: DerivAccountMode;
    patAppId?: string;
    authMode?: DerivAuthMode;
    clearToken?: boolean;
  }) => Promise<{ ok: boolean; status: string; detail: string }>;
  aiMasterEnabled: boolean;
  onToggleAiMaster: (enabled: boolean) => void;
  aiUsage: AiUsageSnapshot | null;
}

function StatusBadge({
  loading,
  result,
  fallbackLabel,
}: {
  loading: boolean;
  result?: ConnectionCheckResult | null;
  fallbackLabel: string;
}) {
  if (loading) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-blue-400 font-medium">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        Probando…
      </span>
    );
  }
  if (!result) {
    return <span className="text-xs text-slate-400 font-medium">{fallbackLabel}</span>;
  }
  if (result.status === 'ok') {
    return (
      <span className="text-xs font-mono font-semibold text-emerald-400">
        OK{result.latencyMs !== undefined ? ` · ${result.latencyMs}ms` : ''}
      </span>
    );
  }
  if (result.status === 'simulated') {
    return (
      <span className="text-xs font-mono font-semibold text-amber-400">
        Simulado{result.latencyMs !== undefined ? ` · ${result.latencyMs}ms` : ''}
      </span>
    );
  }
  return <span className="text-xs font-mono font-semibold text-rose-400">Error</span>;
}

export function ApiConfigPanel({
  serverStatus,
  symbol,
  execInterval,
  isMtfSimulated,
  btcSourceLabel,
  dxySourceLabel,
  autoAlertsEnabled,
  onToggleAutoAlerts,
  attachChartPng,
  onToggleAttachChartPng,
  pngPolicy,
  onChangePngPolicy,
  sendingTestAlert,
  testAlertFeedback,
  onSendTestAlert,
  onApplyAndRefreshDeriv,
  derivConnection,
  derivAccountProfile,
  onChangeDerivAccountProfile,
  preferBinanceBackup,
  onTogglePreferBinanceBackup,
  onUpdateDerivCredentials,
  aiMasterEnabled,
  onToggleAiMaster,
  aiUsage,
}: ApiConfigPanelProps) {
  const [testingDeriv, setTestingDeriv] = useState(false);
  const [derivResult, setDerivResult] = useState<ConnectionCheckResult | null>(null);
  const [showDerivToken, setShowDerivToken] = useState(false);
  const [savingDeriv, setSavingDeriv] = useState(false);
  const [detectingAccounts, setDetectingAccounts] = useState(false);
  const [providerMode, setProviderMode] = useState<AiProviderMode>(
    () => aiUsage?.providerMode ?? 'auto',
  );
  const [savingProviderMode, setSavingProviderMode] = useState(false);

  useEffect(() => {
    if (aiUsage?.providerMode) {
      setProviderMode(aiUsage.providerMode);
    }
  }, [aiUsage?.providerMode]);

  const handleChangeProviderMode = async (nextMode: AiProviderMode) => {
    setProviderMode(nextMode);
    setSavingProviderMode(true);
    try {
      const updated = await setServerAiProviderMode(nextMode);
      if (updated?.providerMode) {
        setProviderMode(updated.providerMode);
      }
    } finally {
      setSavingProviderMode(false);
    }
  };

  type MainProviderChoice = 'extra' | 'openrouter' | 'deepseek' | 'custom';
  const [selectedAiTab, setSelectedAiTab] = useState<MainProviderChoice>('openrouter');
  const [aiConfig, setAiConfig] = useState<AIProviderSystemConfig | null>(null);
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [providerTestResults, setProviderTestResults] = useState<
    Record<string, { ok: boolean; detail: string; statusCode?: number; latencyMs?: number }>
  >({});
  const [resetFeedback, setResetFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [showKey, setShowKey] = useState<Record<string, boolean>>({});

  useEffect(() => {
    authFetch('/api/ai/config')
      .then((res) => res.json())
      .then((data) => {
        if (data?.config) {
          setAiConfig(data.config);
          if (['extra', 'openrouter', 'deepseek', 'custom'].includes(data.config.activeProvider)) {
            setSelectedAiTab(data.config.activeProvider as MainProviderChoice);
          }
        }
      })
      .catch((err) => {
        console.error('[AI Config Load Error]:', err);
      });
  }, []);

  const handleSaveAiProviderConfig = async (nextConfig: AIProviderSystemConfig) => {
    setAiConfig(nextConfig);
    try {
      const res = await authFetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextConfig),
      });
      const data = await res.json();
      if (data?.config) {
        setAiConfig(data.config);
      }
    } catch (err) {
      console.error('[AI Save Config Error]:', err);
    }
  };

  const handleActivateProvider = async (provider: MainProviderChoice) => {
    if (!aiConfig) return;
    const nextProviders = { ...aiConfig.providers };
    for (const p of Object.keys(nextProviders) as AIProviderType[]) {
      nextProviders[p] = { ...nextProviders[p], enabled: p === provider };
    }
    const next: AIProviderSystemConfig = {
      ...aiConfig,
      activeProvider: provider,
      providers: nextProviders,
    };
    setSelectedAiTab(provider);
    await handleSaveAiProviderConfig(next);
  };

  const handleResetAi = async () => {
    console.log('[AI Reset] Limpiando estado local y credenciales guardadas...');
    try {
      // 1. Limpiar localStorage de credenciales / estados de IA
      try {
        const toDelete: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (
            key &&
            (key.toLowerCase().includes('ai') ||
              key.toLowerCase().includes('provider') ||
              key.toLowerCase().includes('openrouter') ||
              key.toLowerCase().includes('deepseek'))
          ) {
            toDelete.push(key);
          }
        }
        toDelete.forEach((k) => window.localStorage.removeItem(k));
        console.log('[AI Reset] Claves eliminadas de localStorage:', toDelete);
      } catch (storageErr) {
        console.warn('[AI Reset] Fallo limpiando localStorage:', storageErr);
      }

      // 2. Llamada real al backend para limpiar en memoria
      const res = await authFetch('/api/ai/reset', { method: 'POST' });
      const data = await res.json();
      console.log('[AI Reset] Servidor confirmó reset:', data);

      if (data?.config) {
        setAiConfig(data.config);
        setSelectedAiTab('openrouter');
      }
      setProviderTestResults({});
      setResetFeedback({
        type: 'ok',
        text: 'Módulo de IA reseteado. Credenciales y estado eliminados exitosamente.',
      });
      setTimeout(() => setResetFeedback(null), 5000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[AI Reset Error]:', msg);
      setResetFeedback({
        type: 'error',
        text: `Error al resetear: ${msg}`,
      });
      setTimeout(() => setResetFeedback(null), 6000);
    }
  };

  const handleTestProviderConnection = async (provider: MainProviderChoice) => {
    const slot = aiConfig?.providers[provider] ?? { apiKey: '', model: '', baseUrl: '', enabled: false };
    console.log(`[AI Test Request] Disparando prueba de conexión para ${provider.toUpperCase()}:`, {
      provider,
      model: slot.model,
      baseUrl: slot.baseUrl,
      hasKey: Boolean(slot.apiKey),
    });

    setTestingProvider(provider);
    setProviderTestResults((prev) => ({
      ...prev,
      [provider]: { ok: false, detail: 'Enviando petición de prueba al endpoint real…' },
    }));

    try {
      const res = await authFetch('/api/ai/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          apiKey: slot.apiKey,
          model: slot.model,
          baseUrl: slot.baseUrl,
        }),
      });

      const data = await res.json().catch(() => ({ ok: false, detail: 'Respuesta no parseable del servidor' }));
      if (!res.ok || !data.ok) {
        const errorDetail = data.detail || `Error HTTP ${res.status}: ${res.statusText || 'Petición rechazada'}`;
        console.error(`[AI Test Error] ${provider.toUpperCase()} (HTTP ${res.status}):`, errorDetail, data);
        setProviderTestResults((prev) => ({
          ...prev,
          [provider]: {
            ok: false,
            statusCode: data.statusCode || res.status,
            detail: errorDetail,
          },
        }));
      } else {
        console.log(`[AI Test Success] ${provider.toUpperCase()} (HTTP 200):`, data);
        setProviderTestResults((prev) => ({
          ...prev,
          [provider]: {
            ok: true,
            statusCode: 200,
            latencyMs: data.latencyMs,
            detail: data.detail || `Conexión con ${provider.toUpperCase()} exitosa (${data.latencyMs}ms)`,
          },
        }));
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`[AI Test Exception] ${provider.toUpperCase()}:`, errorMsg);
      setProviderTestResults((prev) => ({
        ...prev,
        [provider]: {
          ok: false,
          detail: `Error de red local: ${errorMsg}`,
        },
      }));
    } finally {
      setTestingProvider(null);
    }
  };

  // Local controlled inputs so clearing/editing App ID or API Token never snaps back or resets on connect
  const [demoAccountIdInput, setDemoAccountIdInput] = useState<string>(
    () => derivAccountProfile.demoAccountId,
  );
  const [realAccountIdInput, setRealAccountIdInput] = useState<string>(
    () => derivAccountProfile.realAccountId,
  );
  const [appIdInput, setAppIdInput] = useState<string>(
    () => derivAccountProfile.appId || DERIV_PAT_APP_ID,
  );
  const [apiTokenInput, setApiTokenInput] = useState<string>(
    () => derivAccountProfile.apiToken || '',
  );
  const dirtyFieldsRef = useRef<{
    demoAccountId: boolean;
    realAccountId: boolean;
    appId: boolean;
    apiToken: boolean;
  }>({
    demoAccountId: false,
    realAccountId: false,
    appId: false,
    apiToken: false,
  });

  useEffect(() => {
    if (!dirtyFieldsRef.current.demoAccountId) {
      setDemoAccountIdInput(derivAccountProfile.demoAccountId);
    }
  }, [derivAccountProfile.demoAccountId]);

  useEffect(() => {
    if (!dirtyFieldsRef.current.realAccountId) {
      setRealAccountIdInput(derivAccountProfile.realAccountId);
    }
  }, [derivAccountProfile.realAccountId]);

  useEffect(() => {
    if (!dirtyFieldsRef.current.appId && derivAccountProfile.appId) {
      setAppIdInput(derivAccountProfile.appId);
    }
  }, [derivAccountProfile.appId]);

  useEffect(() => {
    if (!dirtyFieldsRef.current.apiToken) {
      setApiTokenInput(derivAccountProfile.apiToken || '');
    }
  }, [derivAccountProfile.apiToken]);

  const [testingBackup, setTestingBackup] = useState(false);
  const [backupResult, setBackupResult] = useState<ConnectionCheckResult | null>(null);

  const [testingAi, setTestingAi] = useState(false);
  const [aiResult, setAiResult] = useState<ConnectionCheckResult | null>(null);

  const isRealMode = derivAccountProfile.accountMode === 'real';
  const cleanAppId = normalizeDerivAppId(appIdInput) || DERIV_PAT_APP_ID;
  const appIdValid = isValidDerivAppId(cleanAppId);
  const localProfileSnapshot: DerivAccountProfile = {
    ...derivAccountProfile,
    demoAccountId: demoAccountIdInput,
    realAccountId: realAccountIdInput,
    appId: appIdInput,
    apiToken: apiTokenInput,
  };
  const activeAccountId = normalizeDerivAppId(getActiveAccountId(localProfileSnapshot));
  const normalizedToken = normalizeDerivBearerToken(apiTokenInput);
  const hasToken = Boolean(normalizedToken);
  const isOAuth = hasToken && isDerivOAuthToken(normalizedToken);
  const requiresAppId = !isOAuth;
  const tokenDiagnostic = hasToken ? diagnoseDerivTokenIssue(normalizedToken) : null;
  const discoveredAccounts = derivAccountProfile.discoveredAccounts ?? [];
  const hasUnsavedCreds =
    dirtyFieldsRef.current.appId ||
    dirtyFieldsRef.current.apiToken ||
    dirtyFieldsRef.current.demoAccountId ||
    dirtyFieldsRef.current.realAccountId;
  const resolvedEndpointPreview = hasToken
    ? `POST /accounts/${activeAccountId || '{auto}'}/otp (${isOAuth ? 'OAuth Bearer' : `PAT · Deriv-App-ID: ${cleanAppId}`})`
    : appIdValid
      ? buildDerivPublicWsUrl(cleanAppId)
      : DERIV_WS_PUBLIC_URL;

  const updateAccountMode = (nextMode: DerivAccountMode) => {
    onChangeDerivAccountProfile({
      ...derivAccountProfile,
      accountMode: nextMode,
      demoAccountId: normalizeDerivAppId(demoAccountIdInput),
      realAccountId: normalizeDerivAppId(realAccountIdInput),
      appId: normalizeDerivAppId(appIdInput) || derivAccountProfile.appId || DERIV_PAT_APP_ID,
      apiToken: normalizeDerivBearerToken(apiTokenInput),
    });
  };

  const handleTestDeriv = async () => {
    setTestingDeriv(true);
    try {
      const res = await testBrowserDerivConnection({
        symbol,
        interval: execInterval,
      });
      setDerivResult(res.check);
    } finally {
      setTestingDeriv(false);
    }
  };

  const handleDetectAccounts = async () => {
    const cleanToken = normalizeDerivBearerToken(apiTokenInput);
    const cleanLocalAppId = normalizeDerivAppId(appIdInput) || DERIV_PAT_APP_ID;
    const cleanDemoId = normalizeDerivAppId(demoAccountIdInput);
    const cleanRealId = normalizeDerivAppId(realAccountIdInput);

    if (!cleanToken) {
      setDerivResult({
        service: 'deriv',
        status: 'error',
        detail: 'Ingresá tu API Token (PAT con scope trade u OAuth) antes de detectar cuentas.',
        checkedAt: new Date().toISOString(),
      });
      return;
    }
    if (!isDerivOAuthToken(cleanToken) && !isValidDerivAppId(cleanLocalAppId)) {
      setDerivResult({
        service: 'deriv',
        status: 'error',
        detail: `App ID de Deriv inválido ("${cleanLocalAppId}"). Es obligatorio para PAT (ej. ${DERIV_PAT_APP_ID}).`,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    // Keep cleaned values in local state & persist before calling Deriv
    setApiTokenInput(cleanToken);
    setAppIdInput(cleanLocalAppId);
    setDemoAccountIdInput(cleanDemoId);
    setRealAccountIdInput(cleanRealId);
    dirtyFieldsRef.current = {
      demoAccountId: false,
      realAccountId: false,
      appId: false,
      apiToken: false,
    };
    onChangeDerivAccountProfile({
      ...derivAccountProfile,
      appId: cleanLocalAppId,
      apiToken: cleanToken,
      demoAccountId: cleanDemoId,
      realAccountId: cleanRealId,
    });

    setDetectingAccounts(true);
    try {
      const { accounts, selected } = await discoverDerivAccounts({
        token: cleanToken,
        patAppId: cleanLocalAppId,
        accountMode: derivAccountProfile.accountMode,
        preferredAccountId:
          (derivAccountProfile.accountMode === 'real' ? cleanRealId : cleanDemoId) || undefined,
      });
      const demoAcc = accounts.find((a) => a.accountType === 'demo');
      const realAcc = accounts.find((a) => a.accountType === 'real');
      const nextDemo = demoAcc?.accountId || cleanDemoId;
      const nextReal = realAcc?.accountId || cleanRealId;
      setDemoAccountIdInput(nextDemo);
      setRealAccountIdInput(nextReal);
      setAppIdInput(cleanLocalAppId);
      setApiTokenInput(cleanToken);
      onChangeDerivAccountProfile({
        ...derivAccountProfile,
        appId: cleanLocalAppId,
        apiToken: cleanToken,
        demoAccountId: nextDemo,
        realAccountId: nextReal,
        discoveredAccounts: accounts,
      });
      if (accounts.length === 0) {
        setDerivResult({
          service: 'deriv',
          status: 'error',
          detail:
            'Deriv respondió correctamente pero no devolvió cuentas Options asociadas a este token.',
          checkedAt: new Date().toISOString(),
        });
      } else {
        const list = accounts
          .map((a) => `${a.accountId} (${a.accountType.toUpperCase()})`)
          .join(', ');
        setDerivResult({
          service: 'deriv',
          status: 'ok',
          detail: `Detectadas ${accounts.length} cuenta(s): ${list}.${selected ? ` Activa: ${selected.accountId}.` : ''}`,
          checkedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      setDerivResult({
        service: 'deriv',
        status: 'error',
        detail:
          err instanceof Error
            ? err.message
            : 'No se pudieron obtener las cuentas desde api.derivws.com.',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setDetectingAccounts(false);
    }
  };

  const handleSaveDerivCredentials = async (clearToken = false) => {
    const nextToken = clearToken ? '' : normalizeDerivBearerToken(apiTokenInput);
    const nextIsOAuth = Boolean(nextToken && isDerivOAuthToken(nextToken));
    const rawTrimmedAppId = normalizeDerivAppId(appIdInput);
    const nextAppId = rawTrimmedAppId || DERIV_PAT_APP_ID;
    const nextDemoId = normalizeDerivAppId(demoAccountIdInput);
    const nextRealId = normalizeDerivAppId(realAccountIdInput);
    const nextActiveAccountId = derivAccountProfile.accountMode === 'real' ? nextRealId : nextDemoId;

    if (!nextIsOAuth && !isValidDerivAppId(nextAppId)) {
      setDerivResult({
        service: 'deriv',
        status: 'error',
        detail: `App ID de Deriv inválido ("${nextAppId}"). Es obligatorio para PAT (ej. ${DERIV_PAT_APP_ID}).`,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    // Update local state & persist immediately so connecting never resets the form inputs
    setApiTokenInput(nextToken);
    setAppIdInput(nextIsOAuth && !rawTrimmedAppId ? '' : nextAppId);
    setDemoAccountIdInput(nextDemoId);
    setRealAccountIdInput(nextRealId);
    dirtyFieldsRef.current = {
      demoAccountId: false,
      realAccountId: false,
      appId: false,
      apiToken: false,
    };
    onChangeDerivAccountProfile({
      ...derivAccountProfile,
      demoAccountId: nextDemoId,
      realAccountId: nextRealId,
      appId: nextAppId,
      apiToken: nextToken,
    });

    setSavingDeriv(true);
    try {
      const effectiveMode: DerivAuthMode = nextToken ? 'pat_otp' : 'public';
      const res = await onUpdateDerivCredentials({
        authMode: effectiveMode,
        accountMode: derivAccountProfile.accountMode,
        accountId: nextActiveAccountId,
        patAppId: nextIsOAuth && !rawTrimmedAppId ? '' : nextAppId,
        apiToken: nextToken,
        clearToken,
      });
      // Re-assert local inputs in case an async listener triggered while connecting
      setApiTokenInput(nextToken);
      setAppIdInput(nextIsOAuth && !rawTrimmedAppId ? '' : nextAppId);
      setDerivResult({
        service: 'deriv',
        status: res.ok ? 'ok' : 'error',
        detail: res.detail,
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setSavingDeriv(false);
    }
  };

  const handleTestBackup = async () => {
    setTestingBackup(true);
    try {
      const res = await testApiConnection({ service: 'market_backup' });
      setBackupResult(res);
    } finally {
      setTestingBackup(false);
    }
  };

  const handleTestAi = async () => {
    setTestingAi(true);
    try {
      const res = await testApiConnection({ service: 'ai' });
      setAiResult(res);
    } finally {
      setTestingAi(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-800/80 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-[var(--font-display)] text-xl font-semibold text-slate-100">
            Configuración de APIs y conexiones
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Todas las claves y webhooks se leen exclusivamente desde variables de entorno en{' '}
            <span className="font-mono text-slate-300">server.ts</span>. El navegador nunca recibe
            ni almacena credenciales.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
          <ShieldCheck className="w-4 h-4" />
          Acceso privado:{' '}
          {serverStatus.authSource === 'env'
            ? 'ACCESS_PASSCODE (env)'
            : serverStatus.authSource === 'runtime'
              ? 'Clave en memoria'
              : 'Sin definir'}
        </span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
        {/* 1. Deriv Feed */}
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/70 flex items-center justify-between gap-2">
            <div>
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Deriv WebSocket (Motor M1 / M3 / M5)
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Conexión directa navegador · Activo: {symbol} ({execInterval.toUpperCase()})
              </p>
            </div>
            <StatusBadge
              loading={testingDeriv}
              result={derivResult}
              fallbackLabel={isMtfSimulated ? 'Simulado' : 'Listo'}
            />
          </div>

          <div className="p-5 space-y-4">
            <div className="divide-y divide-slate-800/60 text-xs">
              <div className="flex items-center justify-between gap-2 py-2">
                <span className="text-slate-400">Cuenta activa / Balance</span>
                <span className="flex items-center gap-2 font-mono">
                  <span
                    className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${
                      isRealMode
                        ? 'border-rose-500/60 bg-rose-500/20 text-rose-200'
                        : 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                    }`}
                  >
                    {isRealMode ? 'REAL' : 'DEMO'}
                  </span>
                  <span className="text-slate-100">
                    {derivConnection?.balance !== null && derivConnection?.balance !== undefined
                      ? formatDerivMoney(derivConnection.balance, derivConnection.currency || 'USD')
                      : '—'}
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 py-2">
                <span className="text-slate-400">Endpoint WebSocket</span>
                <span className="font-mono text-slate-200 text-right break-all">
                  {derivConnection?.endpoint || serverStatus.derivEndpoint || resolvedEndpointPreview}{' '}
                  <span className="text-slate-500">(api.derivws.com)</span>
                </span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">Estabilidad / Respaldo</span>
                <span
                  className={`font-mono ${
                    derivConnection?.status === 'ok'
                      ? 'text-emerald-400'
                      : derivConnection?.status === 'error'
                        ? 'text-rose-400'
                        : 'text-amber-300'
                  }`}
                >
                  {derivConnection?.usingBinanceBackup
                    ? 'Respaldo Binance activo (BTC)'
                    : derivConnection?.reconnecting
                      ? `Reconectando en 3s (#${derivConnection.reconnectAttempts ?? 1})`
                      : derivConnection?.status === 'ok'
                        ? 'OK (ping 30s · reconexión 3s)'
                        : derivConnection?.status === 'error'
                          ? 'Error aislado (M1 protegido)'
                          : 'Degradado / En espera'}
                </span>
              </div>
            </div>

            {/* Persistent Account Mode Selector, Account IDs, App ID & Token */}
            <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3 space-y-3 text-xs">
              <div className="space-y-1.5">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400">
                  Selector de cuenta (autentica con el Account ID del modo activo)
                </span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => updateAccountMode('demo')}
                    className={`rounded-lg border px-3 py-2 text-center text-xs font-semibold transition-colors cursor-pointer ${
                      !isRealMode
                        ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                        : 'border-slate-700 bg-[#0E1118] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Modo Demo (DOT / VRTC)
                  </button>
                  <button
                    type="button"
                    onClick={() => updateAccountMode('real')}
                    className={`rounded-lg border px-3 py-2 text-center text-xs font-semibold transition-colors cursor-pointer ${
                      isRealMode
                        ? 'border-rose-500 bg-rose-500/20 text-rose-200'
                        : 'border-slate-700 bg-[#0E1118] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Modo Real (ROT / CR)
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="block text-[10px] text-emerald-300/90">
                    Account ID Demo (auto o DOT... / VRTC...)
                  </span>
                  <input
                    type="text"
                    value={demoAccountIdInput}
                    onChange={(e) => {
                      dirtyFieldsRef.current.demoAccountId = true;
                      setDemoAccountIdInput(e.target.value);
                    }}
                    onBlur={(e) => {
                      const cleaned = normalizeDerivAppId(e.target.value);
                      setDemoAccountIdInput(cleaned);
                      dirtyFieldsRef.current.demoAccountId = false;
                      onChangeDerivAccountProfile({
                        ...derivAccountProfile,
                        demoAccountId: cleaned,
                        realAccountId: normalizeDerivAppId(realAccountIdInput),
                        appId: normalizeDerivAppId(appIdInput) || derivAccountProfile.appId || DERIV_PAT_APP_ID,
                        apiToken: normalizeDerivBearerToken(apiTokenInput),
                      });
                    }}
                    placeholder="Auto-detectar o DOT90004580"
                    className={`w-full rounded-md border bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none ${
                      !isRealMode
                        ? 'border-emerald-500/60 focus:border-emerald-400'
                        : 'border-slate-700 focus:border-blue-500'
                    }`}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="block text-[10px] text-rose-300/90">
                    Account ID Real (auto o ROT... / CR...)
                  </span>
                  <input
                    type="text"
                    value={realAccountIdInput}
                    onChange={(e) => {
                      dirtyFieldsRef.current.realAccountId = true;
                      setRealAccountIdInput(e.target.value);
                    }}
                    onBlur={(e) => {
                      const cleaned = normalizeDerivAppId(e.target.value);
                      setRealAccountIdInput(cleaned);
                      dirtyFieldsRef.current.realAccountId = false;
                      onChangeDerivAccountProfile({
                        ...derivAccountProfile,
                        demoAccountId: normalizeDerivAppId(demoAccountIdInput),
                        realAccountId: cleaned,
                        appId: normalizeDerivAppId(appIdInput) || derivAccountProfile.appId || DERIV_PAT_APP_ID,
                        apiToken: normalizeDerivBearerToken(apiTokenInput),
                      });
                    }}
                    placeholder="Auto-detectar o CR1234567"
                    className={`w-full rounded-md border bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none ${
                      isRealMode
                        ? 'border-rose-500/60 focus:border-rose-400'
                        : 'border-slate-700 focus:border-blue-500'
                    }`}
                  />
                </label>
              </div>

              {discoveredAccounts.length > 0 && (
                <div className="space-y-1.5">
                  <span className="block text-[10px] text-slate-400">
                    Cuentas obtenidas de api.derivws.com (clic para seleccionar):
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {discoveredAccounts.map((acc) => {
                      const isDemoAcc = acc.accountType === 'demo';
                      const isSelected = acc.accountId === activeAccountId;
                      return (
                        <button
                          key={acc.accountId}
                          type="button"
                          onClick={() => {
                            const nextDemo = isDemoAcc ? acc.accountId : normalizeDerivAppId(demoAccountIdInput);
                            const nextReal = !isDemoAcc ? acc.accountId : normalizeDerivAppId(realAccountIdInput);
                            dirtyFieldsRef.current.demoAccountId = false;
                            dirtyFieldsRef.current.realAccountId = false;
                            setDemoAccountIdInput(nextDemo);
                            setRealAccountIdInput(nextReal);
                            onChangeDerivAccountProfile({
                              ...derivAccountProfile,
                              accountMode: acc.accountType,
                              demoAccountId: nextDemo,
                              realAccountId: nextReal,
                              appId: normalizeDerivAppId(appIdInput) || derivAccountProfile.appId || DERIV_PAT_APP_ID,
                              apiToken: normalizeDerivBearerToken(apiTokenInput),
                            });
                          }}
                          className={`rounded-md border px-2 py-1 text-[10px] font-mono transition-colors cursor-pointer ${
                            isSelected
                              ? isDemoAcc
                                ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100'
                                : 'border-rose-400 bg-rose-500/25 text-rose-100'
                              : 'border-slate-700 bg-[#0E1118] text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          <span className="font-semibold">{acc.accountId}</span>
                          <span className="ml-1 opacity-75">
                            {isDemoAcc ? 'DEMO' : 'REAL'}
                            {acc.source === 'legacy' ? ' · legacy' : ''}
                            {acc.balance !== null ? ` · $${acc.balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <label className="block space-y-1">
                <span className="block text-[10px] text-slate-400">
                  App ID ({requiresAppId ? 'obligatorio para PAT' : 'opcional para OAuth'}, ej. {DERIV_PAT_APP_ID})
                </span>
                <input
                  type="text"
                  value={appIdInput}
                  onChange={(e) => {
                    dirtyFieldsRef.current.appId = true;
                    setAppIdInput(e.target.value);
                  }}
                  onBlur={(e) => {
                    const cleaned = normalizeDerivAppId(e.target.value);
                    const finalAppId = cleaned || DERIV_PAT_APP_ID;
                    setAppIdInput(cleaned || (requiresAppId ? DERIV_PAT_APP_ID : ''));
                    dirtyFieldsRef.current.appId = false;
                    onChangeDerivAccountProfile({
                      ...derivAccountProfile,
                      demoAccountId: normalizeDerivAppId(demoAccountIdInput),
                      realAccountId: normalizeDerivAppId(realAccountIdInput),
                      appId: finalAppId,
                      apiToken: normalizeDerivBearerToken(apiTokenInput),
                    });
                  }}
                  placeholder={DERIV_PAT_APP_ID}
                  className={`w-full rounded-md border bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none ${
                    !requiresAppId || appIdValid
                      ? 'border-slate-700 focus:border-blue-500'
                      : 'border-rose-500/70 focus:border-rose-400'
                  }`}
                />
              </label>

              <label className="block space-y-1">
                <span className="block text-[10px] text-slate-400">
                  API Token (debe tener permisos <strong className="text-slate-200">Read</strong> y{' '}
                  <strong className="text-slate-200">Trade</strong> · vacío = feed público sin authorize)
                </span>
                <div className="relative flex items-center">
                  <input
                    type={showDerivToken ? 'text' : 'password'}
                    value={apiTokenInput}
                    onChange={(e) => {
                      dirtyFieldsRef.current.apiToken = true;
                      setApiTokenInput(e.target.value);
                    }}
                    onBlur={(e) => {
                      const cleaned = normalizeDerivBearerToken(e.target.value);
                      setApiTokenInput(cleaned);
                      dirtyFieldsRef.current.apiToken = false;
                      onChangeDerivAccountProfile({
                        ...derivAccountProfile,
                        demoAccountId: normalizeDerivAppId(demoAccountIdInput),
                        realAccountId: normalizeDerivAppId(realAccountIdInput),
                        appId: normalizeDerivAppId(appIdInput) || derivAccountProfile.appId || DERIV_PAT_APP_ID,
                        apiToken: cleaned,
                      });
                    }}
                    placeholder="pat_... (persistente localmente en tu navegador)"
                    className="w-full rounded-md border border-slate-700 bg-[#0E1118] pl-2.5 pr-9 py-1.5 font-mono text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowDerivToken((prev) => !prev)}
                    aria-label={showDerivToken ? 'Ocultar token' : 'Mostrar token'}
                    className="absolute right-2 text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    {showDerivToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
                {tokenDiagnostic?.summary && (
                  <p className="text-[10px] text-amber-300 leading-snug">
                    {tokenDiagnostic.summary}
                  </p>
                )}
                {hasUnsavedCreds && (
                  <p className="text-[10px] text-blue-300/90 leading-snug">
                    Tenés cambios sin guardar — salí del campo o hacé clic en «Guardar y conectar».
                  </p>
                )}
                <span className="block text-[10px] text-slate-500">
                  Se limpia automáticamente (espacios, saltos de línea, comillas y prefijo Bearer) y se envía solo a api.derivws.com.
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={savingDeriv || detectingAccounts}
                  onClick={() => void handleSaveDerivCredentials(false)}
                  className={`rounded-md border px-3 py-1.5 text-[11px] font-semibold cursor-pointer disabled:opacity-60 ${
                    isRealMode
                      ? 'border-rose-500/60 bg-rose-500/20 hover:bg-rose-500/30 text-rose-100'
                      : 'border-emerald-500/60 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-100'
                  }`}
                >
                  {savingDeriv
                    ? 'Conectando…'
                    : `Guardar y conectar ${isRealMode ? 'REAL' : 'DEMO'}`}
                </button>
                <button
                  type="button"
                  disabled={savingDeriv || detectingAccounts || !hasToken}
                  onClick={() => void handleDetectAccounts()}
                  className="rounded-md border border-blue-500/50 bg-blue-500/15 hover:bg-blue-500/25 disabled:opacity-50 px-2.5 py-1.5 text-[11px] font-medium text-blue-100 cursor-pointer"
                >
                  {detectingAccounts ? 'Detectando…' : 'Detectar cuentas'}
                </button>
                <button
                  type="button"
                  disabled={savingDeriv || detectingAccounts}
                  onClick={() => void handleSaveDerivCredentials(true)}
                  className="rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer"
                >
                  Limpiar token (modo público)
                </button>
              </div>
            </div>

            {(derivResult ||
              derivConnection?.status === 'error' ||
              Boolean(derivConnection?.lastError)) && (
              <div
                className={`rounded-lg border px-3.5 py-2.5 text-xs break-words space-y-1 ${
                  derivResult?.status === 'ok' && !derivConnection?.lastError
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                }`}
              >
                {derivConnection?.lastError && (
                  <p className="font-mono text-[11px] text-rose-200">
                    Error WS: {derivConnection.lastError}
                  </p>
                )}
                {(derivResult?.detail || derivConnection?.detail) &&
                  derivResult?.detail !== derivConnection?.lastError &&
                  derivConnection?.detail !== derivConnection?.lastError && (
                    <p>{derivResult?.detail || derivConnection?.detail}</p>
                  )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleTestDeriv()}
                disabled={testingDeriv}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-60 transition-colors cursor-pointer"
              >
                <PlugZap className="w-3.5 h-3.5" />
                Probar conexión
              </button>
              <button
                type="button"
                onClick={onApplyAndRefreshDeriv}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 transition-colors cursor-pointer"
              >
                Sincronizar M1/M3
              </button>
            </div>
          </div>
        </section>

        {/* 2. Market Backup (Binance + Yahoo DXY) */}
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/70 flex items-center justify-between gap-2">
            <div>
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Respaldo de Mercado (Binance / DXY)
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Feeds públicos consultados únicamente vía proxy en el servidor.
              </p>
            </div>
            <StatusBadge
              loading={testingBackup}
              result={backupResult}
              fallbackLabel={btcSourceLabel}
            />
          </div>

          <div className="p-5 space-y-4">
            <div className="divide-y divide-slate-800/60 text-xs">
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">BTCUSDT / ETHUSDT (Binance)</span>
                <span className="font-mono text-slate-200">{btcSourceLabel}</span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">DX-Y.NYB (Yahoo Finance)</span>
                <span className="font-mono text-slate-200">{dxySourceLabel}</span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">Fallback local</span>
                <span className="text-slate-500">Solo visual (auto-alertas bloqueadas)</span>
              </div>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#07080D] px-3 py-2 text-xs text-slate-200 cursor-pointer">
              <span>Priorizar Binance como motor principal en BTC/ETH</span>
              <input
                type="checkbox"
                checked={preferBinanceBackup}
                onChange={(e) => onTogglePreferBinanceBackup(e.target.checked)}
                className="accent-[#00F5D4] w-4 h-4 cursor-pointer"
              />
            </label>

            {backupResult && (
              <div
                className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                  backupResult.status === 'ok'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    : backupResult.status === 'simulated'
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                }`}
              >
                {backupResult.detail}
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleTestBackup()}
              disabled={testingBackup}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-60 transition-colors cursor-pointer"
            >
              <PlugZap className="w-3.5 h-3.5" />
              Probar conexión
            </button>
          </div>
        </section>

        {/* 3. Discord Webhook */}
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/70 flex items-center justify-between gap-2">
            <div>
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Discord Webhook (Alertas Kairos + PNG)
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                POST /api/discord · Solo cierre de vela, cooldown 5 min y sin datos simulados.
              </p>
            </div>
            <span
              className={`text-xs font-mono font-semibold ${
                serverStatus.discordEnvConfigured ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {serverStatus.discordEnvConfigured ? 'Env OK' : 'No configurado'}
            </span>
          </div>

          <div className="p-5 space-y-4">
            <div className="divide-y divide-slate-800/60 text-xs">
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">Variable de entorno</span>
                <span className="font-mono text-slate-200">DISCORD_WEBHOOK_URL</span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-slate-400">Estado en servidor</span>
                <span
                  className={
                    serverStatus.discordEnvConfigured ? 'text-emerald-400' : 'text-amber-400'
                  }
                >
                  {serverStatus.discordEnvConfigured
                    ? 'Activa (URL validada en backend)'
                    : 'Pendiente en .env / hosting'}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                role="switch"
                aria-checked={autoAlertsEnabled && !isMtfSimulated}
                disabled={isMtfSimulated}
                onClick={() => onToggleAutoAlerts(!autoAlertsEnabled)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  autoAlertsEnabled && !isMtfSimulated
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700 bg-[#151924] text-slate-400'
                }`}
              >
                Auto-alertas: {isMtfSimulated ? 'BLOQUEADAS' : autoAlertsEnabled ? 'ACTIVAS' : 'PAUSADAS'}
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={attachChartPng && !isMtfSimulated}
                disabled={isMtfSimulated}
                onClick={() => onToggleAttachChartPng(!attachChartPng)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  attachChartPng && !isMtfSimulated
                    ? 'border-blue-500/50 bg-blue-500/15 text-blue-300'
                    : 'border-slate-700 bg-[#151924] text-slate-400'
                }`}
              >
                PNG: {attachChartPng && !isMtfSimulated ? 'SÍ' : 'NO'}
              </button>

              <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[#07080D] border border-slate-800">
                {(
                  [
                    ['ready_caution', 'Solo READY/CAUTION'],
                    ['all', 'Todas'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => onChangePngPolicy(k)}
                    className={`px-2 py-1 text-[11px] rounded-md transition-colors cursor-pointer ${
                      pngPolicy === k ? 'bg-slate-700 text-slate-100 font-medium' : 'text-slate-400'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            {testAlertFeedback && (
              <div
                className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                  testAlertFeedback.type === 'ok'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                }`}
              >
                {testAlertFeedback.text}
              </div>
            )}

            <button
              type="button"
              onClick={onSendTestAlert}
              disabled={sendingTestAlert || !serverStatus.discordEnvConfigured}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              {sendingTestAlert ? 'Enviando prueba…' : 'Probar alerta Kairos'}
            </button>
          </div>
        </section>

        {/* 4. AI Multi-Provider Module (Extra, OpenRouter, Custom, DeepSeek) */}
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden lg:col-span-2">
          <div className="px-5 py-4 border-b border-slate-800/70 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#00F5D4]" />
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  Módulo de IA Multi-Proveedor
                </h2>
                <span className="rounded-md border border-[#00F5D4]/40 bg-[#00F5D4]/10 px-2 py-0.5 text-[10px] font-mono font-bold text-[#00F5D4]">
                  ACTIVO: {(aiConfig?.activeProvider ?? 'openrouter').toUpperCase()}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-1">
                Selector exclusivo: cada proveedor cuenta con su propio formulario y botón de prueba real sin restricciones de estado previo.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleResetAi()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/15 hover:bg-rose-500/25 px-3 py-1.5 text-xs font-semibold text-rose-200 transition-colors cursor-pointer"
                title="Limpiar localStorage, credenciales guardadas y restablecer estado de IA a cero"
              >
                <RotateCcw className="w-3.5 h-3.5 text-rose-300" />
                Resetear IA
              </button>
            </div>
          </div>

          <div className="p-5 space-y-5">
            {resetFeedback && (
              <div
                className={`rounded-lg border px-4 py-2.5 text-xs flex items-center gap-2 ${
                  resetFeedback.type === 'ok'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                }`}
              >
                {resetFeedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                )}
                <span>{resetFeedback.text}</span>
              </div>
            )}

            {/* Selector de Proveedor: Extra, OpenRouter, Custom, DeepSeek */}
            <div>
              <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Selector de Proveedor
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(
                  [
                    {
                      id: 'extra' as const,
                      label: 'Extra',
                      badge: 'Flexible',
                      desc: 'Slot proxy / OpenAI compatible',
                      defaultModel: 'openai/gpt-4o-mini',
                      defaultBaseUrl: 'https://openrouter.ai/api/v1/chat/completions',
                    },
                    {
                      id: 'openrouter' as const,
                      label: 'OpenRouter',
                      badge: 'Gateway',
                      desc: 'DeepSeek, Claude, Llama 3',
                      defaultModel: 'deepseek/deepseek-chat',
                      defaultBaseUrl: 'https://openrouter.ai/api/v1/chat/completions',
                    },
                    {
                      id: 'custom' as const,
                      label: 'Custom',
                      badge: 'Local / Ollama',
                      desc: 'Servidor local o propio',
                      defaultModel: 'llama3',
                      defaultBaseUrl: 'http://localhost:11434/v1/chat/completions',
                    },
                    {
                      id: 'deepseek' as const,
                      label: 'DeepSeek',
                      badge: 'API Directa',
                      desc: 'api.deepseek.com oficial',
                      defaultModel: 'deepseek-chat',
                      defaultBaseUrl: 'https://api.deepseek.com/chat/completions',
                    },
                  ] as const
                ).map((item) => {
                  const isSelectedTab = selectedAiTab === item.id;
                  const isSystemActive = aiConfig?.activeProvider === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedAiTab(item.id)}
                      className={`rounded-xl border p-3 text-left transition-all cursor-pointer relative ${
                        isSelectedTab
                          ? 'border-[#00F5D4] bg-[#00F5D4]/15 shadow-[0_0_15px_rgba(0,245,212,0.15)]'
                          : 'border-slate-800 bg-[#07080D] hover:border-slate-700 hover:bg-[#0E1118]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 mb-1">
                        <span
                          className={`text-xs font-bold ${
                            isSelectedTab ? 'text-[#00F5D4]' : 'text-slate-100'
                          }`}
                        >
                          {item.label}
                        </span>
                        {isSystemActive && (
                          <span className="rounded bg-[#00F5D4]/20 border border-[#00F5D4]/50 px-1 py-0.2 text-[9px] font-mono font-bold text-[#00F5D4]">
                            ACTIVO
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-slate-400 line-clamp-1">{item.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Formulario individual del proveedor seleccionado */}
            {(() => {
              const currentChoice = selectedAiTab;
              const slot = aiConfig?.providers[currentChoice] ?? {
                apiKey: '',
                model: currentChoice === 'deepseek' ? 'deepseek-chat' : currentChoice === 'custom' ? 'llama3' : 'deepseek/deepseek-chat',
                baseUrl: currentChoice === 'deepseek' ? 'https://api.deepseek.com/chat/completions' : currentChoice === 'custom' ? 'http://localhost:11434/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions',
                enabled: false,
              };
              const isSelectedActive = aiConfig?.activeProvider === currentChoice;
              const testResult = providerTestResults[currentChoice];
              const isTesting = testingProvider === currentChoice;
              const showPassword = showKey[currentChoice] ?? false;

              const defaultPlaceholderKey =
                currentChoice === 'openrouter'
                  ? 'sk-or-v1-...'
                  : currentChoice === 'deepseek'
                    ? 'sk-...'
                    : currentChoice === 'custom'
                      ? 'api-key-opcional-o-vacia'
                      : 'sk-...';

              return (
                <div className="rounded-xl border border-slate-800 bg-[#07080D] p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800/80">
                    <div>
                      <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                        <span>Configuración de {currentChoice.toUpperCase()}</span>
                        {isSelectedActive ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Proveedor Activo
                          </span>
                        ) : null}
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Edita la API Key, el modelo y la URL base con total libertad.
                      </p>
                    </div>

                    {!isSelectedActive ? (
                      <button
                        type="button"
                        onClick={() => void handleActivateProvider(currentChoice)}
                        className="rounded-lg border border-[#00F5D4]/60 bg-[#00F5D4]/15 hover:bg-[#00F5D4]/25 text-[#00F5D4] font-semibold px-3 py-1.5 text-xs transition-colors cursor-pointer"
                      >
                        Activar como proveedor principal
                      </button>
                    ) : (
                      <span className="rounded-lg border border-emerald-500/50 bg-emerald-500/20 text-emerald-200 font-semibold px-3 py-1.5 text-xs">
                        ✓ Seleccionado en bot
                      </span>
                    )}
                  </div>

                  {/* Inputs totalmente editables */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    <label className="block space-y-1 md:col-span-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">
                        API Key {currentChoice === 'custom' ? '(Opcional)' : '(Obligatoria)'}
                      </span>
                      <div className="relative flex items-center">
                        <input
                          type={showPassword ? 'text' : 'password'}
                          value={slot.apiKey}
                          onChange={(e) => {
                            if (!aiConfig) return;
                            const val = e.target.value;
                            const next: AIProviderSystemConfig = {
                              ...aiConfig,
                              providers: {
                                ...aiConfig.providers,
                                [currentChoice]: { ...slot, apiKey: val },
                              },
                            };
                            setAiConfig(next);
                          }}
                          onBlur={() => {
                            if (aiConfig) void handleSaveAiProviderConfig(aiConfig);
                          }}
                          placeholder={defaultPlaceholderKey}
                          className="w-full rounded-md border border-slate-700 bg-[#0E1118] pl-2.5 pr-8 py-2 font-mono text-xs text-slate-100 focus:outline-none focus:border-[#00F5D4]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowKey((prev) => ({ ...prev, [currentChoice]: !prev[currentChoice] }))}
                          aria-label={showPassword ? 'Ocultar API key' : 'Mostrar API key'}
                          className="absolute right-2 text-slate-400 hover:text-slate-200 cursor-pointer"
                        >
                          {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </label>

                    <label className="block space-y-1 md:col-span-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">
                        Modelo
                      </span>
                      <input
                        type="text"
                        value={slot.model}
                        onChange={(e) => {
                          if (!aiConfig) return;
                          const val = e.target.value;
                          const next: AIProviderSystemConfig = {
                            ...aiConfig,
                            providers: {
                              ...aiConfig.providers,
                              [currentChoice]: { ...slot, model: val },
                            },
                          };
                          setAiConfig(next);
                        }}
                        onBlur={() => {
                          if (aiConfig) void handleSaveAiProviderConfig(aiConfig);
                        }}
                        placeholder={
                          currentChoice === 'deepseek'
                            ? 'deepseek-chat'
                            : currentChoice === 'custom'
                              ? 'llama3'
                              : 'deepseek/deepseek-chat'
                        }
                        className="w-full rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-2 font-mono text-xs text-slate-100 focus:outline-none focus:border-[#00F5D4]"
                      />
                    </label>

                    <label className="block space-y-1 md:col-span-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400">
                        Base URL / Endpoint
                      </span>
                      <input
                        type="text"
                        value={slot.baseUrl || ''}
                        onChange={(e) => {
                          if (!aiConfig) return;
                          const val = e.target.value;
                          const next: AIProviderSystemConfig = {
                            ...aiConfig,
                            providers: {
                              ...aiConfig.providers,
                              [currentChoice]: { ...slot, baseUrl: val },
                            },
                          };
                          setAiConfig(next);
                        }}
                        onBlur={() => {
                          if (aiConfig) void handleSaveAiProviderConfig(aiConfig);
                        }}
                        placeholder="https://..."
                        className="w-full rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-2 font-mono text-xs text-slate-100 focus:outline-none focus:border-[#00F5D4]"
                      />
                    </label>
                  </div>

                  {/* Acciones y Botón de prueba sin bloqueo */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleTestProviderConnection(currentChoice)}
                        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg btn-neon-primary transition-colors cursor-pointer"
                      >
                        {isTesting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <PlugZap className="w-3.5 h-3.5 text-black" />
                        )}
                        {isTesting ? 'Probando en tiempo real…' : `Probar conexión (${currentChoice.toUpperCase()})`}
                      </button>

                      {aiConfig && (
                        <button
                          type="button"
                          onClick={() => void handleSaveAiProviderConfig(aiConfig)}
                          className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 transition-colors cursor-pointer"
                        >
                          Guardar cambios
                        </button>
                      )}
                    </div>

                    <span className="text-[11px] text-slate-500">
                      Envía ping real al endpoint configurado sin bloquear por estado previo.
                    </span>
                  </div>

                  {/* Diagnóstico en pantalla de errores o éxito reales */}
                  {testResult && (
                    <div
                      className={`rounded-lg border p-3.5 text-xs font-mono space-y-1.5 transition-all ${
                        testResult.ok
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                          : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold flex items-center gap-1.5">
                          {testResult.ok ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                          ) : (
                            <AlertCircle className="w-4 h-4 text-rose-400" />
                          )}
                          {testResult.ok
                            ? `ÉXITO: ${currentChoice.toUpperCase()} respondió correctamente (${testResult.latencyMs ?? 0}ms)`
                            : `ERROR EN ${currentChoice.toUpperCase()}${testResult.statusCode ? ` (HTTP ${testResult.statusCode})` : ''}`}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {new Date().toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="text-[11px] break-all whitespace-pre-wrap">{testResult.detail}</p>
                      {!testResult.ok && (
                        <p className="text-[10px] text-rose-300/80">
                          Consola de navegador y servidor registraron la traza completa para auditoría.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        </section>
      </div>
    </div>
  );
}
