import path from 'node:path';
import { readFileSync } from 'node:fs';
import { FastMCP } from 'fastmcp';
import {
  CONFIG_KEYS,
  GatewayStore,
  GpuCoordinator,
  initialConfigEntries,
  LlamaCliBackend,
  ModelRegistry,
  OpenAiUpstreamPool,
  redactForStatus,
  resolveGatewayConfig,
  ensureDir,
  isLoopbackHost,
} from '@local-model-gateway/core';
import { registerOpenAiRoutes } from './openai-routes.js';
import { registerAdminRoutes } from './admin-routes.js';
import { registerFastMcpResponseHandling } from './fastmcp-response.js';
import { Scheduler } from '@local-model-gateway/core';
import { registerTools } from './tools/index.js';
import type { ActiveRuntimeSettings, GatewayConfig } from '@local-model-gateway/core';
import { registerDashboardRoute } from './dashboard.js';
import {
  CLIENT_GUIDE_PATH,
  CLIENT_GUIDE_RESOURCE_URI,
  clientGuide,
  type DiscoveryManifest,
} from './client-guide.js';

type Semver = `${number}.${number}.${number}`;

function readGatewayVersion(): Semver {
  for (const relativePath of ['../../package.json', '../package.json']) {
    try {
      const raw = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+$/.test(parsed.version)) {
        return parsed.version as Semver;
      }
    } catch {
      // Source and built files have different relative locations.
    }
  }
  return '0.0.0';
}

const GATEWAY_VERSION = readGatewayVersion();

function applyRuntimeSettings(
  envConfig: GatewayConfig,
  runtimeSettings: ActiveRuntimeSettings,
): GatewayConfig {
  return {
    ...envConfig,
    defaultModel: runtimeSettings.defaultModel || envConfig.defaultModel,
    maxQueue: runtimeSettings.maxQueue || envConfig.maxQueue,
    historyTtlDays: runtimeSettings.historyTtlDays || envConfig.historyTtlDays,
    maxQueueWaitMs: runtimeSettings.maxQueueWaitMs || envConfig.maxQueueWaitMs,
    modelSourceDir: runtimeSettings.modelSourceDir || envConfig.modelSourceDir,
    timeoutMs: runtimeSettings.backendTimeoutMs || envConfig.timeoutMs,
  };
}

function authorized(request: Request, authToken: string): boolean {
  if (!authToken) return true;
  const header = request.headers.get('authorization') ?? '';
  return header === `Bearer ${authToken}`;
}

export function cappedInteger(value: string | undefined, fallback: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(1, Math.min(Math.trunc(numeric), max));
}

function gatewayUrls(config: GatewayConfig): {
  base: string;
  dashboard: string;
  documentation: string;
  mcp: string;
  openai: string;
  status: string;
} {
  const base = `http://${config.host}:${config.port}`;
  return {
    base,
    dashboard: `${base}/dashboard`,
    documentation: `${base}${CLIENT_GUIDE_PATH}`,
    mcp: `${base}/mcp`,
    openai: `${base}/v1`,
    status: `${base}/status`,
  };
}

export function publicGatewayPath(pathname: string): boolean {
  return (
    pathname === '/health' ||
    pathname === '/dashboard' ||
    pathname === CLIENT_GUIDE_PATH ||
    pathname === '/.well-known/local-model-gateway.json'
  );
}

