// Personal session token lives strictly in JS memory (never localStorage/sessionStorage).
let sessionToken: string | null = null;
const unauthorizedListeners = new Set<() => void>();
const pausedListeners = new Set<() => void>();

export interface AuthStatusResponse {
  required: boolean;
  configured: boolean;
  setupNeeded: boolean;
  source: 'env' | 'runtime' | 'none';
  paused: boolean;
  authenticated: boolean;
}

export function getAuthToken(): string | null {
  return sessionToken;
}

export function setAuthToken(token: string | null): void {
  sessionToken = token && token.trim() ? token.trim() : null;
}

export function clearAuthToken(): void {
  sessionToken = null;
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function onServicePaused(listener: () => void): () => void {
  pausedListeners.add(listener);
  return () => {
    pausedListeners.delete(listener);
  };
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (sessionToken) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  const res = await fetch(input, { ...init, headers });

  if (res.status === 401 && !input.startsWith('/api/auth/')) {
    sessionToken = null;
    for (const cb of unauthorizedListeners) cb();
  } else if (res.status === 503 && !input.startsWith('/api/auth/')) {
    const cloned = res.clone();
    const data = (await cloned.json().catch(() => null)) as { paused?: boolean } | null;
    if (data?.paused) {
      for (const cb of pausedListeners) cb();
    }
  }

  return res;
}

export async function fetchAuthStatus(): Promise<AuthStatusResponse> {
  const res = await authFetch('/api/auth/status');
  if (!res.ok) {
    throw new Error(`No se pudo consultar el estado de acceso (HTTP ${res.status}).`);
  }
  return (await res.json()) as AuthStatusResponse;
}

export async function setupPasscode(passcode: string): Promise<{ source: 'runtime'; paused: boolean }> {
  const res = await fetch('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    source?: 'runtime';
    paused?: boolean;
    error?: string;
  };
  if (!res.ok || !data.token) {
    throw new Error(data.error || `No se pudo configurar la clave (HTTP ${res.status}).`);
  }
  setAuthToken(data.token);
  return { source: 'runtime', paused: Boolean(data.paused) };
}

export async function loginWithPasscode(
  passcode: string,
): Promise<{ source: 'env' | 'runtime'; paused: boolean; setupNeeded?: boolean }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    source?: 'env' | 'runtime';
    paused?: boolean;
    setupNeeded?: boolean;
    error?: string;
  };
  if (!res.ok || !data.token) {
    const err = new Error(data.error || `Acceso denegado (HTTP ${res.status}).`) as Error & {
      setupNeeded?: boolean;
    };
    err.setupNeeded = data.setupNeeded;
    throw err;
  }
  setAuthToken(data.token);
  return { source: data.source || 'env', paused: Boolean(data.paused) };
}

export async function logoutSession(): Promise<void> {
  const token = sessionToken;
  sessionToken = null;
  if (!token) return;
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Session token already cleared locally
  }
}
