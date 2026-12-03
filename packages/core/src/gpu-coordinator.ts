import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { GatewayStore } from './db.js';
import {
  GpuQueueStatusItem,
  GpuWorkItem,
  GpuWorkKind,
  GpuWorkState,
  JobSource,
  ManagedRuntimeConfig,
  ManagedRuntimeState,
  ManagedRuntimeStatus,
  OpenAiUpstreamConfig,
  PriorityTier,
  RuntimeAdapterKind,
  RuntimeMode,
  RuntimeProgressTelemetry,
  RuntimeTimelineEvent,
  RuntimeTimelineEventType,
} from './types.js';
import {
  makeProxyError,
  proxyOpenAiJson,
  type ProxyCompletionOutcome,
  type ProxyTelemetryCallbacks,
} from './openai-upstreams.js';

import { proxyOllamaCreate, type OllamaCreateRequest } from './ollama-import.js';

const execFileAsync = promisify(execFile);

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deadlineFromNow(ms?: number): string | null {
  if (ms === undefined) return null;
  return new Date(Date.now() + ms).toISOString();
}

function ageMs(iso: string | null): number | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Date.now() - time);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function truncateMessage(value: string, max = 220): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function runtimeDescriptor(kind: GpuWorkKind): {
  runtimeAdapter: RuntimeAdapterKind;
  runtimeMode: RuntimeMode;
} {
  if (kind === 'runtime') {
    return {
      runtimeAdapter: 'openai_service',
      runtimeMode: 'resident_service',
    };
  }

  return {
    runtimeAdapter: 'llama_cli',
    runtimeMode: 'one_shot_command',
  };
}

function workEventType(state: Exclude<GpuWorkState, 'queued' | 'running'>): RuntimeTimelineEventType {
  if (state === 'timed_out') return 'work_timed_out';
  return `work_${state}` as RuntimeTimelineEventType;
}

function failureCategory(state: GpuWorkState, errorText: string | null | undefined): string | null {
  if (state === 'cancelled') return 'client_cancelled';
  if (state === 'timed_out') return 'queue_timeout';
  if (state !== 'failed') return null;
  const text = (errorText ?? '').toLowerCase();
  if (text.includes('gateway_restarted') || text.includes('startup_recovery')) return 'gateway_restarted';
  if (text.includes('failed to load') || text.includes('load timeout') || text.includes('health did not become ready')) return 'runtime_load_failed';
  if (text.includes('empty output')) return 'empty_output';
  if (text.includes('http ') || text.includes('upstream') || text.includes('fetch failed')) return 'upstream_error';
  return 'unknown';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeProgress(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return null;
  return clamp(numeric > 1 ? numeric / 100 : numeric, 0, 1);
}

function findProgressInObject(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['load_progress', 'loadProgress', 'progress', 'percent', 'percentage']) {
    const progress = normalizeProgress(record[key]);
    if (progress !== null) return progress;
  }
  return null;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function optionalInteger(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.trunc(numeric);
}

function findPrefillProgressInObject(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['prefill_progress', 'prefillProgress', 'prompt_progress', 'promptProgress']) {
    const progress = normalizeProgress(record[key]);
    if (progress !== null) return progress;
  }
  return null;
}

function emptyRuntimeTelemetry(): RuntimeProgressTelemetry {
  return {
    loadPhase: null,
    loadProgress: null,
    prefillProgress: null,
    prefillTaskId: null,
    prefillTokensDone: null,
    prefillTokensTotal: null,
    telemetryUpdatedAt: null,
  };
}

function parseRuntimeTelemetryText(value: string): RuntimeProgressTelemetry {
  const trimmed = value.trim();
  if (!trimmed) return emptyRuntimeTelemetry();

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      return {
        loadPhase: optionalString(record.load_phase ?? record.loadPhase ?? record.phase),
        loadProgress: findProgressInObject(record),
        prefillProgress: findPrefillProgressInObject(record),
        prefillTaskId: optionalInteger(record.prefill_task_id ?? record.prefillTaskId ?? record.task_id ?? record.taskId),
        prefillTokensDone: optionalInteger(record.prefill_tokens_done ?? record.prefillTokensDone ?? record.tokens_done ?? record.tokensDone),
        prefillTokensTotal: optionalInteger(record.prefill_tokens_total ?? record.prefillTokensTotal ?? record.tokens_total ?? record.tokensTotal),
        telemetryUpdatedAt: optionalString(record.updated_at ?? record.updatedAt),
      };
    }
  } catch {
    // Plain-text progress files are also supported below.
  }

  return {
    ...emptyRuntimeTelemetry(),
    loadProgress: parseProgressText(trimmed),
  };
}

function parseProgressText(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const progress = findProgressInObject(parsed);
    if (progress !== null) return progress;
  } catch {
    // Plain-text progress files are also supported.
  }

  const direct = normalizeProgress(trimmed);
  if (direct !== null) return direct;

  const matches = Array.from(trimmed.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g));
  const last = matches.at(-1);
  return last ? normalizeProgress(last[1]) : null;
}

class GpuAdmissionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

interface RuntimeState {
  activeRequests: number;
  activeWorkItemIds: Set<string>;
  config: ManagedRuntimeConfig;
  idleTimer: NodeJS.Timeout | null;
  lastError: string | null;
  lastLoadError: string | null;
  lastUpstreamError: string | null;
  lastUsedAt: string | null;
  loadPhase: string | null;
  loadStartedAt: string | null;
  state: ManagedRuntimeState;
}

interface WorkTelemetry {
  firstByteAt: string | null;
  phase: string;
  requestBytes: number;
  responseBytes: number;
  upstreamName: string | null;
  upstreamFinishedAt: string | null;
  upstreamStartedAt: string | null;
}

function mergeStopSequences(body: Record<string, unknown>, stopSequences: string[]): Record<string, unknown> {
  if (stopSequences.length === 0) return body;

  const existing = body.stop;
  const merged = new Set<string>(stopSequences);
  if (typeof existing === 'string' && existing.trim()) {
    merged.add(existing);
  } else if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === 'string' && item.trim()) merged.add(item);
    }
  }

  return {
    ...body,
    stop: Array.from(merged),
  };
}

interface PendingWork {
  clientAbort?: () => void;
  clientSignal?: AbortSignal;
  controller: AbortController;
  kind: GpuWorkKind;
  model: string;
  reject: (error: Error) => void;
  resolve: (lease: GpuLease) => void;
  timeout: NodeJS.Timeout | null;
}

interface GpuLease {
  model: string;
  release: (state?: Exclude<GpuWorkState, 'queued' | 'running'>, errorText?: string) => void;
  runtime?: ManagedRuntimeConfig;
  signal: AbortSignal;
  workItemId: string;
}

interface AcquireOptions {
  maxQueueWaitMs?: number;
  metadata?: Record<string, unknown>;
  model: string;
  priority: PriorityTier;
  publicJobId?: string | null;
  signal?: AbortSignal;
  source: JobSource;
}

