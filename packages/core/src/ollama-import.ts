/** Setup-only Ollama import transport. It never chooses a model, engine or URL from client input. */
import { Agent } from 'undici';
import type { ManagedRuntimeConfig } from './types.js';
import { makeProxyError, wrapResponseBody, type ProxyCompletionOutcome, type ProxyTelemetryCallbacks } from './openai-upstreams.js';

export interface OllamaCreateRequest {
  model: string;
  files: Record<string, string>;
  license?: string | string[];
  parameters?: { num_ctx?: number };
}

export async function proxyOllamaCreate(
  runtime: ManagedRuntimeConfig,
  body: OllamaCreateRequest,
  signal: AbortSignal,
  onComplete: (error?: string, outcome?: ProxyCompletionOutcome) => void,
  telemetry?: ProxyTelemetryCallbacks,
): Promise<Response> {
  const controller = new AbortController();
  const dispatcher = new Agent({ bodyTimeout: runtime.loadTimeoutMs, headersTimeout: runtime.loadTimeoutMs });
  const abort = () => controller.abort(signal.reason ?? new Error('Client cancelled model import'));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => controller.abort(new Error('Model import timed out')), runtime.loadTimeoutMs);
  let finished = false;
  const finish = (error?: string, outcome?: ProxyCompletionOutcome) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    void dispatcher.close().catch(() => undefined);
    onComplete(error, outcome ?? (error ? 'failed' : 'succeeded'));
  };
  const url = new URL('/api/create', runtime.baseUrl);
  const requestBody = JSON.stringify({ ...body, stream: true });
  telemetry?.onRequestBytes?.(new TextEncoder().encode(requestBody).byteLength);
  telemetry?.onUpstreamSelected?.(runtime.alias);
  try {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: requestBody, signal: controller.signal, dispatcher } as RequestInit & { dispatcher: Agent });
    let upstreamBody: ReadableStream<Uint8Array> | null = response.body;
    let reportedError: string | undefined;
    if (response.ok) {
      if (!upstreamBody) throw new Error('Model import returned no progress stream');
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      let success = false;
      const record = (line: string) => {
        if (!line.trim()) return;
        const event: unknown = JSON.parse(line);
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Invalid model import progress record');
        const progress = event as Record<string, unknown>;
        if (typeof progress.error === 'string' && progress.error) reportedError = progress.error;
        success = progress.status === 'success';
      };
      const decode = (chunk: Uint8Array = new Uint8Array(), final = false) => {
        pending += decoder.decode(chunk, { stream: !final });
        if (pending.length > 1_048_576) throw new Error('Model import progress record exceeds 1 MiB');
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) record(line);
        if (final) {
          record(pending);
          if (!reportedError && !success) throw new Error('Model import ended without an explicit success record');
        }
      };
      upstreamBody = upstreamBody.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) { decode(chunk); output.enqueue(chunk); },
        flush() { decode(undefined, true); },
      }));
    }
    const responseError = response.ok ? undefined : `Ollama model import returned HTTP ${response.status}`;
    return new Response(wrapResponseBody(upstreamBody, controller, (error, outcome) => {
      const failure = error ?? reportedError ?? responseError;
      finish(outcome === 'cancelled' ? undefined : failure,
        outcome === 'cancelled' ? 'cancelled' : failure ? 'failed' : outcome);
    }, signal, telemetry), {
      status: response.status, headers: { 'Content-Type': response.headers.get('content-type') ?? 'application/x-ndjson',
        'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    finish(signal.aborted ? undefined : message, signal.aborted ? 'cancelled' : 'failed');
    return makeProxyError(signal.aborted ? 499 : 502, message);
  }
}
