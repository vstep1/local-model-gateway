import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  GatewayStore,
  GpuCoordinator,
  ModelRegistry,
  OpenAiUpstreamPool,
  type ActiveRuntimeSettings,
  type GatewayConfig,
} from '@local-model-gateway/core';
import { clientGuide } from '../src/client-guide.js';
import { cappedInteger, discoveryManifest, publicGatewayPath } from '../src/server.js';
import { openAiModelAliases } from '../src/server.js';

function config(): GatewayConfig {
  return {
    allowUnmanagedLocalUpstreams: false,
    authToken: '',
    baseModelPath: '/tmp/base.gguf',
    configPath: null,
    ctxSize: 4096,
    dataDir: '/tmp/local-model-gateway',
    dbPath: ':memory:',
    defaultModel: 'ep2',
    gpuLayers: 'all',
    historyTtlDays: 7,
    host: '127.0.0.1',
    llamaCliPath: 'llama-cli',
    managedRuntimes: [
      {
        alias: 'qwen3-32b',
        baseUrl: 'http://127.0.0.1:18001/v1',
        contextNotes: 'test runtime',
        contextWindow: 131072,
        enabled: true,
        healthUrl: 'http://127.0.0.1:18001/v1/models',
        idleTtlMs: 600000,
        loadProgressPath: null,
        loadTimeoutMs: 900000,
        maxConcurrency: 1,
        recommendedPromptBudget: 98304,
        serviceScript: '/tmp/qwen.sh',
        startArgs: ['start'],
        stopArgs: ['stop'],
        stopSequences: [],
        stopTimeoutMs: 60000,
        supportsAudio: true,
        supportsReasoning: false,
        supportsStreaming: true,
        upstreamModel: 'qwen3-32b',
      },
    ],
    maxQueue: 100,
    maxQueueWaitMs: 300000,
    maxTokens: 128,
    modelSourceDir: '/tmp/source',
    modelsDir: '/tmp/models',
    openAiUpstreams: [],
    port: 8787,
    repeatPenalty: 1,
    schedulerPollMs: 5,
    startupModels: {},
    temperature: 0.8,
    timeoutMs: 10000,
    topP: 0.95,
    waitPollMs: 5,
  };
}

describe('discovery manifest', () => {
  it('exposes chat aliases with their owner and inherited client metadata', () => {
    const cfg = config();
    cfg.managedRuntimes[0].chatModels = { alternate: 'installed-variant' };
    cfg.managedRuntimes[0].supportsAudio = false;
    const store = new GatewayStore(':memory:');
    store.initSchema();
    try {
      const coordinator = new GpuCoordinator(cfg.managedRuntimes, store);
      const registry = new ModelRegistry(store, cfg);
      const upstreams = new OpenAiUpstreamPool([]);
      const manifest = discoveryManifest(cfg, store.getRuntimeSettings(), registry, upstreams, coordinator);
      const alias = manifest.models.find((model) => model.id === 'alternate');
      assert.equal(alias?.runtime_alias, 'qwen3-32b');
      assert.equal(alias?.upstream_model, 'installed-variant');
      assert.equal(alias?.context_window, 131072);
      assert.equal(alias?.supports_audio, false);
      assert.deepEqual(openAiModelAliases(registry, upstreams, coordinator), ['alternate', 'qwen3-32b']);
    } finally {
      store.close();
    }
  });

  it('returns protocol endpoints and runtime metadata', () => {
    const cfg = config();
    const store = new GatewayStore(':memory:');
    store.initSchema();
    const registry = new ModelRegistry(store, cfg);
    const coordinator = new GpuCoordinator(cfg.managedRuntimes, store);
    const manifest = discoveryManifest(
      cfg,
      {
        backendTimeoutMs: cfg.timeoutMs,
        defaultModel: cfg.defaultModel,
        historyTtlDays: cfg.historyTtlDays,
        maxQueue: cfg.maxQueue,
        maxQueueWaitMs: cfg.maxQueueWaitMs,
        modelSourceDir: cfg.modelSourceDir,
      } satisfies ActiveRuntimeSettings,
      registry,
      new OpenAiUpstreamPool([]),
      coordinator,
    );

    assert.equal(manifest.openai_base_url, 'http://127.0.0.1:8787/v1');
    assert.equal(manifest.mcp_url, 'http://127.0.0.1:8787/mcp');
    assert.equal(manifest.dashboard_url, 'http://127.0.0.1:8787/dashboard');
    assert.equal(manifest.documentation_url, 'http://127.0.0.1:8787/docs');
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    assert.equal(manifest.version, packageJson.version);
    const models = manifest.models;
    assert.equal(models.some((model) => model.id === 'qwen3-32b'), true);
    assert.equal(models.find((model) => model.id === 'qwen3-32b')?.recommended_prompt_budget, 98304);
    assert.equal(models.find((model) => model.id === 'qwen3-32b')?.supports_audio, true);
  });
});