export interface GpuCoordinatorHooks {
  isHealthy?: (runtime: ManagedRuntimeConfig) => Promise<boolean>;
  runServiceCommand?: (
    runtime: ManagedRuntimeConfig,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface GpuCoordinatorStatusOptions {
  recentLimit?: number;
  timelineLimit?: number;
}

export class GpuCoordinator {
  private readonly runtimes = new Map<string, RuntimeState>();
  private readonly pending = new Map<string, PendingWork>();
  private readonly workTelemetry = new Map<string, WorkTelemetry>();
  private readonly completedWorkTelemetry = new Map<string, WorkTelemetry>();
  private activeOneShotWorkItemId: string | null = null;
  private admitting = false;

  constructor(
    runtimes: ManagedRuntimeConfig[],
    private readonly store: GatewayStore,
    private readonly hooks: GpuCoordinatorHooks = {},
  ) {
    for (const runtime of runtimes) {
      this.runtimes.set(runtime.alias.toLowerCase(), {
        activeRequests: 0,
        activeWorkItemIds: new Set(),
        config: runtime,
        idleTimer: null,
        lastError: null,
        lastLoadError: null,
        lastUpstreamError: null,
        lastUsedAt: null,
        loadPhase: null,
        loadStartedAt: null,
        state: 'unloaded',
      });
    }
  }

  private chatModel(model: string | undefined): { runtimeAlias: string; upstreamModel: string } | undefined {
    if (!model) return undefined;
    const key = model.toLowerCase();
    const owner = this.runtimes.get(key);
    if (owner) return { runtimeAlias: owner.config.alias, upstreamModel: owner.config.upstreamModel };
    for (const runtime of this.runtimes.values()) {
      const entry = Object.entries(runtime.config.chatModels ?? {}).find(([alias]) => alias.toLowerCase() === key);
      if (entry) return { runtimeAlias: runtime.config.alias, upstreamModel: entry[1] };
    }
    return undefined;
  }

  hasModel(model: string | undefined): boolean {
    return this.chatModel(model) !== undefined;
  }

  listEmbeddingModels(): Array<{ alias: string; runtimeAlias: string; upstreamModel: string; baseUrl?: string; state: ManagedRuntimeState }> {
    return Array.from(this.runtimes.values()).flatMap((runtime) =>
      Object.entries(runtime.config.embeddingModels ?? {}).map(([alias, mapping]) => ({
        alias, runtimeAlias: runtime.config.alias, state: runtime.state,
        upstreamModel: typeof mapping === 'string' ? mapping : mapping.model,
        ...(typeof mapping === 'string' ? {} : { baseUrl: mapping.baseUrl }),
      })));
  }

  hasEmbeddingModel(model: string): boolean {
    return this.listEmbeddingModels().some((item) => item.alias === model);
  }

  async proxyEmbeddings(body: Record<string, unknown>, model: string, source: JobSource,
    priority: PriorityTier, maxQueueWaitMs?: number, signal?: AbortSignal,
    avoidRuntimeSwitch = false): Promise<Response> {
    const mapping = this.listEmbeddingModels().find((item) => item.alias === model);
    if (!mapping) return makeProxyError(404, `No managed embeddings model configured: ${model}`);
    return this.proxyRuntime('/embeddings', body, mapping.runtimeAlias, source, priority,
      maxQueueWaitMs, signal, mapping.upstreamModel, model, avoidRuntimeSwitch, mapping.baseUrl);
  }

  listModels(): string[] {
    return Array.from(this.runtimes.values())
      .filter((runtime) => runtime.config.enabled)
      .flatMap((runtime) => [runtime.config.alias, ...Object.keys(runtime.config.chatModels ?? {})])
      .sort();
  }

  listRuntimeModels(): Array<{
    alias: string;
    runtimeAlias: string;
    contextNotes: string | null;
    contextWindow: number | null;
    state: ManagedRuntimeState;
    healthUrl: string;
    upstreamModel: string;
    maxConcurrency: number;
    activeRequests: number;
    recommendedPromptBudget: number | null;
    supportsAudio: boolean;
    supportsReasoning: boolean;
    supportsStreaming: boolean;
  }> {
    return Array.from(this.runtimes.values())
      .flatMap((runtime) => Object.entries({
        [runtime.config.alias]: runtime.config.upstreamModel, ...runtime.config.chatModels,
      }).map(([alias, upstreamModel]) => ({
        activeRequests: runtime.activeRequests,
        alias,
        runtimeAlias: runtime.config.alias,
        contextNotes: runtime.config.contextNotes,
        contextWindow: runtime.config.contextWindow,
        healthUrl: runtime.config.healthUrl,
        maxConcurrency: runtime.config.maxConcurrency,
        recommendedPromptBudget: runtime.config.recommendedPromptBudget,
        state: runtime.state,
        supportsAudio: runtime.config.supportsAudio === true,
        supportsReasoning: runtime.config.supportsReasoning,
        supportsStreaming: runtime.config.supportsStreaming,
        upstreamModel,
      })))
      .sort((a, b) => a.alias.localeCompare(b.alias));
  }

  hasAudioModel(model: string): boolean {
    return this.runtimes.get(model.toLowerCase())?.config.supportsAudio === true;
  }

  async refreshRuntimeHealth(): Promise<void> {
    const checks = await Promise.all(Array.from(this.runtimes.values()).map(async (runtime) => ({
      healthy: await this.isHealthy(runtime.config),
      runtime,
    })));

    for (const { healthy, runtime } of checks) {
      const previousState = runtime.state;
      if (runtime.state === 'loading' || runtime.state === 'unloading' || runtime.activeRequests > 0) {
        continue;
      }

      if (healthy) {
        runtime.state = 'loaded';
        runtime.lastError = null;
        runtime.lastLoadError = null;
        runtime.loadPhase = 'ready';
        runtime.loadStartedAt = null;
        if (previousState !== 'loaded') {
          this.recordRuntimeTimeline('runtime_adopted_loaded', runtime, 'Runtime is already loaded and healthy');
        }
      } else if (runtime.state === 'loaded') {
        runtime.state = 'unloaded';
        runtime.loadPhase = null;
        runtime.loadStartedAt = null;
      }
    }
  }

  status(options: GpuCoordinatorStatusOptions = {}): {
    active_work: GpuQueueStatusItem[];
    gpu_queue: GpuQueueStatusItem[];
    loaded_model: string | null;
    loaded_models: string[];
    loading_model: string | null;
    managed_runtimes: ManagedRuntimeStatus[];
    recent_work: GpuQueueStatusItem[];
    runtime_timeline: RuntimeTimelineEvent[];
  } {
    const recentLimit = Math.max(1, Math.min(options.recentLimit ?? 20, 200));
    const timelineLimit = Math.max(1, Math.min(options.timelineLimit ?? 100, 500));
    const queued = this.store.listGpuWorkItems(500).filter((item) => (
      item.state === 'queued' || item.state === 'running'
    ));
    const runtimeTelemetry = this.runtimeTelemetryMap();

    const queue = queued
      .map((item) => this.workStatusItem(item, runtimeTelemetry))
      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));

    const runtimes = Array.from(this.runtimes.values())
      .map((runtime) => ({
        activeRequests: runtime.activeRequests,
        activeWorkItemIds: Array.from(runtime.activeWorkItemIds).sort(),
        alias: runtime.config.alias,
        baseUrl: runtime.config.baseUrl,
        enabled: runtime.config.enabled,
        healthUrl: runtime.config.healthUrl,
        idleTtlMs: runtime.config.idleTtlMs,
        lastError: runtime.lastError,
        lastLoadError: runtime.lastLoadError,
        lastUpstreamError: runtime.lastUpstreamError,
        lastUsedAt: runtime.lastUsedAt,
        ...this.runtimeLoadStatus(runtime, runtimeTelemetry.get(runtime.config.alias.toLowerCase())),
        loadTimeoutMs: runtime.config.loadTimeoutMs,
        maxConcurrency: runtime.config.maxConcurrency,
        prefillInputDone: runtimeTelemetry.get(runtime.config.alias.toLowerCase())?.prefillTokensDone ?? null,
        prefillInputTotal: runtimeTelemetry.get(runtime.config.alias.toLowerCase())?.prefillTokensTotal ?? null,
        prefillProgress: runtimeTelemetry.get(runtime.config.alias.toLowerCase())?.prefillProgress ?? null,
        prefillTaskId: runtimeTelemetry.get(runtime.config.alias.toLowerCase())?.prefillTaskId ?? null,
        queuedRequests: this.store
          .listQueuedGpuWorkItems()
          .filter((item) => item.model.toLowerCase() === runtime.config.alias.toLowerCase())
          .length,
        state: runtime.state,
        supportsAudio: runtime.config.supportsAudio === true,
        telemetryUpdatedAt: runtimeTelemetry.get(runtime.config.alias.toLowerCase())?.telemetryUpdatedAt ?? null,
        upstreamModel: runtime.config.upstreamModel,
      }))
      .sort((a, b) => a.alias.localeCompare(b.alias));

    const activeWork = this.store
      .listRunningGpuWorkItems()
      .map((item) => this.workStatusItem(item, runtimeTelemetry));
    const recentWork = this.store
      .listGpuWorkItems(Math.max(recentLimit * 2, 50))
      .filter((item) => item.state !== 'queued' && item.state !== 'running')
      .slice(0, recentLimit)
      .map((item) => this.workStatusItem(item, runtimeTelemetry));

    return {
      active_work: activeWork,
      gpu_queue: queue,
      loaded_model: this.loadedRuntimeModel(),
      loaded_models: Array.from(this.runtimes.values())
        .filter((runtime) => runtime.state === 'loaded')
        .map((runtime) => runtime.config.alias),
      loading_model: this.loadingRuntimeModel(),
      managed_runtimes: runtimes,
      recent_work: recentWork,
      runtime_timeline: this.store.listRuntimeTimelineEvents({ limit: timelineLimit }),
    };
  }

