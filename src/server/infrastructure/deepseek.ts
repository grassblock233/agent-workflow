import { setTimeout as delay } from "node:timers/promises";
import { CompletionError, record, type Complete, type Completion, type ToolCall } from '../workflow/model.ts';
import {logError, type DiagnosticLog} from './diagnostic-log.ts';

function invalid(message: string): never {
  throw new CompletionError("invalid-response", message);
}

const transientNetworkCodes = new Set([
  "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

function transientNetworkError(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  return record(cause) && typeof cause.code === "string" && transientNetworkCodes.has(cause.code);
}

function retryable(error: unknown, onText: unknown) {
  return !onText && error instanceof CompletionError &&
    error.kind === 'transport' && transientNetworkError(error.cause);
}

function toolArguments(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch { return raw; }
}

async function requestError(response: Response, apiKey: string): Promise<string> {
  const fallback = `DeepSeek HTTP ${response.status}`;
  if (response.status !== 400 || !response.body) {
    void response.body?.cancel().catch(() => {});
    return response.status === 524 ? "模型网关等待上游响应超时（HTTP 524）" : fallback;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 8192) return fallback;
      body += decoder.decode(chunk.value, { stream: true });
    }
    const value: unknown = JSON.parse(body + decoder.decode());
    if (!record(value) || !record(value.error) || typeof value.error.message !== "string") return fallback;
    let detail = value.error.message;
    if (apiKey) detail = detail.replaceAll(apiKey, "[已隐藏]");
    detail = detail.replace(/[\s\p{Cc}]+/gu, " ").trim();
    return detail ? `${fallback}：${detail.slice(0, 300)}` : fallback;
  } catch {
    return fallback;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createDeepSeekClient(options: {
  endpoint: string;
  apiKey: string;
  model: string;
  thinking?: boolean;
  maxTokens?: number;
  fetch?: typeof fetch;
  diagnosticLog?: DiagnosticLog;
}): Complete {
  const {
    endpoint,
    apiKey,
    model,
    thinking,
    maxTokens,
    diagnosticLog,
    fetch: send = fetch,
  } = options;
  async function complete({ messages, tools, signal, onText, jsonObject, finalReplyOnly, modelOptions, diagnosticContext }: Parameters<Complete>[0], canRetry = false) {
    const started = Date.now();
    const correlationId = crypto.randomUUID();
    const ids = {runId: diagnosticContext?.runId, step: diagnosticContext?.stepKey,
      correlationId: diagnosticContext?.correlationId ?? correlationId, callId: crypto.randomUUID()};
    const requestMaxTokens = modelOptions?.maxTokens === undefined || maxTokens === undefined
      ? modelOptions?.maxTokens ?? maxTokens : Math.min(maxTokens, modelOptions.maxTokens);
    const workflowReply = diagnosticContext?.runKind === 'analysis' || diagnosticContext?.runKind === 'execution';
    const metadata = {...diagnosticContext, model, jsonObject: !!jsonObject, finalReplyOnly: !!finalReplyOnly,
      tools: tools.map(tool => tool.function.name), messageCount: messages.length,
      inputCharacters: messages.reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0),
      maxTokens: requestMaxTokens};
    diagnosticLog?.write('DEBUG', `开始调用模型 ${model}`, ids, metadata);
    try {
      signal.throwIfAborted();
      const requestThinking = modelOptions?.thinking ?? thinking;
      const response = await send(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal,
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          ...(tools.length ? { tools, ...(finalReplyOnly ? { tool_choice: "none" } : {}) } : {}),
          ...(jsonObject ? { response_format: { type: "json_object" } } : {}),
          ...(requestThinking === undefined
            ? {}
            : { thinking: { type: requestThinking ? "enabled" : "disabled" } }),
          ...(requestMaxTokens === undefined ? {} : { max_tokens: requestMaxTokens }),
        }),
      });
      if (!response.ok) {
        throw new CompletionError(
          "transport",
          await requestError(response, apiKey),
          undefined,
          response.status,
        );
      }
      const {completion: result, finishReason} = await readCompletion(response, signal, onText, jsonObject,
        (content, usage) => diagnosticLog?.write('TRACE', '模型输出达到长度上限', ids, {
          finishReason: 'length', usage, outputCharacters: content.length, ...(workflowReply ? {} : {modelText: content})
        }));
      signal.throwIfAborted();
      diagnosticLog?.write('DEBUG', `模型 ${model} 调用完成，耗时 ${Date.now() - started} 毫秒`, ids);
      diagnosticLog?.write('TRACE', '模型回复与结束原因', ids, {
        finishReason, usage: result.usage, outputCharacters: result.message.content?.length,
        ...(workflowReply ? {} : {modelText: result.message.content})
      });
      if (diagnosticLog && result.kind === 'tools') {
        for (const call of result.message.tool_calls) {
          diagnosticLog.write('TRACE', `模型提出调用工具 ${call.function.name}`,
            {...ids, callId: call.id}, workflowReply ? undefined : {arguments: toolArguments(call.function.arguments)});
        }
      }
      return result;
    } catch (cause) {
      const error = signal.aborted ? aborted(signal, cause)
        : cause instanceof CompletionError ? cause
        : new CompletionError("transport", "模型请求或响应流失败", { cause });
      const retry = canRetry && retryable(error, onText);
      const outcome = retry ? '请求失败，将自动重试' : error.kind === 'cancelled' ? '调用已取消' : '调用失败';
      diagnosticLog?.write(retry ? 'WARN' : error.kind === 'cancelled' ? 'INFO' : 'ERROR',
        `模型 ${model} ${outcome}，耗时 ${Date.now() - started} 毫秒`, ids,
        {...metadata, category: error.kind, httpStatus: error.httpStatus, ...(workflowReply ? {} : {error: logError(error)})});
      throw error;
    }
  }
  return async request => {
    if (request.noTransportRetry) return complete(request);
    try {
      return await complete(request, true);
    } catch (error) {
      if (!retryable(error, request.onText)) throw error;
      try {
        await delay(300, undefined, { signal: request.signal });
      } catch (cause) {
        if (request.signal.aborted) throw aborted(request.signal, cause);
        throw cause;
      }
      return complete(request);
    }
  };
}

