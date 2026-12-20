import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Loader2, Lock, PauseCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { loginWithPasscode, setupPasscode } from '../lib/auth';

interface AccessGateProps {
  loading: boolean;
  setupNeeded: boolean;
  paused: boolean;
  source: 'env' | 'runtime' | 'none';
  error: string | null;
  onAuthenticated: (source: 'env' | 'runtime', paused: boolean) => void;
  onRetryStatus: () => void;
  onSwitchToSetup: () => void;
}

export function AccessGate({
  loading,
  setupNeeded,
  paused,
  source,
  error,
  onAuthenticated,
  onRetryStatus,
  onSwitchToSetup,
}: AccessGateProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const trimmed = passcode.trim();

    if (setupNeeded) {
      if (trimmed.length < 8) {
        setLocalError('Elegí una clave personal de al menos 8 caracteres.');
        return;
      }
      if (trimmed !== confirmPasscode.trim()) {
        setLocalError('Las dos claves no coinciden.');
        return;
      }
      setSubmitting(true);
      try {
        const res = await setupPasscode(trimmed);
        setPasscode('');
        setConfirmPasscode('');
        onAuthenticated(res.source, res.paused);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : 'No se pudo activar la clave.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!trimmed) {
      setLocalError('Ingresá tu clave personal.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await loginWithPasscode(trimmed);
      setPasscode('');
      onAuthenticated(res.source, res.paused);
    } catch (err) {
      const typed = err as Error & { setupNeeded?: boolean };
      if (typed.setupNeeded) {
        onSwitchToSetup();
      }
      setLocalError(typed.message || 'Clave incorrecta.');
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = localError || error;

  return (
    <div className="min-h-screen bg-[#07080D] text-[#E5E9F0] flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-xl bg-[#0E1118] border border-slate-800 flex items-center justify-center">
            {paused ? (
              <PauseCircle className="w-5 h-5 text-amber-400" />
            ) : (
              <Lock className="w-5 h-5 text-[#00F5D4]" />
            )}
          </div>
          <div>
            <h1 className="font-[var(--font-display)] text-xl font-bold tracking-tight text-slate-100">
              Meridian SMC
            </h1>
            <p className="text-xs text-slate-400">
              {paused ? 'Servicio pausado temporalmente' : 'Acceso personal privado'}
            </p>
          </div>
        </div>

        <section className="rounded-xl border neon-cyan bg-[#0E1118] p-6 space-y-5">
          {loading ? (
            <div className="flex items-center justify-center gap-2.5 py-8 text-xs text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-[#00F5D4]" />
              Verificando estado del servidor…
            </div>
          ) : paused ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200 leading-relaxed">
                El interruptor <span className="font-mono font-semibold">SERVICE_PAUSED=true</span>{' '}
                está activo en el servidor. Ningún endpoint de mercado, Gemini, Deriv o Discord se
                ejecuta mientras esté en pausa.
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Para reactivarlo, cambiá <span className="font-mono text-slate-200">SERVICE_PAUSED=false</span>{' '}
                en tu panel de hosting (Cloud Run / variables de entorno) y recargá el estado.
              </p>
              <button
                type="button"
                onClick={onRetryStatus}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-100 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Volver a comprobar estado
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  {setupNeeded ? 'Configurar clave personal (primer arranque)' : 'Desbloquear terminal'}
                </h2>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {setupNeeded
                    ? 'Todavía no hay ACCESS_PASSCODE definida en el entorno. Definí una clave temporal en memoria para este arranque o cargá ACCESS_PASSCODE en tus secretos del servidor.'
                    : `Verificación activa en el servidor (${source === 'env' ? 'variable ACCESS_PASSCODE' : 'clave en memoria de esta sesión'}). El token de sesión vive solo en memoria de esta pestaña.`}
                </p>
              </div>

              <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
                <div>
                  <label htmlFor="access-passcode" className="block text-xs text-slate-400 mb-1.5">
                    {setupNeeded ? 'Nueva clave personal (mín. 8 caracteres)' : 'Clave personal'}
                  </label>
                  <div className="relative">
                    <input
                      id="access-passcode"
                      type={showPasscode ? 'text' : 'password'}
                      autoComplete={setupNeeded ? 'new-password' : 'current-password'}
                      autoFocus
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                      placeholder={setupNeeded ? 'Ej: mi-clave-privada-2026' : 'Ingresá tu clave'}
                      className="w-full rounded-lg border border-slate-800 bg-[#07080D] pl-3 pr-9 py-2.5 text-sm font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-blue-500/70"
                    />
                    <button
                      type="button"
                      aria-label={showPasscode ? 'Ocultar clave' : 'Mostrar clave'}
                      onClick={() => setShowPasscode((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
                    >
                      {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {setupNeeded && (
                  <div>
                    <label
                      htmlFor="access-passcode-confirm"
                      className="block text-xs text-slate-400 mb-1.5"
                    >
                      Repetir clave personal
                    </label>
                    <input
                      id="access-passcode-confirm"
                      type={showPasscode ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={confirmPasscode}
                      onChange={(e) => setConfirmPasscode(e.target.value)}
                      placeholder="Repetí la misma clave"
                      className="w-full rounded-lg border border-slate-800 bg-[#07080D] px-3 py-2.5 text-sm font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-blue-500/70"
                    />
                  </div>
                )}

                {displayError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
                    {displayError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-lg btn-neon-primary disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                  {setupNeeded ? 'Activar clave y entrar' : 'Entrar al terminal'}
                </button>
              </form>
            </>
          )}
        </section>

        <p className="text-[11px] text-slate-500 text-center mt-5">
          Los secretos de Gemini, Discord y Deriv se leen exclusivamente en el servidor.
        </p>
      </div>
    </div>
  );
}