  ollamaImportStatus(owner: string): Record<string, unknown> | null {
    const runtime = this.runtimes.get(owner.toLowerCase())?.config;
    if (!runtime) return null;
    const enabled = Boolean(runtime.ollamaCreateModels?.length) && runtime.maxConcurrency === 1;
    return { enabled, runtime_alias: runtime.alias, allowed_models: runtime.ollamaCreateModels ?? [],
      max_concurrency: runtime.maxConcurrency, context_window: runtime.contextWindow,
      max_queue_wait_ms: 45_000, timeout_ms: runtime.loadTimeoutMs,
      blob_base_url: enabled ? new URL('/api/blobs', runtime.baseUrl).toString() : null,
      create_path: `/admin/runtimes/${encodeURIComponent(runtime.alias)}/ollama/create` };
  }

  async importOllamaModel(owner: string, body: OllamaCreateRequest, signal?: AbortSignal): Promise<Response> {
    const configured = this.runtimes.get(owner.toLowerCase())?.config;
    if (!configured?.ollamaCreateModels?.includes(body.model)) {
      return makeProxyError(404, 'This model is not allowlisted for imports on the requested runtime');
    }
    if (configured.maxConcurrency !== 1) return makeProxyError(409, 'Model imports require a serialized runtime');
    if (body.parameters?.num_ctx && configured.contextWindow && body.parameters.num_ctx > configured.contextWindow) {
      return makeProxyError(400, 'Requested model context exceeds the configured runtime context');
    }
    return new Promise<Response>((respond) => {
      void this.withRuntime({ model: configured.alias, source: 'openai', priority: 0, signal,
        maxQueueWaitMs: 45_000, metadata: { endpoint: '/admin/ollama/create', requestedModel: body.model,
          avoidRuntimeSwitch: true },
      }, async (runtime, runtimeSignal, lease) => {
        let finish!: () => void;
        let fail!: (error: Error) => void;
        const completed = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
        const response = await proxyOllamaCreate(runtime, body, runtimeSignal, (error, outcome) => {
          if (outcome === 'cancelled') this.cancelRuntimeRequest(lease.workItemId, 'Client cancelled model import');
          if (error || outcome === 'cancelled') fail(new Error(error ?? 'Client cancelled model import'));
          else finish();
        }, this.proxyTelemetryCallbacks(lease.workItemId));
        respond(response);
        await completed;
      }).catch((error: unknown) => {
        respond(makeProxyError(error instanceof GpuAdmissionError ? error.status : 503,
          error instanceof Error ? error.message : String(error)));
      });
    });
  }

  async proxyChatCompletions(
    body: Record<string, unknown>,
    model: string,
    source: JobSource,
    priority: PriorityTier,
    maxQueueWaitMs: number | undefined,
    signal?: AbortSignal,
    avoidRuntimeSwitch = false,
  ): Promise<Response> {
    const mapping = this.chatModel(model);
    return this.proxyRuntime('/chat/completions', body, mapping?.runtimeAlias ?? model, source, priority,
      maxQueueWaitMs, signal, mapping?.upstreamModel, model, avoidRuntimeSwitch);
  }

  async proxyResponses(
    body: Record<string, unknown>,
    model: string,
    source: JobSource,
    priority: PriorityTier,
    maxQueueWaitMs: number | undefined,
    signal?: AbortSignal,
    avoidRuntimeSwitch = false,
  ): Promise<Response> {
    const mapping = this.chatModel(model);
    return this.proxyRuntime('/responses', body, mapping?.runtimeAlias ?? model, source, priority,
      maxQueueWaitMs, signal, mapping?.upstreamModel, model, avoidRuntimeSwitch);
  }

  async proxyAudioSpeech(
    body: Record<string, unknown>,
    model: string,
    source: JobSource,
    priority: PriorityTier,
    maxQueueWaitMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.proxyRuntime('/audio/speech', body, model, source, priority, maxQueueWaitMs, signal);
  }

  async generateText(
    prompt: string,
    model: string,
    source: JobSource,
    priority: PriorityTier,
    publicJobId?: string | null,
    signal?: AbortSignal,
    onAdmitted?: () => void,
  ): Promise<string> {
    return this.withRuntime(
      { model, priority, publicJobId, signal, source },
      async (runtime, runtimeSignal, lease) => {
        onAdmitted?.();
        const parsed = await this.callRuntimeChatJson(
          runtime,
          {
            messages: [{ content: prompt, role: 'user' }],
            model,
            stream: false,
          },
          runtimeSignal,
          lease.workItemId,
        );

        const content = parsed.choices?.[0]?.message?.content;
        if (typeof content === 'string') return content;

        const outputText = parsed.output?.[0]?.content?.[0]?.text;
        if (typeof outputText === 'string') return outputText;

        return JSON.stringify(parsed);
      },
    );
  }

  async withRuntime<T>(
    options: AcquireOptions,
    handler: (runtime: ManagedRuntimeConfig, signal: AbortSignal, lease: GpuLease) => Promise<T>,
  ): Promise<T> {
    const mapping = this.chatModel(options.model);
    const lease = await this.acquire('runtime', mapping ? {
      ...options, model: mapping.runtimeAlias,
      metadata: { requestedModel: options.model, ...options.metadata },
    } : options);
    let releaseState: Exclude<GpuWorkState, 'queued' | 'running'> = 'succeeded';
    let errorText: string | undefined;
    try {
      return await handler(mapping ? { ...lease.runtime!, upstreamModel: mapping.upstreamModel } : lease.runtime!, lease.signal, lease);
    } catch (error) {
      const runtime = lease.runtime ? this.getRuntime(lease.runtime.alias) : null;
      releaseState = lease.signal.aborted ? 'cancelled' : 'failed';
      errorText = error instanceof Error ? error.message : String(error);
      if (runtime) {
        runtime.lastUpstreamError = errorText;
      }
      throw error;
    } finally {
      lease.release(releaseState, errorText);
    }
  }