function aborted(signal: AbortSignal, cause: unknown) {
  return signal.reason?.name === "TimeoutError"
    ? new CompletionError("transport", "模型请求超时", { cause })
    : new CompletionError("cancelled", "模型请求已取消", { cause });
}

async function readCompletion(
  response: Response,
  signal: AbortSignal,
  onText?: (text: string) => void,
  allowBlank = false,
  onTruncated?: (content: string, usage: Record<string, unknown> | undefined) => void,
): Promise<{completion: Completion; finishReason: unknown}> {
  if (!response.body) invalid("模型没有返回响应流");
  let content = "",
    reasoning: string | undefined,
    finish: unknown,
    done = false;
  let usage: Record<string, unknown> | undefined;
  const parts = new Map<number, { id: string; name: string; args: string }>();
  let buffer = "",
    data: string[] = [];
  const reader = response.body.getReader(),
    decoder = new TextDecoder();

  function event(payload: string) {
    if (payload.trim() === "[DONE]") {
      done = true;
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      invalid("模型流包含无效 JSON");
    }
    if (
      !record(value) ||
      value.error ||
      !Array.isArray(value.choices) ||
      value.choices.length > 1
    ) {
      invalid("模型流包含无效响应");
    }
    if (record(value.usage)) usage = value.usage;
    for (const choice of value.choices) {
      if (
        !record(choice) ||
        choice.index !== 0 ||
        !record(choice.delta) ||
        finish !== undefined
      ) {
        invalid("模型流包含无效 choice");
      }
      const delta = choice.delta;
      if (delta.content != null) {
        if (typeof delta.content !== "string") invalid("无效模型文本");
        content += delta.content;
        if (delta.content) onText?.(content);
      }
      if (delta.reasoning_content != null) {
        if (typeof delta.reasoning_content !== "string")
          invalid("无效 reasoning_content");
        reasoning = (reasoning ?? "") + delta.reasoning_content;
      }
      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) invalid("无效工具分片");
        for (const fragment of delta.tool_calls) {
          if (
            !record(fragment) ||
            typeof fragment.index !== "number" ||
            !Number.isSafeInteger(fragment.index) ||
            fragment.index < 0 ||
            (fragment.type != null && fragment.type !== "function") ||
            (fragment.function != null && !record(fragment.function))
          )
            invalid("无效工具分片");
          const { index, id } = fragment;
          const fn = fragment.function ?? {};
          const part = parts.get(index) ?? { id: "", name: "", args: "" };
          if (id != null) {
            if (typeof id !== "string" || (part.id && id && part.id !== id))
              invalid("无效工具调用 ID");
            if (id) part.id = id;
          }
          if (fn.name != null) {
            if (typeof fn.name !== "string") invalid("无效工具名称");
            part.name += fn.name;
          }
          if (fn.arguments != null) {
            if (typeof fn.arguments !== "string") invalid("无效工具参数分片");
            part.args += fn.arguments;
          }
          parts.set(index, part);
        }
      }
      if (choice.finish_reason != null) finish = choice.finish_reason;
    }
  }

  try {
    while (!done) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      buffer += chunk.done
        ? decoder.decode() + "\n\n"
        : decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while (!done && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:"))
          data.push(line.slice(5).replace(/^ /, ""));
        else if (!line && data.length) {
          event(data.join("\n"));
          data = [];
        }
      }
      if (chunk.done) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!done) invalid("模型流缺少结束标记");
  if (finish === "length") {
    onTruncated?.(content, usage);
    throw new CompletionError('truncated', '模型输出被截断，请检查 MODEL_MAX_TOKENS。本次请求不会自动重发。');
  }
  const assistant = {
    role: "assistant" as const,
    ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
  };
  if (finish === "stop" && !parts.size && (allowBlank || content.trim())) {
    return {completion: {kind: "reply", message: { ...assistant, content }, usage}, finishReason: finish};
  }
  if (finish === "tool_calls" && parts.size) {
    const seen = new Set<string>();
    const tool_calls: ToolCall[] = Array.from(parts)
      .sort(([a], [b]) => a - b)
      .map(([index, part], position) => {
        if (
          index !== position ||
          !part.id.trim() ||
          !part.name.trim() ||
          seen.has(part.id)
        )
          invalid("工具调用不完整或重复");
        seen.add(part.id);
        return {
          id: part.id,
          type: "function",
          function: { name: part.name, arguments: part.args },
        };
      });
    return {completion: {
      kind: "tools",
      message: { ...assistant, content: content || null, tool_calls },
      usage,
    }, finishReason: finish};
  }
  invalid(`无效模型结束原因或结果（${String(finish)}）`);
}
