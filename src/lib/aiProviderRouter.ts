import { GoogleGenAI } from '@google/genai';
import { isPlaceholderSecret, normalizeSecondaryCloudUrl } from './aiFailover.ts';

export type AIProviderType = 'extra' | 'openrouter' | 'deepseek' | 'custom' | 'gemini' | 'claude';

export interface AIProviderSlotConfig {
  apiKey: string;
  baseUrl?: string;
  model: string;
  enabled: boolean;
}

export interface AIProviderSystemConfig {
  activeProvider: AIProviderType;
  autoFallback: boolean;
  providers: Record<AIProviderType, AIProviderSlotConfig>;
}

export interface AIRequest {
  systemInstruction: string;
  userPrompt: string;
  expectJson?: boolean;
  timeoutMs?: number;
  model?: string;
  provider?: AIProviderType;
  apiKey?: string;
  baseUrl?: string;
}

export interface AIErrorDetail {
  provider: AIProviderType;
  status: number;
  code?: string;
  message: string;
}

export interface AIResponse {
  text: string;
  provider: AIProviderType;
  model: string;
  latencyMs: number;
  fallbackUsed?: boolean;
  error?: AIErrorDetail;
}

export function getDefaultAiConfig(): AIProviderSystemConfig {
  return {
    activeProvider: 'openrouter',
    autoFallback: false,
    providers: {
      openrouter: {
        apiKey: '',
        baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
        model: 'deepseek/deepseek-chat',
        enabled: true,
      },
      deepseek: {
        apiKey: '',
        baseUrl: 'https://api.deepseek.com/chat/completions',
        model: 'deepseek-chat',
        enabled: false,
      },
      custom: {
        apiKey: '',
        baseUrl: 'http://localhost:11434/v1/chat/completions',
        model: 'llama3',
        enabled: false,
      },
      extra: {
        apiKey: '',
        baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
        model: 'openai/gpt-4o-mini',
        enabled: false,
      },
      gemini: {
        apiKey: '',
        model: 'gemini-3.5-flash-lite',
        enabled: false,
      },
      claude: {
        apiKey: '',
        baseUrl: 'https://api.anthropic.com/v1/messages',
        model: 'claude-3-5-sonnet-latest',
        enabled: false,
      },
    },
  };
}

// In-memory runtime state for provider configuration - starts clean without pre-stored secrets
let currentAiSystemConfig: AIProviderSystemConfig = getDefaultAiConfig();

export function getAiSystemConfig(): AIProviderSystemConfig {
  return JSON.parse(JSON.stringify(currentAiSystemConfig));
}

export function resetAiSystemConfig(): AIProviderSystemConfig {
  currentAiSystemConfig = getDefaultAiConfig();
  return getAiSystemConfig();
}

export function updateAiSystemConfig(partial: Partial<AIProviderSystemConfig>): AIProviderSystemConfig {
  if (partial.activeProvider && currentAiSystemConfig.providers[partial.activeProvider]) {
    currentAiSystemConfig.activeProvider = partial.activeProvider;
    // Mutually exclusive: active provider is marked enabled, others updated cleanly
    for (const p of Object.keys(currentAiSystemConfig.providers) as AIProviderType[]) {
      currentAiSystemConfig.providers[p].enabled = p === partial.activeProvider;
    }
  }
  if (typeof partial.autoFallback === 'boolean') {
    currentAiSystemConfig.autoFallback = partial.autoFallback;
  }
  if (partial.providers) {
    for (const [k, v] of Object.entries(partial.providers)) {
      const pKey = k as AIProviderType;
      if (currentAiSystemConfig.providers[pKey]) {
        currentAiSystemConfig.providers[pKey] = {
          ...currentAiSystemConfig.providers[pKey],
          ...v,
          apiKey: v.apiKey !== undefined ? v.apiKey.trim() : currentAiSystemConfig.providers[pKey].apiKey,
          model: v.model !== undefined ? v.model.trim() : currentAiSystemConfig.providers[pKey].model,
          baseUrl: v.baseUrl !== undefined ? v.baseUrl.trim() : currentAiSystemConfig.providers[pKey].baseUrl,
        };
      }
    }
  }
  return getAiSystemConfig();
}

let cachedGeminiClientInstance: { key: string; client: GoogleGenAI } | null = null;

function getGeminiSdkClient(apiKey: string): GoogleGenAI {
  const cleanKey = apiKey.trim();
  if (!cachedGeminiClientInstance || cachedGeminiClientInstance.key !== cleanKey) {
    cachedGeminiClientInstance = {
      key: cleanKey,
      client: new GoogleGenAI({
        apiKey: cleanKey,
        httpOptions: { headers: { 'User-Agent': 'meridian-smc-router' } },
      }),
    };
  }
  return cachedGeminiClientInstance.client;
}