  async runOneShotCommand<T>(
    options: AcquireOptions,
    handler: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquire('exclusive', options);
    let releaseState: Exclude<GpuWorkState, 'queued' | 'running'> = 'succeeded';
    let errorText: string | undefined;
    try {
      return await handler(lease.signal);
    } catch (error) {
      releaseState = lease.signal.aborted ? 'cancelled' : 'failed';
      errorText = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      lease.release(releaseState, errorText);
    }
  }

  cancelRuntimeRequest(workItemId: string, reason = 'Cancelled by user'): GpuWorkItem | null {
    return this.cancelWorkItem(workItemId, reason, 'cancelled');
  }

  cancelOpenAiRequests(options: { model?: string; reason?: string } = {}): GpuWorkItem[] {
    const model = options.model?.trim().toLowerCase();
    const reason = options.reason ?? 'OpenAI stop command received';
    const cancellable = this.store.listGpuWorkItems(1000).filter((item) => (
      item.source === 'openai' &&
      (item.state === 'queued' || item.state === 'running') &&
      (!model || String(JSON.parse(item.metadataJson).requestedModel ?? item.model).toLowerCase() === model)
    ));

    const cancelled: GpuWorkItem[] = [];
    for (const item of cancellable) {
      const result = this.cancelWorkItem(item.id, reason, 'cancelled');
      if (result) cancelled.push(result);
    }
    return cancelled;
  }

  cancelPublicJob(publicJobId: string, reason = 'Cancelled by user'): GpuWorkItem | null {
    const workItem = this.store.getGpuWorkItemForPublicJob(publicJobId);
    if (!workItem) return null;
    return this.cancelWorkItem(workItem.id, reason, 'cancelled');
  }

  timeoutPublicJob(publicJobId: string, reason = 'Queue wait timeout exceeded'): GpuWorkItem | null {
    const workItem = this.store.getGpuWorkItemForPublicJob(publicJobId);
    if (!workItem) return null;
    return this.cancelWorkItem(workItem.id, reason, 'timed_out');
  }

  async forceUnloadRuntime(alias: string, reason = 'Force unload requested'): Promise<Record<string, unknown>> {
    const runtime = this.getRuntime(alias);
    const affected = Array.from(runtime.activeWorkItemIds);
    for (const workItemId of affected) {
      this.cancelWorkItem(workItemId, reason, 'failed');
    }
    runtime.activeRequests = 0;
    runtime.activeWorkItemIds.clear();
    await this.stopRuntime(runtime, true);
    this.pump();
    return {
      alias: runtime.config.alias,
      affected_work_item_ids: affected,
      state: runtime.state,
    };
  }