describe('client guide', () => {
  function guideFor(cfg: GatewayConfig): string {
    const store = new GatewayStore(':memory:');
    store.initSchema();
    try {
      const manifest = discoveryManifest(
        cfg,
        { ...store.getRuntimeSettings(), defaultModel: cfg.defaultModel },
        new ModelRegistry(store, cfg),
        new OpenAiUpstreamPool([]),
        new GpuCoordinator(cfg.managedRuntimes, store),
      );
      return clientGuide(manifest, cfg.maxQueueWaitMs);
    } finally {
      store.close();
    }
  }

  it('lists live addresses, model limits and a runnable chat example', () => {
    const cfg = { ...config(), defaultModel: 'qwen3-32b', port: 18787 };
    cfg.managedRuntimes[0].embeddingModels = { 'embedding-alias': 'embedding-upstream' };
    const guide = guideFor(cfg);

    assert.match(guide, /http:\/\/127\.0\.0\.1:18787\/v1/);
    assert.match(guide, /http:\/\/host\.docker\.internal:18787\/v1/);
    assert.match(guide, /\| `qwen3-32b` \| chat, audio \| 131072 \| 98304 \| 1 \| yes \| no \|/);
    assert.match(guide, /\| `embedding-alias` \| embeddings \|/);
    assert.match(guide, /- `qwen3-32b`: test runtime/);
    assert.match(guide, /"model":"qwen3-32b"/);
    assert.match(guide, /Default `300000`/);
    assert.doesNotMatch(guide, /Authorization/);
  });

  it('explains authentication without including the configured token', () => {
    const guide = guideFor({ ...config(), authToken: 'sk-demo' });

    assert.match(guide, /Authorization: Bearer <token>/);
    assert.doesNotMatch(guide, /sk-demo/);
  });

  it('is readable without a token while protected routes are not', () => {
    assert.equal(publicGatewayPath('/docs'), true);
    assert.equal(publicGatewayPath('/v1/models'), false);
  });
});

describe('status query limits', () => {
  it('uses fallbacks and clamps positive integers', () => {
    assert.equal(cappedInteger(undefined, 20, 200), 20);
    assert.equal(cappedInteger('invalid', 20, 200), 20);
    assert.equal(cappedInteger('-1', 20, 200), 20);
    assert.equal(cappedInteger('4.9', 20, 200), 4);
    assert.equal(cappedInteger('999', 20, 200), 200);
  });
});

describe('OpenAI model aliases', () => {
  it('does not advertise the default model when no route can serve it', () => {
    const cfg = {
      ...config(),
      managedRuntimes: [],
      openAiUpstreams: [],
    };
    const store = new GatewayStore(':memory:');
    store.initSchema();
    const aliases = openAiModelAliases(
      new ModelRegistry(store, cfg),
      new OpenAiUpstreamPool([]),
      new GpuCoordinator([], store),
    );

    assert.deepEqual(aliases, []);
  });

  it('advertises only configured LoRA, managed runtime, and upstream models', () => {
    const cfg = config();
    const store = new GatewayStore(':memory:');
    store.initSchema();
    store.upsertModel({
      adapterPath: '/tmp/ep2.gguf',
      alias: 'ep2',
      checksumSha256: 'test',
      enabled: true,
      managedPath: '/tmp/ep2.gguf',
      sourcePath: '/tmp/ep2.gguf',
    });

    const aliases = openAiModelAliases(
      new ModelRegistry(store, cfg),
      new OpenAiUpstreamPool([
        {
          apiKey: '',
          apiKeyEnv: '',
          baseUrl: 'https://example.com/v1',
          models: ['remote-model'],
          name: 'remote',
          timeoutMs: 1000,
          upstreamModel: 'remote-model',
        },
      ]),
      new GpuCoordinator(cfg.managedRuntimes, store),
    );

    assert.deepEqual(aliases, ['ep2', 'qwen3-32b', 'remote-model']);
  });
});