export async function generateWithProvider(request: AIRequest): Promise<AIResponse> {
  const config = getAiSystemConfig();
  const targetProvider: AIProviderType = request.provider || config.activeProvider;
  const slot = config.providers[targetProvider] || config.providers.openrouter || config.providers.extra;
  const modelToUse = (request.model !== undefined && request.model.trim() !== '') ? request.model.trim() : (slot.model || 'deepseek/deepseek-chat');
  const timeoutMs = request.timeoutMs || 45_000;
  const effectiveKey = (request.apiKey !== undefined && request.apiKey.trim() !== '') ? request.apiKey.trim() : slot.apiKey;
  const effectiveBaseUrl = (request.baseUrl !== undefined && request.baseUrl.trim() !== '') ? request.baseUrl.trim() : slot.baseUrl;

  const startTime = Date.now();

  try {
    if (targetProvider === 'gemini') {
      const apiKey = effectiveKey || (process.env.GEMINI_API_KEY ?? '').trim();
      if (!apiKey || isPlaceholderSecret(apiKey)) {
        throw new Error('API Key de Gemini no configurada.');
      }
      const client = getGeminiSdkClient(apiKey);
      const interaction = await client.interactions.create({
        model: modelToUse || 'gemini-3.5-flash-lite',
        system_instruction: request.systemInstruction,
        input: request.userPrompt,
        store: false,
        ...(request.expectJson
          ? { response_format: { type: 'text', mime_type: 'application/json' } }
          : {}),
      });

      let text = '';
      const obj = interaction as {
        output_text?: unknown;
        steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }>; text?: string }>;
      };
      if (typeof obj.output_text === 'string') {
        text = obj.output_text.trim();
      } else if (Array.isArray(obj.steps)) {
        const chunks: string[] = [];
        for (const s of obj.steps) {
          if (s?.type === 'model_output') {
            if (typeof s.text === 'string') chunks.push(s.text);
            else if (Array.isArray(s.content)) {
              for (const c of s.content) {
                if (c?.type === 'text' && typeof c.text === 'string') chunks.push(c.text);
              }
            }
          }
        }
        text = chunks.join('\n').trim();
      }

      if (!text) throw new Error('Gemini devolvió respuesta vacía.');
      return {
        text,
        provider: 'gemini',
        model: modelToUse || 'gemini-3.5-flash-lite',
        latencyMs: Date.now() - startTime,
      };
    }

    if (targetProvider === 'claude') {
      const apiKey = effectiveKey || (process.env.ANTHROPIC_API_KEY ?? process.env.CLAUDE_API_KEY ?? '').trim();
      if (!apiKey || isPlaceholderSecret(apiKey)) {
        throw new Error('API Key de Claude no configurada.');
      }
      const endpoint = effectiveBaseUrl || 'https://api.anthropic.com/v1/messages';
      
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: modelToUse || 'claude-3-5-sonnet-latest',
            max_tokens: 1500,
            system: request.expectJson
              ? `${request.systemInstruction}\nResponde únicamente con JSON válido sin markdown.`
              : request.systemInstruction,
            messages: [{ role: 'user', content: request.userPrompt }],
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const raw = await res.text();
          let parsedMsg = raw;
          try {
            const j = JSON.parse(raw);
            parsedMsg = j.error?.message || j.message || raw;
          } catch {}
          throw new Error(`Claude HTTP ${res.status}: ${parsedMsg}`);
        }

        const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
        const text = data.content
          ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text ?? '')
          .join('')
          .trim() ?? '';

        if (!text) throw new Error('Claude devolvió texto vacío.');
        return {
          text,
          provider: 'claude',
          model: modelToUse,
          latencyMs: Date.now() - startTime,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Providers: openrouter, deepseek, custom, extra
    let endpoint = effectiveBaseUrl;
    if (!endpoint) {
      if (targetProvider === 'deepseek') {
        endpoint = 'https://api.deepseek.com/chat/completions';
      } else if (targetProvider === 'openrouter' || targetProvider === 'extra') {
        endpoint = 'https://openrouter.ai/api/v1/chat/completions';
      } else {
        endpoint = 'http://localhost:11434/v1/chat/completions';
      }
    }

    const apiKey = effectiveKey;
    if (targetProvider !== 'custom' && (!apiKey || isPlaceholderSecret(apiKey))) {
      throw new Error(`Falta ingresar API Key para ${targetProvider.toUpperCase()}.`);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
    if (targetProvider === 'openrouter' || endpoint.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = 'https://meridian-smc.local';
      headers['X-Title'] = 'Meridian SMC';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelToUse,
          messages: [
            { role: 'system', content: request.systemInstruction },
            { role: 'user', content: request.userPrompt },
          ],
          ...(request.expectJson ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const raw = await res.text();
        let parsedDetail = raw;
        try {
          const j = JSON.parse(raw);
          parsedDetail = j.error?.message || j.message || raw;
        } catch {}
        throw new Error(`${targetProvider.toUpperCase()} HTTP ${res.status}: ${parsedDetail}`);
      }

      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content?.trim() ?? '';
      if (!text) {
        throw new Error(`${targetProvider.toUpperCase()} devolvió respuesta sin texto en choices.`);
      }

      return {
        text,
        provider: targetProvider,
        model: modelToUse,
        latencyMs: Date.now() - startTime,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const statusMatch = errorMsg.match(/HTTP\s+(\d+)/i);
    const status = statusMatch
      ? parseInt(statusMatch[1], 10)
      : errorMsg.toLowerCase().includes('api key')
        ? 401
        : 503;

    // Only fallback if user explicitly enabled autoFallback
    if (config.autoFallback && targetProvider !== 'gemini' && config.providers.gemini.apiKey) {
      try {
        const fallbackRes = await generateWithProvider({
          ...request,
          provider: 'gemini',
        });
        return {
          ...fallbackRes,
          fallbackUsed: true,
          error: {
            provider: targetProvider,
            status,
            message: errorMsg,
          },
        };
      } catch {}
    }

    // Return exact structured error
    throw {
      provider: targetProvider,
      status,
      code: `HTTP_${status}`,
      message: errorMsg,
    };
  }
}