  private async proxyRuntime(
    path: '/audio/speech' | '/chat/completions' | '/responses' | '/embeddings',
    body: Record<string, unknown>,
    model: string,
    source: JobSource,
    priority: PriorityTier,
    maxQueueWaitMs: number | undefined,
    signal?: AbortSignal,
    upstreamModel?: string,
    requestedModel = model,
    avoidRuntimeSwitch = false,
    upstreamBaseUrl?: string,
  ): Promise<Response> {
    let lease: GpuLease;
    try {
      lease = await this.acquire('runtime', {
        maxQueueWaitMs,
        metadata: { endpoint: `/v1${path}`, requestedModel, avoidRuntimeSwitch },
        model,
        priority,
        signal,
        source,
      });
    } catch (error) {
      if (error instanceof GpuAdmissionError) {
        return makeProxyError(error.status, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      return makeProxyError(503, message);
    }

    try {
      const upstream = this.runtimeToUpstream(lease.runtime!);
      if (upstreamModel) upstream.upstreamModel = upstreamModel;
      if (upstreamBaseUrl) upstream.baseUrl = upstreamBaseUrl;
      const requestBody = path === '/embeddings' ? body : mergeStopSequences(body, lease.runtime!.stopSequences);
      const telemetry = this.proxyTelemetryCallbacks(lease.workItemId);
      this.updateTelemetry(lease.workItemId, {
        phase: 'prefill',
        upstreamStartedAt: nowIso(),
      });
      const response = await proxyOpenAiJson(
        [upstream],
        path,
        requestBody,
        model,
        lease.signal,
        (errorText, outcome) => lease.release(
          this.proxyCompletionState(lease.signal, errorText, outcome),
          errorText,
        ),
        telemetry,
      );
      if (!response.ok) {
        this.getRuntime(model).lastUpstreamError = `HTTP ${response.status}`;
      } else {
        this.getRuntime(model).lastUpstreamError = null;
      }
      return response;
    } catch (error) {
      lease.release('failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private proxyCompletionState(
    signal: AbortSignal,
    errorText?: string,
    outcome?: ProxyCompletionOutcome,
  ): Exclude<GpuWorkState, 'queued' | 'running'> {
    if (outcome === 'cancelled' || signal.aborted) return 'cancelled';
    if (outcome === 'failed' || errorText) return 'failed';
    return 'succeeded';
  }

  private acquire(type: GpuWorkKind, options: AcquireOptions): Promise<GpuLease> {
    const model = options.model.trim();
    if (type === 'runtime' && !this.hasModel(model)) {
      return Promise.reject(new GpuAdmissionError(`No managed runtime configured for model: ${model}`, 404));
    }

    if (options.signal?.aborted) {
      return Promise.reject(new GpuAdmissionError('Client cancelled request', 499));
    }

    const workItem = this.store.createGpuWorkItem({
      deadlineAt: deadlineFromNow(options.maxQueueWaitMs),
      kind: type,
      metadata: options.metadata,
      model,
      priority: options.priority,
      publicJobId: options.publicJobId,
      source: options.source,
    });
    this.workTelemetry.set(workItem.id, {
      firstByteAt: null,
      phase: 'queued',
      requestBytes: 0,
      responseBytes: 0,
      upstreamName: null,
      upstreamFinishedAt: null,
      upstreamStartedAt: null,
    });
    this.recordWorkTimeline(workItem, 'work_queued', `Queued ${workItem.model}`, {
      priority: workItem.priority,
      publicJobId: workItem.publicJobId,
      ...runtimeDescriptor(workItem.kind),
    });

    return new Promise<GpuLease>((resolve, reject) => {
      const controller = new AbortController();
      const pending: PendingWork = {
        controller,
        kind: type,
        model,
        reject,
        resolve,
        timeout: null,
      };

      const onClientAbort = () => {
        this.cancelWorkItem(workItem.id, 'Client cancelled request', 'cancelled');
      };
      if (options.signal) {
        pending.clientAbort = onClientAbort;
        pending.clientSignal = options.signal;
        options.signal.addEventListener('abort', onClientAbort, { once: true });
      }

      if (options.maxQueueWaitMs !== undefined) {
        pending.timeout = setTimeout(() => {
          this.cancelWorkItem(workItem.id, 'GPU queue wait timeout exceeded', 'timed_out');
        }, options.maxQueueWaitMs);
        pending.timeout.unref?.();
      }

      this.pending.set(workItem.id, pending);
      this.pump();
    });
  }

  private pump(): void {
    if (this.admitting || this.activeOneShotWorkItemId) return;
    const item = this.takeNextAdmissibleQueued();
    if (!item) return;

    this.admitting = true;
    void this.admit(item).finally(() => {
      this.admitting = false;
      this.pump();
    });
  }

  private async admit(item: GpuWorkItem): Promise<void> {
    const pending = this.pending.get(item.id);
    if (!pending) return;
    this.clearPendingTimeout(pending);

    if (pending.controller.signal.aborted) {
      pending.reject(new GpuAdmissionError('Client cancelled request', 499));
      this.cleanupPending(item.id);
      return;
    }

    const running = this.store.startGpuWorkItem(item.id);
    if (!running) {
      pending.reject(new GpuAdmissionError(`GPU work item is no longer queued: ${item.id}`, 409));
      this.cleanupPending(item.id);
      return;
    }
    this.recordWorkTimeline(running, 'work_started', `Started ${running.model}`, {
      ...runtimeDescriptor(running.kind),
    });

    try {
      if (item.kind === 'runtime') {
        this.updateTelemetry(item.id, { phase: 'loading_model' });
        const avoidRuntimeSwitch = JSON.parse(item.metadataJson).avoidRuntimeSwitch === true;
        const runtime = await this.ensureRuntimeReady(item.model, pending.controller.signal, avoidRuntimeSwitch);
        if (pending.controller.signal.aborted) {
          this.finishWorkItem(item.id, 'cancelled', 'Client cancelled request');
          this.scheduleIdleUnload(runtime);
          pending.reject(new GpuAdmissionError('Client cancelled request', 499));
          this.cleanupPending(item.id);
          return;
        }

        runtime.activeRequests += 1;
        runtime.activeWorkItemIds.add(item.id);
        runtime.lastUsedAt = nowIso();
        this.updateTelemetry(item.id, { phase: 'admitted' });
        pending.resolve({
          model: runtime.config.alias,
          release: this.once((state = 'succeeded', errorText?: string) => {
            runtime.activeRequests = Math.max(0, runtime.activeRequests - 1);
            runtime.activeWorkItemIds.delete(item.id);
            runtime.lastUsedAt = nowIso();
            if (state === 'failed') runtime.lastError = errorText ?? 'Runtime request failed';
            this.finishWorkItem(item.id, state, errorText);
            this.cleanupPending(item.id);
            this.scheduleIdleUnload(runtime);
            this.pump();
          }),
          runtime: runtime.config,
          signal: pending.controller.signal,
          workItemId: item.id,
        });
        return;
      }

      await this.unloadLoadedRuntime();
      if (pending.controller.signal.aborted) {
        this.finishWorkItem(item.id, 'cancelled', 'Client cancelled request');
        pending.reject(new GpuAdmissionError('Client cancelled request', 499));
        this.cleanupPending(item.id);
        return;
      }

      this.activeOneShotWorkItemId = item.id;
      this.updateTelemetry(item.id, { phase: 'command_running' });
      pending.resolve({
        model: item.model,
        release: this.once((state = 'succeeded', errorText?: string) => {
          if (this.activeOneShotWorkItemId === item.id) {
            this.activeOneShotWorkItemId = null;
          }
          this.finishWorkItem(item.id, state, errorText);
          this.cleanupPending(item.id);
          this.pump();
        }),
        signal: pending.controller.signal,
        workItemId: item.id,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finishWorkItem(item.id, 'failed', message);
      pending.reject(
        error instanceof GpuAdmissionError ? error : new GpuAdmissionError(message, 503),
      );
      this.cleanupPending(item.id);
    }
  }

  private async ensureRuntimeReady(model: string, signal?: AbortSignal, avoidRuntimeSwitch = false): Promise<RuntimeState> {
    const runtime = this.getRuntime(model);
    this.clearIdleTimer(runtime);

    if (runtime.state === 'loaded' && await this.isHealthy(runtime.config)) {
      runtime.lastError = null;
      runtime.loadPhase = 'ready';
      runtime.loadStartedAt = null;
      return runtime;
    }

    if (await this.isHealthy(runtime.config)) {
      await this.unloadLoadedRuntime(runtime, avoidRuntimeSwitch);
      runtime.state = 'loaded';
      runtime.lastError = null;
      runtime.lastLoadError = null;
      runtime.loadPhase = 'ready';
      runtime.loadStartedAt = null;
      runtime.lastUsedAt = nowIso();
      this.recordRuntimeTimeline('runtime_adopted_loaded', runtime, 'Runtime is already loaded and healthy');
      return runtime;
    }

    await this.unloadLoadedRuntime(runtime, avoidRuntimeSwitch);

    if (signal?.aborted) {
      throw new GpuAdmissionError('Client cancelled request', 499);
    }

    runtime.state = 'loading';
    runtime.lastError = null;
    runtime.lastLoadError = null;
    runtime.loadPhase = 'starting_service';
    runtime.loadStartedAt = nowIso();
    this.recordRuntimeTimeline('runtime_load_started', runtime, 'Load started');
    try {
      this.resetRuntimeLoadProgress(runtime.config);
      await this.runServiceCommand(
        runtime.config,
        runtime.config.startArgs,
        runtime.config.loadTimeoutMs,
        signal,
      );
      runtime.loadPhase = 'waiting_for_health';
      await this.waitForHealth(runtime.config, true, runtime.config.loadTimeoutMs, signal);
      runtime.state = 'loaded';
      runtime.lastError = null;
      runtime.lastLoadError = null;
      runtime.loadPhase = 'ready';
      runtime.loadStartedAt = null;
      runtime.lastUsedAt = nowIso();
      this.recordRuntimeTimeline('runtime_load_succeeded', runtime, 'Load succeeded');
      return runtime;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.state = 'failed';
      runtime.lastError = message;
      runtime.lastLoadError = message;
      runtime.loadPhase = 'failed';
      this.recordRuntimeTimeline('runtime_load_failed', runtime, 'Load failed', {
        errorText: truncateMessage(message),
      });
      if (error instanceof GpuAdmissionError) {
        throw error;
      }
      throw new Error(`Model ${runtime.config.alias} failed to load: ${message}`);
    }
  }

  private canStayLoadedTogether(a: RuntimeState, b: RuntimeState): boolean {
    const lists = (from: RuntimeState, to: RuntimeState) => (from.config.canStayLoadedWith ?? [])
      .some((alias) => alias.toLowerCase() === to.config.alias.toLowerCase());
    return lists(a, b) || lists(b, a);
  }

  private async unloadLoadedRuntime(target?: RuntimeState, avoidRuntimeSwitch = false): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      if (target && (runtime === target || this.canStayLoadedTogether(runtime, target))) continue;
      if (runtime.activeRequests > 0) {
        throw new Error(`Cannot unload active runtime: ${runtime.config.alias}`);
      }
      if (runtime.state !== 'loaded' && !await this.isHealthy(runtime.config, 'any')) {
        if (runtime.state !== 'failed') runtime.state = 'unloaded';
        if (runtime.state === 'unloaded') {
          runtime.loadPhase = null;
          runtime.loadStartedAt = null;
        }
        continue;
      }

      // Check at the stop boundary: foreground work may have changed residency
      // after this background batch entered the queue. Return it to the caller
      // instead of leaving pending work that would prevent the idle timer.
      if (avoidRuntimeSwitch) {
        throw new GpuAdmissionError(`Background embedding deferred: runtime ${runtime.config.alias} is resident`, 409);
      }
      if (!await this.stopRuntime(runtime)) {
        throw new GpuAdmissionError(runtime.lastError ?? `Runtime ${runtime.config.alias} did not stop`, 503);
      }
    }
  }

  private async stopRuntime(runtime: RuntimeState, force = false): Promise<boolean> {
    this.clearIdleTimer(runtime);
    if (runtime.activeRequests > 0 && !force) return false;

    runtime.state = 'unloading';
    runtime.loadPhase = 'unloading';
    runtime.loadStartedAt = null;
    this.recordRuntimeTimeline('runtime_unload_started', runtime, force ? 'Force unload started' : 'Unload started');
    try {
      await this.runServiceCommand(runtime.config, runtime.config.stopArgs, runtime.config.stopTimeoutMs);
      await this.waitForHealth(runtime.config, false, runtime.config.stopTimeoutMs);
      runtime.state = 'unloaded';
      runtime.lastError = null;
      runtime.loadPhase = null;
      this.recordRuntimeTimeline('runtime_unload_succeeded', runtime, 'Unload succeeded');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.state = 'failed';
      runtime.lastError = message;
      runtime.loadPhase = 'failed';
      this.recordRuntimeTimeline('runtime_unload_failed', runtime, 'Unload failed', {
        errorText: truncateMessage(message),
      });
      return false;
    }
  }

  private scheduleIdleUnload(runtime: RuntimeState): void {
    this.clearIdleTimer(runtime);
    if (runtime.activeRequests > 0 || runtime.state !== 'loaded') return;

    runtime.idleTimer = setTimeout(() => {
      const pendingWorkDecidesResidency = [
        ...this.store.listQueuedGpuWorkItems(),
        ...this.store.listRunningGpuWorkItems(),
      ].some((item) => {
        const owner = item.kind === 'runtime' ? this.runtimes.get(item.model.toLowerCase()) : undefined;
        return !owner || owner === runtime || !this.canStayLoadedTogether(owner, runtime);
      });
      if (runtime.activeRequests > 0 || pendingWorkDecidesResidency) {
        this.pump();
        return;
      }
      void this.stopRuntime(runtime).finally(() => this.pump());
    }, runtime.config.idleTtlMs);
    runtime.idleTimer.unref?.();
  }

  private async waitForHealth(
    runtime: ManagedRuntimeConfig,
    expectedHealthy: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (signal?.aborted) {
        throw new GpuAdmissionError('Client cancelled request', 499);
      }
      // A group is ready only when all endpoints answer, and stopped only
      // when none answer. One dead companion must not hide another resident.
      const healthy = await this.isHealthy(runtime, expectedHealthy ? 'all' : 'any');
      if (healthy === expectedHealthy) return;
      await sleep(1000);
    }
    const action = expectedHealthy ? 'load' : 'unload';
    const target = expectedHealthy ? 'ready' : 'stopped';
    throw new GpuAdmissionError(
      `Model ${runtime.alias} ${action} timeout after ${timeoutMs}ms: health did not become ${target} at ${runtime.healthUrl}`,
      expectedHealthy ? 504 : 503,
    );
  }

  private async isHealthy(runtime: ManagedRuntimeConfig, mode: 'all' | 'any' = 'all'): Promise<boolean> {
    const urls = [...new Set([runtime.healthUrl, ...(runtime.healthUrls ?? [])])];
    const results = await Promise.all(urls.map((healthUrl) => this.endpointIsHealthy(
      healthUrl === runtime.healthUrl ? runtime : { ...runtime, healthUrl },
    )));
    return mode === 'all' ? results.every(Boolean) : results.some(Boolean);
  }

  private async endpointIsHealthy(runtime: ManagedRuntimeConfig): Promise<boolean> {
    if (this.hooks.isHealthy) return this.hooks.isHealthy(runtime);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(runtime.healthUrl, { signal: controller.signal });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async runServiceCommand(
    runtime: ManagedRuntimeConfig,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new GpuAdmissionError('Client cancelled request', 499);
    }

    if (this.hooks.runServiceCommand) {
      await this.hooks.runServiceCommand(runtime, args, timeoutMs, signal);
      return;
    }

    try {
      await execFileAsync(runtime.serviceScript, args, {
        cwd: dirname(runtime.serviceScript),
        signal,
        timeout: timeoutMs,
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'stderr' in error) {
        const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
        if (stderr) throw new Error(stderr);
      }
      throw error;
    }
  }

  private runtimeToUpstream(runtime: ManagedRuntimeConfig): OpenAiUpstreamConfig {
    return {
      apiKey: '',
      apiKeyEnv: '',
      baseUrl: runtime.baseUrl,
      models: [runtime.alias],
      name: runtime.alias,
      timeoutMs: runtime.loadTimeoutMs,
      upstreamModel: runtime.upstreamModel,
    };
  }

  private async callRuntimeChatJson(
    runtime: ManagedRuntimeConfig,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    workItemId?: string,
  ): Promise<{
    choices?: Array<{ message?: { content?: unknown } }>;
    output?: Array<{ content?: Array<{ text?: unknown }> }>;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Upstream ${runtime.alias} timeout after ${runtime.loadTimeoutMs}ms`)),
      runtime.loadTimeoutMs,
    );
    const abort = () => controller.abort(signal?.reason ?? new Error('Request cancelled'));
    signal?.addEventListener('abort', abort, { once: true });

    try {
      const requestBody = JSON.stringify({
        ...mergeStopSequences(body, runtime.stopSequences),
        model: runtime.upstreamModel || body.model,
      });
      if (workItemId) {
        this.updateTelemetry(workItemId, {
          phase: 'prefill',
          requestBytes: byteLength(requestBody),
          upstreamName: runtime.alias,
          upstreamStartedAt: nowIso(),
        });
      }
      const response = await fetch(`${runtime.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        body: requestBody,
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
        signal: controller.signal,
      });
      if (workItemId) {
        this.markFirstByte(workItemId);
      }
      const text = await response.text();
      if (workItemId) {
        this.addResponseBytes(workItemId, byteLength(text));
      }
      if (!response.ok) {
        this.getRuntime(runtime.alias).lastUpstreamError = `HTTP ${response.status}: ${text.slice(0, 500)}`;
        throw new Error(`Managed runtime request failed (${response.status}): ${text.slice(0, 500)}`);
      }
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  private runtimeLoadStatus(runtime: RuntimeState, telemetry?: RuntimeProgressTelemetry): {
    loadElapsedMs: number | null;
    loadPhase: string | null;
    loadProgress: number | null;
    loadProgressSource: string | null;
    loadStartedAt: string | null;
  } {
    if (runtime.state === 'loaded') {
      return {
        loadElapsedMs: null,
        loadPhase: telemetry?.loadPhase ?? runtime.loadPhase ?? 'ready',
        loadProgress: 1,
        loadProgressSource: 'health',
        loadStartedAt: null,
      };
    }

    if (runtime.state !== 'loading' || !runtime.loadStartedAt) {
      return {
        loadElapsedMs: null,
        loadPhase: telemetry?.loadPhase ?? runtime.loadPhase,
        loadProgress: null,
        loadProgressSource: null,
        loadStartedAt: runtime.loadStartedAt,
      };
    }

    const elapsed = ageMs(runtime.loadStartedAt) ?? 0;
    const fileProgress = telemetry?.loadProgress ?? null;
    return {
      loadElapsedMs: elapsed,
      loadPhase: telemetry?.loadPhase ?? runtime.loadPhase,
      loadProgress: fileProgress,
      loadProgressSource: fileProgress === null ? null : 'progress_file',
      loadStartedAt: runtime.loadStartedAt,
    };
  }

  private workStatusItem(
    item: GpuWorkItem,
    runtimeTelemetry: Map<string, RuntimeProgressTelemetry>,
  ): GpuQueueStatusItem {
    const itemFailureCategory = failureCategory(item.state, item.errorText);
    const metadata = JSON.parse(item.metadataJson) as Record<string, unknown>;
    return {
      activeDurationMs: this.workActiveDurationMs(item),
      ageMs: ageMs(item.createdAt) ?? 0,
      createdAt: item.createdAt,
      deadlineAt: item.deadlineAt,
      errorText: item.errorText,
      failureCategory: itemFailureCategory,
      finishedAt: item.finishedAt,
      id: item.id,
      model: typeof metadata.requestedModel === 'string' ? metadata.requestedModel : item.model,
      priority: item.priority,
      publicJobId: item.publicJobId,
      runtimeAlias: item.model,
      ...runtimeDescriptor(item.kind),
      source: item.source,
      startedAt: item.startedAt,
      state: item.state,
      ...this.telemetryStatus(item.id, item.model, runtimeTelemetry),
    };
  }

  private finishWorkItem(
    workItemId: string,
    state: Exclude<GpuWorkState, 'queued' | 'running'>,
    errorText?: string,
  ): GpuWorkItem | null {
    const before = this.store.getGpuWorkItemById(workItemId);
    const finished = this.store.finishGpuWorkItem(workItemId, state, errorText);
    if (finished) {
      // finishGpuWorkItem returns the persisted row when another completion
      // already won the race. Keep telemetry aligned with that terminal row,
      // rather than allowing a late callback to overwrite its outcome.
      const terminalState = finished.state === 'queued' || finished.state === 'running'
        ? state
        : finished.state;
      this.finishTelemetry(workItemId, terminalState, finished.finishedAt);
    }
    if (before && (before.state === 'queued' || before.state === 'running') && finished) {
      const category = failureCategory(state, errorText);
      this.recordWorkTimeline(
        finished,
        workEventType(state),
        this.workTimelineMessage(finished, state, category),
        {
          errorText: errorText ? truncateMessage(errorText) : null,
          failureCategory: category,
          ...runtimeDescriptor(finished.kind),
        },
      );
    }
    return finished;
  }

  private workTimelineMessage(
    item: GpuWorkItem,
    state: Exclude<GpuWorkState, 'queued' | 'running'>,
    category: string | null,
  ): string {
    const descriptor = runtimeDescriptor(item.kind);
    const label = descriptor.runtimeMode === 'one_shot_command'
      ? `${item.model} one-shot`
      : item.model;
    if (state === 'succeeded') return `${label} succeeded`;
    if (state === 'cancelled') return `${label} cancelled`;
    if (state === 'timed_out') return `${label} timed out`;
    return `${label} failed${category ? ` (${category.replace(/_/g, ' ')})` : ''}`;
  }

  private workActiveDurationMs(item: GpuWorkItem): number | null {
    if (!item.startedAt) return null;
    if (!item.finishedAt) return ageMs(item.startedAt);
    const started = Date.parse(item.startedAt);
    const finished = Date.parse(item.finishedAt);
    if (!Number.isFinite(started) || !Number.isFinite(finished)) return null;
    return Math.max(0, finished - started);
  }

  private recordWorkTimeline(
    item: GpuWorkItem,
    eventType: RuntimeTimelineEventType,
    message: string,
    metadata: Record<string, unknown> = {},
  ): void {
    try {
      this.store.insertRuntimeTimelineEvent({
        eventType,
        message: truncateMessage(message),
        metadata,
        runtimeAlias: item.model,
        source: item.source,
        state: item.state,
        workItemId: item.id,
      });
    } catch {
      // Timeline telemetry must never interrupt inference.
    }
  }

  private recordRuntimeTimeline(
    eventType: RuntimeTimelineEventType,
    runtime: RuntimeState,
    message: string,
    metadata: Record<string, unknown> = {},
  ): void {
    try {
      this.store.insertRuntimeTimelineEvent({
        eventType,
        message: truncateMessage(`${runtime.config.alias}: ${message}`),
        metadata: {
          healthUrl: runtime.config.healthUrl,
          maxConcurrency: runtime.config.maxConcurrency,
          upstreamModel: runtime.config.upstreamModel,
          ...metadata,
        },
        runtimeAlias: runtime.config.alias,
        state: runtime.state,
      });
    } catch {
      // Timeline telemetry must never interrupt runtime management.
    }
  }

  private runtimeTelemetryMap(): Map<string, RuntimeProgressTelemetry> {
    const telemetry = new Map<string, RuntimeProgressTelemetry>();
    for (const runtime of this.runtimes.values()) {
      telemetry.set(runtime.config.alias.toLowerCase(), this.readRuntimeTelemetry(runtime.config));
    }
    return telemetry;
  }

  private readRuntimeTelemetry(runtime: ManagedRuntimeConfig): RuntimeProgressTelemetry {
    if (!runtime.loadProgressPath) return emptyRuntimeTelemetry();
    try {
      return parseRuntimeTelemetryText(readFileSync(runtime.loadProgressPath, 'utf8'));
    } catch {
      return emptyRuntimeTelemetry();
    }
  }

  private resetRuntimeLoadProgress(runtime: ManagedRuntimeConfig): void {
    if (!runtime.loadProgressPath) return;
    try {
      mkdirSync(dirname(runtime.loadProgressPath), { recursive: true });
      writeFileSync(
        runtime.loadProgressPath,
        JSON.stringify({
          load_phase: 'starting',
          load_progress: null,
          prefill_progress: null,
          updated_at: nowIso(),
        }) + '\n',
        'utf8',
      );
    } catch {
      // Progress files are optional telemetry; failing to write one must not block loading.
    }
  }

  private telemetryStatus(workItemId: string, model?: string, runtimeTelemetry?: Map<string, RuntimeProgressTelemetry>): {
    bandwidthBps: number;
    phase: string;
    prefillProgress: number | null;
    prefillTaskId: number | null;
    prefillInputDone: number | null;
    prefillInputTotal: number | null;
    requestBytes: number;
    responseBytes: number;
    timeToFirstByteMs: number | null;
    upstreamElapsedMs: number | null;
    upstreamName: string | null;
  } {
    const telemetry = this.workTelemetry.get(workItemId) ?? this.completedWorkTelemetry.get(workItemId);
    if (!telemetry) {
      return {
        bandwidthBps: 0,
        phase: 'unknown',
        prefillInputDone: null,
        prefillInputTotal: null,
        prefillProgress: null,
        prefillTaskId: null,
        requestBytes: 0,
        responseBytes: 0,
        timeToFirstByteMs: null,
        upstreamElapsedMs: null,
        upstreamName: null,
      };
    }

    const startedAt = telemetry.upstreamStartedAt;
    const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN;
    const finishedMs = telemetry.upstreamFinishedAt ? Date.parse(telemetry.upstreamFinishedAt) : Number.NaN;
    const elapsed = Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(0, finishedMs - startedMs)
      : ageMs(startedAt);
    const firstByte = telemetry.firstByteAt && startedAt
      ? Math.max(0, Date.parse(telemetry.firstByteAt) - Date.parse(startedAt))
      : null;
    const bytes = telemetry.requestBytes + telemetry.responseBytes;
    const seconds = elapsed && elapsed > 0 ? elapsed / 1000 : 0;
    const runtimeProgress = model ? runtimeTelemetry?.get(model.toLowerCase()) : undefined;
    const progressUpdatedMs = runtimeProgress?.telemetryUpdatedAt
      ? Date.parse(runtimeProgress.telemetryUpdatedAt)
      : Number.NaN;
    const prefillProgress = runtimeProgress?.prefillProgress ?? null;
    const currentRequestProgress = !telemetry.upstreamFinishedAt
      && prefillProgress !== null
      && Number.isFinite(startedMs)
      && Number.isFinite(progressUpdatedMs)
      && progressUpdatedMs >= startedMs
      && this.isFreshTelemetry(runtimeProgress?.telemetryUpdatedAt);
    const currentRequestPrefill = currentRequestProgress && prefillProgress < 1;
    const includePrefill = currentRequestProgress
      && (currentRequestPrefill || telemetry.phase === 'prefill');
    return {
      bandwidthBps: seconds > 0 ? Math.round(bytes / seconds) : 0,
      phase: currentRequestPrefill ? 'prefill' : telemetry.phase,
      prefillInputDone: includePrefill ? runtimeProgress?.prefillTokensDone ?? null : null,
      prefillInputTotal: includePrefill ? runtimeProgress?.prefillTokensTotal ?? null : null,
      prefillProgress: includePrefill ? runtimeProgress?.prefillProgress ?? null : null,
      prefillTaskId: includePrefill ? runtimeProgress?.prefillTaskId ?? null : null,
      requestBytes: telemetry.requestBytes,
      responseBytes: telemetry.responseBytes,
      timeToFirstByteMs: firstByte,
      upstreamElapsedMs: elapsed,
      upstreamName: telemetry.upstreamName,
    };
  }

  private isFreshTelemetry(updatedAt: string | null | undefined): boolean {
    if (!updatedAt) return false;
    const updated = Date.parse(updatedAt);
    if (!Number.isFinite(updated)) return false;
    return Date.now() - updated <= 30000;
  }

  private updateTelemetry(workItemId: string, patch: Partial<WorkTelemetry>): void {
    const telemetry = this.workTelemetry.get(workItemId);
    if (!telemetry || telemetry.upstreamFinishedAt) return;
    this.workTelemetry.set(workItemId, { ...telemetry, ...patch });
  }

  private finishTelemetry(
    workItemId: string,
    state: Exclude<GpuWorkState, 'queued' | 'running'>,
    finishedAt: string | null,
  ): void {
    const telemetry = this.workTelemetry.get(workItemId);
    if (!telemetry || telemetry.upstreamFinishedAt) return;
    this.workTelemetry.set(workItemId, {
      ...telemetry,
      phase: telemetry.upstreamStartedAt
        ? state === 'succeeded' ? 'completed' : state
        : telemetry.phase,
      upstreamFinishedAt: telemetry.upstreamStartedAt ? finishedAt : null,
    });
  }

  private addResponseBytes(workItemId: string, bytes: number): void {
    const telemetry = this.workTelemetry.get(workItemId);
    if (!telemetry || telemetry.upstreamFinishedAt) return;
    this.workTelemetry.set(workItemId, {
      ...telemetry,
      phase: telemetry.firstByteAt ? 'streaming' : 'receiving',
      responseBytes: telemetry.responseBytes + bytes,
    });
  }

  private markFirstByte(workItemId: string): void {
    const telemetry = this.workTelemetry.get(workItemId);
    if (!telemetry || telemetry.upstreamFinishedAt) return;
    this.workTelemetry.set(workItemId, {
      ...telemetry,
      firstByteAt: telemetry.firstByteAt ?? nowIso(),
      phase: 'streaming',
    });
  }

  private proxyTelemetryCallbacks(workItemId: string): ProxyTelemetryCallbacks {
    return {
      onFirstByte: () => this.markFirstByte(workItemId),
      onRequestBytes: (bytes) => {
        const telemetry = this.workTelemetry.get(workItemId);
        if (!telemetry || telemetry.upstreamFinishedAt) return;
        this.workTelemetry.set(workItemId, {
          ...telemetry,
          requestBytes: telemetry.requestBytes + bytes,
        });
      },
      onResponseBytes: (bytes) => this.addResponseBytes(workItemId, bytes),
      onUpstreamSelected: (upstreamName) => this.updateTelemetry(workItemId, { upstreamName }),
    };
  }

  private getRuntime(model: string): RuntimeState {
    const runtime = this.runtimes.get(model.toLowerCase());
    if (!runtime) throw new Error(`No managed runtime configured for model: ${model}`);
    return runtime;
  }

  private loadedRuntimeModel(): string | null {
    for (const runtime of this.runtimes.values()) {
      if (runtime.state === 'loaded') return runtime.config.alias;
    }
    return null;
  }

  private loadingRuntimeModel(): string | null {
    for (const runtime of this.runtimes.values()) {
      if (runtime.state === 'loading') return runtime.config.alias;
    }
    return null;
  }

  private takeNextAdmissibleQueued(): GpuWorkItem | null {
    const queued = this.store.listQueuedGpuWorkItems();
    for (const item of queued) {
      const pending = this.pending.get(item.id);
      if (!pending) continue;
      if (item.deadlineAt && Date.parse(item.deadlineAt) <= Date.now()) {
        this.cancelWorkItem(item.id, 'GPU queue wait timeout exceeded', 'timed_out');
        continue;
      }

      const busy = Array.from(this.runtimes.values()).filter((runtime) => runtime.activeRequests > 0);
      if (!busy.length) {
        return item;
      }

      if (item.kind !== 'runtime') {
        return null;
      }

      const runtime = this.getRuntime(item.model);
      if (busy.some((other) => other !== runtime && !this.canStayLoadedTogether(other, runtime))) {
        return null;
      }

      if (runtime.activeRequests >= runtime.config.maxConcurrency) {
        return null;
      }

      return item;
    }
    return null;
  }

  private cancelWorkItem(
    workItemId: string,
    reason: string,
    state: 'cancelled' | 'failed' | 'timed_out',
  ): GpuWorkItem | null {
    const item = this.store.getGpuWorkItemById(workItemId);
    if (!item) return null;

    const pending = this.pending.get(workItemId);
    const finished = this.finishWorkItem(workItemId, state, reason);
    if (pending) {
      pending.controller.abort(new Error(reason));
      if (item.state === 'queued') {
        const status = state === 'timed_out' ? 504 : state === 'cancelled' ? 499 : 503;
        pending.reject(new GpuAdmissionError(reason, status));
        this.cleanupPending(workItemId);
      }
    }

    if (item.publicJobId && state === 'cancelled') {
      this.store.cancelJob(item.publicJobId, reason);
    } else if (item.publicJobId && state === 'failed') {
      this.store.failJob(item.publicJobId, reason);
    } else if (item.publicJobId && state === 'timed_out') {
      this.store.timeoutJob(item.publicJobId, reason);
    }

    this.pump();
    return finished;
  }

  private cleanupPending(workItemId: string): void {
    const pending = this.pending.get(workItemId);
    if (!pending) return;
    const telemetry = this.workTelemetry.get(workItemId);
    if (telemetry) {
      this.completedWorkTelemetry.set(workItemId, { ...telemetry });
      this.pruneCompletedTelemetry();
    }
    this.clearPendingTimeout(pending);
    if (pending.clientAbort) {
      pending.clientSignal?.removeEventListener('abort', pending.clientAbort);
    }
    this.pending.delete(workItemId);
    this.workTelemetry.delete(workItemId);
  }

  private pruneCompletedTelemetry(): void {
    while (this.completedWorkTelemetry.size > 100) {
      const oldest = this.completedWorkTelemetry.keys().next().value;
      if (!oldest) return;
      this.completedWorkTelemetry.delete(oldest);
    }
  }

  private clearPendingTimeout(pending: PendingWork): void {
    if (!pending.timeout) return;
    clearTimeout(pending.timeout);
    pending.timeout = null;
  }

  private clearIdleTimer(runtime: RuntimeState): void {
    if (!runtime.idleTimer) return;
    clearTimeout(runtime.idleTimer);
    runtime.idleTimer = null;
  }

  private once<T extends (...args: never[]) => void>(fn: T): T {
    let called = false;
    return ((...args: Parameters<T>) => {
      if (called) return;
      called = true;
      fn(...args);
    }) as T;
  }
}
