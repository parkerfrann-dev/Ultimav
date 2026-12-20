export type AiProviderMode = 'auto' | 'gemini_only' | 'cloud_first';

export type SecondaryProviderKind = 'anthropic_claude' | 'openai_compatible' | 'gemini_lite';

export interface SecondaryAiConfig {
  apiKey: string | null;
  baseUrl: string | null;
  model: string;
  mode: 'external_cloud' | 'gemini_lite';
  providerKind: SecondaryProviderKind;
  label: string;
}

export const DEFAULT_AI_TIMEOUTS_MS = {
  analysis: 50_000,
  analysisClient: 78_000,
  watcher: 22_000,
  watcherRetry: 18_000,
  watcherClient: 42_000,
  audit: 35_000,
  auditClient: 60_000,
  consult: 22_000,
  healthCheck: 40_000,
  secondary: 22_000,
  secondaryAnalysis: 25_000,
  secondaryWatcher: 18_000,
} as const;

export function sanitizeModelName(raw?: string | null): string {
  return (raw ?? '').replace(/,\s*$/, '').trim();
}

const PLACEHOLDER_KEYS = new Set([
  'my_gemini_api_key',
  'my_ai_secondary_api_key',
  'my_anthropic_api_key',
  'my_claude_api_key',
  'my_api_key',
  'your_api_key',
  'replace_me',
  'changeme',
  'none',
  'null',
  'undefined',
]);

export function isPlaceholderSecret(raw: string | undefined | null): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_KEYS.has(lower)) return true;
  if (/^(my_|your_|placeholder|example)/i.test(trimmed) && trimmed.length < 48) {
    return true;
  }
  return false;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

/**
 * Normalizes an HTTPS secondary AI endpoint URL (Anthropic Claude or OpenAI-compatible).
 * - Rejects non-HTTPS and local/private hosts.
 * - Routes `api.anthropic.com` to `/v1/messages`.
 * - Appends `/v1/chat/completions` when given a bare OpenAI-compatible domain.
 */
export function normalizeSecondaryCloudUrl(rawUrl: string | undefined | null): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || isPrivateOrLocalHost(parsed.hostname)) {
      return null;
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = cleanPath.toLowerCase();
    const isAnthropicHost = parsed.hostname.toLowerCase().includes('anthropic.com');

    if (isAnthropicHost) {
      if (!cleanPath || cleanPath === '/' || lowerPath === '/v1') {
        parsed.pathname = '/v1/messages';
      } else if (!lowerPath.endsWith('/messages')) {
        parsed.pathname = `${cleanPath}/messages`;
      } else {
        parsed.pathname = cleanPath;
      }
      return parsed.toString();
    }

    if (!cleanPath || cleanPath === '/') {
      parsed.pathname = '/v1/chat/completions';
    } else if (
      !lowerPath.endsWith('/chat/completions') &&
      !lowerPath.endsWith('/completions') &&
      !lowerPath.endsWith('/responses') &&
      !lowerPath.endsWith('/messages') &&
      !lowerPath.includes(':generatecontent')
    ) {
      parsed.pathname = `${cleanPath}/chat/completions`;
    } else {
      parsed.pathname = cleanPath;
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeAiProviderMode(raw: unknown): AiProviderMode {
  if (raw === 'gemini_only' || raw === 'cloud_first' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

export function resolveSecondaryAiConfig(
  env: Record<string, string | undefined> = process.env,
): SecondaryAiConfig {
  const rawExtraKey = (env.AI_EXTRA_API_KEY ?? env.AI_OPENROUTER_API_KEY ?? '').trim();
  const extraKey = isPlaceholderSecret(rawExtraKey) ? '' : rawExtraKey;
  const extraUrl = sanitizeModelName(env.AI_EXTRA_BASE_URL ?? env.AI_OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1');
  const extraModel = sanitizeModelName(env.AI_EXTRA_MODEL ?? env.AI_OPENROUTER_MODEL ?? 'openai/gpt-4o-mini');

  if (extraKey) {
    const safeUrl = normalizeSecondaryCloudUrl(extraUrl);
    if (safeUrl) {
      return {
        apiKey: extraKey,
        baseUrl: safeUrl,
        model: extraModel || 'openai/gpt-4o-mini',
        mode: 'external_cloud',
        providerKind: 'openai_compatible',
        label: `Cloud Extra / OpenRouter (${extraModel || 'gpt-4o-mini'})`,
      };
    }
  }

  const rawClaudeKey = (env.ANTHROPIC_API_KEY ?? env.CLAUDE_API_KEY ?? '').trim();
  const claudeKey = isPlaceholderSecret(rawClaudeKey) ? '' : rawClaudeKey;

  const rawSecondaryKey = (env.AI_SECONDARY_API_KEY ?? '').trim();
  const secondaryKey = isPlaceholderSecret(rawSecondaryKey) ? '' : rawSecondaryKey;

  const explicitUrl = sanitizeModelName(env.AI_SECONDARY_BASE_URL);
  const explicitModel = sanitizeModelName(env.AI_SECONDARY_MODEL);

  const secondaryLooksLikeClaude =
    explicitUrl.toLowerCase().includes('anthropic.com') ||
    explicitModel.toLowerCase().startsWith('claude');

  if (claudeKey || (secondaryKey && secondaryLooksLikeClaude)) {
    const apiKey = claudeKey || secondaryKey;
    const rawUrl =
      explicitUrl && explicitUrl.toLowerCase().includes('anthropic.com')
        ? explicitUrl
        : 'https://api.anthropic.com/v1/messages';
    const model =
      explicitModel && explicitModel.toLowerCase().startsWith('claude')
        ? explicitModel
        : 'claude-3-5-sonnet-latest';
    const safeUrl = normalizeSecondaryCloudUrl(rawUrl);
    if (safeUrl) {
      return {
        apiKey,
        baseUrl: safeUrl,
        model,
        mode: 'external_cloud',
        providerKind: 'anthropic_claude',
        label: `Cloud Claude (${model})`,
      };
    }
  }

  if (secondaryKey) {
    const rawUrl = explicitUrl || 'https://api.openai.com/v1/chat/completions';
    const extModel = explicitModel || 'gpt-4o-mini';
    const safeBaseUrl = normalizeSecondaryCloudUrl(rawUrl);
    if (safeBaseUrl) {
      const providerKind: SecondaryProviderKind = safeBaseUrl.includes('anthropic.com')
        ? 'anthropic_claude'
        : 'openai_compatible';
      return {
        apiKey: secondaryKey,
        baseUrl: safeBaseUrl,
        model: extModel,
        mode: 'external_cloud',
        providerKind,
        label:
          providerKind === 'anthropic_claude'
            ? `Cloud Claude (${extModel})`
            : `Cloud secundario (${extModel})`,
      };
    }
  }

  return {
    apiKey: null,
    baseUrl: null,
    model: 'gemini-3.5-flash-lite',
    mode: 'gemini_lite',
    providerKind: 'gemini_lite',
    label: 'Gemini Lite respaldo (gemini-3.5-flash-lite)',
  };
}