export function discoveryManifest(
  config: GatewayConfig,
  activeSettings: ActiveRuntimeSettings,
  registry: ModelRegistry,
  upstreamPool: OpenAiUpstreamPool,
  gpuCoordinator: GpuCoordinator,
): DiscoveryManifest {
  const urls = gatewayUrls(config);
  const loraModels = registry.listModels(true).map((model) => ({
    id: model.alias,
    kind: 'lora' as const,
    supports_streaming: true,
    supports_reasoning: false,
    context_window: config.ctxSize,
    recommended_prompt_budget: Math.max(1024, Math.floor(config.ctxSize * 0.75)),
    timeout_ms: config.timeoutMs,
  }));
  const runtimeModels = gpuCoordinator.listRuntimeModels().map((runtime) => ({
    id: runtime.alias,
    kind: 'managed_runtime' as const,
    runtime_alias: runtime.runtimeAlias,
    state: runtime.state,
    upstream_model: runtime.upstreamModel,
    health_url: runtime.healthUrl,
    max_concurrency: runtime.maxConcurrency,
    context_window: runtime.contextWindow,
    context_notes: runtime.contextNotes,
    recommended_prompt_budget: runtime.recommendedPromptBudget,
    supports_audio: runtime.supportsAudio,
    supports_streaming: runtime.supportsStreaming,
    supports_reasoning: runtime.supportsReasoning,
  }));
  const externalModels = upstreamPool.listModels().map((id) => ({
    id,
    kind: 'external_upstream' as const,
    supports_streaming: true,
    supports_reasoning: null,
    context_window: null,
    recommended_prompt_budget: null,
    timeout_ms: config.timeoutMs,
  }));

  return redactForStatus({
    name: 'local-model-gateway',
    version: GATEWAY_VERSION,
    openai_base_url: urls.openai,
    mcp_url: urls.mcp,
    status_url: urls.status,
    dashboard_url: urls.dashboard,
    documentation_url: urls.documentation,
    default_model: activeSettings.defaultModel,
    auth_required: Boolean(config.authToken),
    ...(isLoopbackHost(config.host) && config.managedRuntimes.some((runtime) => runtime.ollamaCreateModels?.length)
      ? { setup_endpoints: { ollama_create: '/admin/runtimes/{owner}/ollama/create' } } : {}),
    models: [...loraModels, ...runtimeModels, ...externalModels,
      ...gpuCoordinator.listEmbeddingModels().map((model) => ({
        id: model.alias, kind: 'managed_embedding' as const, runtime_alias: model.runtimeAlias,
        upstream_model: model.upstreamModel, state: model.state, supports_embeddings: true,
        supports_streaming: false, supports_reasoning: false,
      })),
    ].sort((a, b) => a.id.localeCompare(b.id)),
  });
}

export function openAiModelAliases(
  registry: ModelRegistry,
  upstreamPool: OpenAiUpstreamPool,
  gpuCoordinator: GpuCoordinator,
): string[] {
  const enabled = registry.listModels(true).map((model) => model.alias);
  const remote = upstreamPool.listModels();
  const managed = gpuCoordinator.listModels();
  const embeddings = gpuCoordinator.listEmbeddingModels().map((model) => model.alias);
  return Array.from(new Set([...enabled, ...managed, ...remote, ...embeddings])).sort();
}

