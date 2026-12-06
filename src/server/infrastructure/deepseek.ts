import { setTimeout as delay } from "node:timers/promises";
import { CompletionError, record, type Complete, type Completion, type ToolCall } from '../workflow/model.ts';
import {DiagnosticLog} from './diagnostic-log.ts';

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
  const complete: Complete = async ({ messages, tools, signal, onText, jsonObject, finalReplyOnly, modelOptions, diagnosticContext }) => {
    const started = Date.now();
    const correlationId = crypto.randomUUID();
    const metadata = {correlationId, ...diagnosticContext, callId: crypto.randomUUID(), model, jsonObject: !!jsonObject, finalReplyOnly: !!finalReplyOnly,
      tools: tools.map(tool => tool.function.name), messageCount: messages.length,
      inputCharacters: messages.reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0),
      maxTokens: modelOptions?.maxTokens ?? maxTokens};
    try {
      signal.throwIfAborted();
      const requestThinking = modelOptions?.thinking ?? thinking;
      const requestMaxTokens = modelOptions?.maxTokens === undefined || maxTokens === undefined
        ? modelOptions?.maxTokens ?? maxTokens
        : Math.min(maxTokens, modelOptions.maxTokens);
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
      const {completion: result, finishReason} = await readCompletion(response, signal, onText, jsonObject);
      signal.throwIfAborted();
      diagnosticLog?.write({time: new Date().toISOString(), ...metadata, durationMs: Date.now() - started,
        outcome: result.kind, status: response.status, usage: result.usage, finishReason,
        modelText: result.message.content, toolCalls: result.kind === 'tools' ? result.message.tool_calls : undefined});
      return result;
    } catch (cause) {
      const error = signal.aborted ? aborted(signal, cause)
        : cause instanceof CompletionError ? cause
        : new CompletionError("transport", "模型请求或响应流失败", { cause });
      diagnosticLog?.write({time: new Date().toISOString(), ...metadata, durationMs: Date.now() - started,
        outcome: error.kind, httpStatus: error.httpStatus, error: {name: error.name, message: error.message,
          stack: error.stack, cause: error.cause instanceof Error ? {name: error.cause.name, message: error.cause.message, stack: error.cause.stack} : undefined}});
      throw error;
    }
  };
  return async request => {
    try {
      return await complete(request);
    } catch (error) {
      if (
        request.onText || !(error instanceof CompletionError) ||
        error.kind !== "transport" || !transientNetworkError(error.cause)
      ) throw error;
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
  if (finish === "length") invalid("模型输出被截断，请检查步骤的输出预算和 MODEL_MAX_TOKENS。本次请求不会自动重发。");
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
