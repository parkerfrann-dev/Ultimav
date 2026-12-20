import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AI_TIMEOUTS_MS,
  isPlaceholderSecret,
  normalizeSecondaryCloudUrl,
  resolveSecondaryAiConfig,
  sanitizeAiProviderMode,
} from '../src/lib/aiFailover.ts';

test('normalizeSecondaryCloudUrl appends /chat/completions when given a prefix URL', () => {
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.openai.com/v1'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    normalizeSecondaryCloudUrl('https://openrouter.ai/api/v1/'),
    'https://openrouter.ai/api/v1/chat/completions',
  );
  assert.equal(
    normalizeSecondaryCloudUrl('https://generativelanguage.googleapis.com/v1beta/openai'),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  );
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/chat/completions',
  );
});

test('normalizeSecondaryCloudUrl preserves complete endpoints and blocks unsafe URLs', () => {
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.openai.com/v1/chat/completions'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(normalizeSecondaryCloudUrl('http://api.openai.com/v1/chat/completions'), null);
  assert.equal(normalizeSecondaryCloudUrl('https://localhost:8080/v1'), null);
  assert.equal(normalizeSecondaryCloudUrl('https://127.0.0.1/v1'), null);
});

test('resolveSecondaryAiConfig filters placeholders and falls back cleanly to gemini_lite', () => {
  const placeholderCfg = resolveSecondaryAiConfig({
    AI_SECONDARY_API_KEY: 'MY_API_KEY',
    AI_SECONDARY_BASE_URL: 'https://api.openai.com/v1',
  });
  assert.equal(placeholderCfg.mode, 'gemini_lite');
  assert.equal(placeholderCfg.model, 'gemini-3.5-flash-lite');

  const validCfg = resolveSecondaryAiConfig({
    AI_SECONDARY_API_KEY: 'sk-test-real-looking-key-1234567890abcdef1234567890',
    AI_SECONDARY_BASE_URL: 'https://openrouter.ai/api/v1',
    AI_SECONDARY_MODEL: 'openai/gpt-4o-mini',
  });
  assert.equal(validCfg.mode, 'external_cloud');
  assert.equal(validCfg.providerKind, 'openai_compatible');
  assert.equal(validCfg.baseUrl, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(validCfg.model, 'openai/gpt-4o-mini');

  assert.equal(isPlaceholderSecret('MY_GEMINI_API_KEY'), true);
  assert.equal(isPlaceholderSecret(''), true);
});

test('resolveSecondaryAiConfig detects native Anthropic Claude and normalizes /v1/messages URL', () => {
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.anthropic.com'),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.anthropic.com/v1/'),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(
    normalizeSecondaryCloudUrl('https://api.anthropic.com/v1/messages'),
    'https://api.anthropic.com/v1/messages',
  );

  const claudeFromEnv = resolveSecondaryAiConfig({
    ANTHROPIC_API_KEY: 'sk-ant-api03-test-real-key-1234567890abcdef',
  });
  assert.equal(claudeFromEnv.mode, 'external_cloud');
  assert.equal(claudeFromEnv.providerKind, 'anthropic_claude');
  assert.equal(claudeFromEnv.baseUrl, 'https://api.anthropic.com/v1/messages');
  assert.equal(claudeFromEnv.model, 'claude-3-5-sonnet-latest');

  const claudeAliasEnv = resolveSecondaryAiConfig({
    CLAUDE_API_KEY: 'sk-ant-api03-alias-key-1234567890abcdef',
    AI_SECONDARY_MODEL: 'claude-3-7-sonnet-latest',
  });
  assert.equal(claudeAliasEnv.providerKind, 'anthropic_claude');
  assert.equal(claudeAliasEnv.model, 'claude-3-7-sonnet-latest');

  const claudeFromSecondary = resolveSecondaryAiConfig({
    AI_SECONDARY_API_KEY: 'sk-ant-secondary-key-1234567890abcdef',
    AI_SECONDARY_BASE_URL: 'https://api.anthropic.com/v1',
  });
  assert.equal(claudeFromSecondary.providerKind, 'anthropic_claude');
  assert.equal(claudeFromSecondary.baseUrl, 'https://api.anthropic.com/v1/messages');
});

test('sanitizeAiProviderMode and extended timeout thresholds prevent premature closure', () => {
  assert.equal(sanitizeAiProviderMode('auto'), 'auto');
  assert.equal(sanitizeAiProviderMode('cloud_first'), 'cloud_first');
  assert.equal(sanitizeAiProviderMode('gemini_only'), 'gemini_only');
  assert.equal(sanitizeAiProviderMode('invalid_mode'), 'auto');
  assert.equal(sanitizeAiProviderMode(undefined), 'auto');

  assert.ok(DEFAULT_AI_TIMEOUTS_MS.analysis >= 45_000);
  assert.ok(DEFAULT_AI_TIMEOUTS_MS.analysisClient > DEFAULT_AI_TIMEOUTS_MS.analysis);
  assert.ok(DEFAULT_AI_TIMEOUTS_MS.watcher >= 20_000);
  assert.ok(DEFAULT_AI_TIMEOUTS_MS.audit >= 30_000);
  assert.ok(DEFAULT_AI_TIMEOUTS_MS.healthCheck >= 20_000);
});

