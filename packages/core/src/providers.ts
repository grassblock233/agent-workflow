import { createClient, message, validateModel, type Client, type Model } from '@weave/llm-api';
import { resolveModel } from '@weave/runtime';
import type { ModelResource, Provider, ProviderTest, ProviderTestResult } from './public';

const providerMessages: Record<string, string> = {
  MISSING_CREDENTIAL: '缺少凭据',
  AUTH_FAILED: '认证失败',
  MODEL_OR_ADDRESS_NOT_FOUND: '模型或地址不存在',
  ADDRESS_UNREACHABLE: '无法连接供应商地址',
  CAPABILITY_MISMATCH: '模型能力不匹配',
  PROVIDER_ERROR: '供应商返回错误',
};
function providerError(code: string, status = 400) {
  return Object.assign(Error(code), { status });
}
function classifyProviderCode(code: string | undefined): string {
  if (code === 'HTTP_401' || code === 'HTTP_403') return 'AUTH_FAILED';
  if (code === 'HTTP_404') return 'MODEL_OR_ADDRESS_NOT_FOUND';
  if (
    code === 'REQUEST_FAILED' ||
    code === 'TIMEOUT' ||
    code === 'DISCONNECTED' ||
    (typeof code === 'string' &&
      (/^(E[A-Z0-9_]+|UND_ERR_[A-Z_]+)$/.test(code) ||
        /CONNECT|UNREACHABLE|NETWORK|DNS|SOCKET/i.test(code)))
  )
    return 'ADDRESS_UNREACHABLE';
  if (code === 'CONTEXT_LENGTH_EXCEEDED' || code === 'TOOLS_NOT_SUPPORTED') return 'CAPABILITY_MISMATCH';
  return 'PROVIDER_ERROR';
}
function classifyProviderFailure(error: unknown): string {
  if (!error || typeof error !== 'object') return 'PROVIDER_ERROR';
  const failure = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (typeof failure.status === 'number') return classifyProviderCode('HTTP_' + failure.status);
  if (typeof failure.code === 'string') {
    const mapped = classifyProviderCode(failure.code);
    if (mapped !== 'PROVIDER_ERROR') return mapped;
  }
  const text = typeof failure.message === 'string' ? failure.message : '';
  const http = /^HTTP_(\d{3})/.exec(text);
  if (http) return classifyProviderCode('HTTP_' + http[1]);
  const token =
    /\b(REQUEST_FAILED|TIMEOUT|DISCONNECTED|CONTEXT_LENGTH_EXCEEDED|TOOLS_NOT_SUPPORTED|HTTP_\d{3})\b/.exec(
      text,
    )?.[1];
  if (token) return classifyProviderCode(token);
  if (failure.name === 'TimeoutError' || /timeout|timed out/i.test(text)) return 'ADDRESS_UNREACHABLE';
  if (/fetch failed|disconnect|ECONN|ENOTFOUND|EAI_AGAIN|network|socket/i.test(text))
    return 'ADDRESS_UNREACHABLE';
  return 'PROVIDER_ERROR';
}

export type ProviderTestDeps = {
  provider(id: string): Provider;
  model(id: string): ModelResource | undefined;
  credential(id: string, provider: Provider): string | undefined;
  client?: (model: Model) => Client;
};

export async function testProvider(
  id: string,
  input: ProviderTest,
  deps: ProviderTestDeps,
): Promise<ProviderTestResult> {
  const started = Date.now();
  const provider = deps.provider(id);
  let model: ModelResource;
  if (input?.modelId !== undefined) {
    const modelId = input.modelId;
    if (typeof modelId !== 'string' || !modelId.trim()) throw providerError('MODEL_NOT_FOUND');
    const row = deps.model(modelId);
    if (!row) throw providerError('MODEL_NOT_FOUND ' + modelId);
    if (row.providerId !== id) throw providerError('INVALID_MODEL');
    model = row;
  } else if (input?.model !== undefined) {
    const candidate = input.model;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
      throw providerError('INVALID_MODEL');
    if (candidate.providerId !== id) throw providerError('INVALID_MODEL');
    model = candidate;
  } else {
    throw providerError('INVALID_MODEL');
  }
  let resolved: Model;
  try {
    resolved = resolveModel(model, provider);
    validateModel(resolved);
  } catch {
    throw providerError('INVALID_MODEL');
  }
  const fixture = deps.client;
  const key = deps.credential(id, provider);
  if (!key) {
    return {
      ok: false,
      code: 'MISSING_CREDENTIAL',
      message: providerMessages.MISSING_CREDENTIAL,
      requestSent: false,
    };
  }
  let requestSent = false;
  try {
    const client = fixture ? fixture(resolved) : createClient(resolved, { apiKey: key });
    requestSent = true;
    const reply = await client.complete({
      messages: [message('ping')],
      maxOutput: Math.min(128, resolved.maxOutput),
    });
    const durationMs = Date.now() - started;
    if (reply.status === 'completed') return { ok: true, message: '连接成功', requestSent, durationMs };
    const code = classifyProviderCode(reply.code);
    return {
      ok: false,
      code,
      message: providerMessages[code] ?? providerMessages.PROVIDER_ERROR,
      requestSent,
      durationMs,
    };
  } catch (error) {
    const code = classifyProviderFailure(error);
    return {
      ok: false,
      code,
      message: providerMessages[code] ?? providerMessages.PROVIDER_ERROR,
      requestSent,
      durationMs: Date.now() - started,
    };
  }
}