export async function startGateway(): Promise<void> {
  const envConfig = resolveGatewayConfig();
  await ensureDir(envConfig.dataDir);
  await ensureDir(path.dirname(envConfig.dbPath));
  await ensureDir(envConfig.modelsDir);

  const store = new GatewayStore(envConfig.dbPath);
  store.initSchema();
  store.seedConfig(initialConfigEntries(envConfig));

  const runtimeSettings = store.getRuntimeSettings();
  const config = applyRuntimeSettings(envConfig, runtimeSettings);
  const activeSettings: ActiveRuntimeSettings = {
    backendTimeoutMs: config.timeoutMs,
    defaultModel: config.defaultModel,
    historyTtlDays: config.historyTtlDays,
    maxQueue: config.maxQueue,
    maxQueueWaitMs: config.maxQueueWaitMs,
    modelSourceDir: config.modelSourceDir,
  };

  const registry = new ModelRegistry(store, config);
  const syncResult = await registry.syncStartup();
  if (syncResult.missingSources.length > 0) {
    console.warn(
      '[local-model-gateway] Missing startup model sources:',
      syncResult.missingSources.join(', '),
    );
  }

  const recoveredGpu = store.recoverInterruptedGpuWork();
  if (recoveredGpu.workItemsFailed > 0 || recoveredGpu.jobsFailed > 0) {
    console.warn(
      `[local-model-gateway] Recovered ${recoveredGpu.workItemsFailed} GPU work items and ${recoveredGpu.jobsFailed} jobs after restart.`,
    );
  }
  const recovered = store.failRunningJobsOnStartup();
  if (recovered > 0) {
    console.warn(
      `[local-model-gateway] Recovered ${recovered} running jobs as failed after restart.`,
    );
  }

  const backend = new LlamaCliBackend(config);
  const gpuCoordinator = new GpuCoordinator(config.managedRuntimes, store);
  const upstreamPool = new OpenAiUpstreamPool(config.openAiUpstreams);
  const scheduler = new Scheduler(
    store,
    registry,
    backend,
    activeSettings,
    config.schedulerPollMs,
    config.waitPollMs,
    gpuCoordinator,
  );
  scheduler.start();

  const server = new FastMCP({
    health: {
      enabled: true,
      message: 'ok',
      path: '/health',
      status: 200,
    },
    instructions:
      'Local Model Gateway MCP server with shared local GPU runtime scheduling and OpenAI-compatible endpoints. ' +
      `Read ${CLIENT_GUIDE_RESOURCE_URI} or ${gatewayUrls(config).documentation} before connecting a client.`,
    name: 'local-model-gateway',
    version: GATEWAY_VERSION,
  });

  registerTools(server, scheduler, store, registry, config, gpuCoordinator);

  const currentManifest = () => (
    discoveryManifest(config, activeSettings, registry, upstreamPool, gpuCoordinator)
  );
  const currentClientGuide = () => clientGuide(currentManifest(), activeSettings.maxQueueWaitMs);

  server.addResource({
    uri: CLIENT_GUIDE_RESOURCE_URI,
    name: 'Local Model Gateway client guide',
    mimeType: 'text/markdown',
    load: async () => ({ text: currentClientGuide() }),
  });

  const app = server.getApp();
  app.use('*', async (c, next) => {
    if (publicGatewayPath(c.req.path)) {
      await next();
      return;
    }
    if (!authorized(c.req.raw, config.authToken)) {
      return c.json(
        { error: { message: 'Missing or invalid bearer token', type: 'authentication_error' } },
        401,
      );
    }
    await next();
  });

  registerFastMcpResponseHandling(app);

  registerDashboardRoute(app, Boolean(config.authToken));
  if (isLoopbackHost(config.host)) registerAdminRoutes(app, gpuCoordinator);

  registerOpenAiRoutes(
    app,
    scheduler,
    activeSettings,
    () => openAiModelAliases(registry, upstreamPool, gpuCoordinator),
    upstreamPool,
    gpuCoordinator,
  );

  app.get('/.well-known/local-model-gateway.json', async (c) => c.json(currentManifest()));

  app.get(CLIENT_GUIDE_PATH, (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Type', 'text/markdown; charset=utf-8');
    return c.body(currentClientGuide());
  });

  app.get('/status', async (c) => {
    await gpuCoordinator.refreshRuntimeHealth();
    const recentLimit = cappedInteger(c.req.query('recent_limit'), 20, 200);
    const timelineLimit = cappedInteger(c.req.query('timeline_limit'), 100, 500);
    c.header('Cache-Control', 'no-store');
    return c.json(redactForStatus({
      config: {
        [CONFIG_KEYS.DEFAULT_MODEL]: activeSettings.defaultModel,
        [CONFIG_KEYS.HISTORY_TTL_DAYS]: activeSettings.historyTtlDays,
        [CONFIG_KEYS.MAX_QUEUE]: activeSettings.maxQueue,
        [CONFIG_KEYS.MAX_QUEUE_WAIT_MS]: activeSettings.maxQueueWaitMs,
      },
      queue: scheduler.queueStatus(),
      service: 'local-model-gateway',
      ...gpuCoordinator.status({ recentLimit, timelineLimit }),
      upstreams: upstreamPool.describe(),
      uptime_seconds: Math.floor(process.uptime()),
    }));
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.error(`[local-model-gateway] ${signal}: shutting down`);
    try {
      await scheduler.stop();
      await server.stop();
      store.close();
    } catch (error) {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      console.error('[local-model-gateway] shutdown error:', message);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  process.on('uncaughtException', (error) => {
    console.error('[local-model-gateway] uncaught exception:', error);
  });
  process.on('unhandledRejection', (error) => {
    console.error('[local-model-gateway] unhandled rejection:', error);
  });

  await server.start({
    httpStream: {
      endpoint: '/mcp',
      host: config.host,
      port: config.port,
    },
    transportType: 'httpStream',
  });

  console.error(
    `[local-model-gateway] listening on http://${config.host}:${config.port} (MCP /mcp, OpenAI /v1/*)`,
  );
}
