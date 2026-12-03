import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveGatewayConfig } from '../src/config.js';

const ENV_KEYS = [
  'LOCAL_MODEL_GATEWAY_CONFIG',
  'LOCAL_MODEL_GATEWAY_HOST',
  'LOCAL_MODEL_GATEWAY_PORT',
  'LOCAL_MODEL_GATEWAY_OPENAI_UPSTREAMS',
  'LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES',
  'LOCAL_MODEL_GATEWAY_ALLOW_UNMANAGED_LOCAL_UPSTREAMS',
  'LOCAL_MODEL_GATEWAY_AUTH_TOKEN',
];

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function runtimeConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    base_url: 'http://127.0.0.1:18001/v1',
    health_url: 'http://127.0.0.1:18001/v1/models',
    service_script: './runtime/qwen.sh',
    upstream_model: 'qwen3-32b',
    ...extra,
  };
}

describe('gateway config', () => {
  it('loads YAML config and lets env override server values', async () => {
    await withEnv({ LOCAL_MODEL_GATEWAY_PORT: '9999' }, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-model-gateway-config-'));
      await fs.writeFile(
        path.join(root, 'local-model-gateway.config.yaml'),
        [
          'server:',
          '  host: 127.0.0.1',
          '  port: 8787',
          'paths:',
          '  data_dir: ./state',
          'startup_models:',
          '  ep2: ./models/ep2.gguf',
          'runtimes:',
          '  qwen3-32b:',
          '    base_url: http://127.0.0.1:18001/v1',
          '    health_url: http://127.0.0.1:18001/v1/models',
          '    service_script: ./runtime/qwen.sh',
          '    load_progress_path: ./runtime/qwen-progress.json',
          '    context_window: 131072',
          '    supports_audio: true',
        ].join('\n'),
        'utf8',
      );

      const config = resolveGatewayConfig({ rootDir: root });
      assert.equal(config.port, 9999);
      assert.equal(config.dataDir, path.join(root, 'state'));
      assert.deepEqual(config.startupModels, { ep2: path.join(root, 'models/ep2.gguf') });
      assert.equal(config.managedRuntimes[0].serviceScript, path.join(root, 'runtime/qwen.sh'));
      assert.equal(config.managedRuntimes[0].loadProgressPath, path.join(root, 'runtime/qwen-progress.json'));
      assert.equal(config.managedRuntimes[0].contextWindow, 131072);
      assert.equal(config.managedRuntimes[0].supportsAudio, true);
    });
  });

  it('lets managed aliases win over unmanaged upstream aliases', async () => {
    await withEnv(
      {
        LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({
          'qwen3-32b': runtimeConfig(),
        }),
        LOCAL_MODEL_GATEWAY_OPENAI_UPSTREAMS: JSON.stringify([
          {
            baseUrl: 'https://api.example.com/v1',
            models: ['qwen3-32b'],
            name: 'remote',
          },
        ]),
      },
      () => {
        const config = resolveGatewayConfig({ rootDir: process.cwd() });

        assert.equal(config.openAiUpstreams.length, 0);
        assert.deepEqual(config.managedRuntimes.map((runtime) => runtime.alias), ['qwen3-32b']);
      },
    );
  });

  it('loads managed runtime JSON overrides', async () => {
    await withEnv(
      {
        LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({
          'qwen3-32b': runtimeConfig({ idle_ttl_ms: 1234 }),
          'minimax-m2.7': runtimeConfig({ enabled: false }),
        }),
      },
      () => {
        const config = resolveGatewayConfig();

        assert.deepEqual(
          config.managedRuntimes.map((runtime) => runtime.alias),
          ['qwen3-32b'],
        );
        assert.equal(config.managedRuntimes[0].idleTtlMs, 1234);
        assert.equal(config.managedRuntimes[0].maxConcurrency, 1);
      },
    );
  });

  it('rejects unmanaged loopback upstreams by default', async () => {
    await withEnv(
      {
        LOCAL_MODEL_GATEWAY_OPENAI_UPSTREAMS: JSON.stringify([
          {
            baseUrl: 'http://127.0.0.1:9999/v1',
            models: ['local-unmanaged'],
            name: 'local',
          },
        ]),
      },
      () => {
        const config = resolveGatewayConfig();
        assert.equal(config.openAiUpstreams.length, 0);
      },
    );
  });

  it('keeps external unmanaged upstreams as passive proxies', async () => {
    await withEnv(
      {
        LOCAL_MODEL_GATEWAY_OPENAI_UPSTREAMS: JSON.stringify([
          {
            baseUrl: 'https://api.example.com/v1',
            models: ['remote-model'],
            name: 'remote',
          },
        ]),
      },
      () => {
        const config = resolveGatewayConfig();
        assert.equal(config.openAiUpstreams.length, 1);
        assert.equal(config.openAiUpstreams[0].name, 'remote');
      },
    );
  });

  it('keeps scalar embeddings and validates grouped loopback endpoints', async () => {
    await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({
      owner: runtimeConfig({ health_urls: ['http://[::1]:18002/health'], embedding_models: {
        baseline: 'old-encoder', native: { model: 'bf16-encoder', base_url: 'http://127.0.0.1:18002/v1' },
      } }),
    }) }, () => {
      const owner = resolveGatewayConfig().managedRuntimes[0];
      assert.deepEqual(owner.healthUrls, ['http://[::1]:18002/health']);
      assert.deepEqual(owner.embeddingModels, { baseline: 'old-encoder', native: {
        model: 'bf16-encoder', baseUrl: 'http://127.0.0.1:18002/v1',
      } });
    });
  });

  it('rejects invalid or remote embedding and grouped-health endpoints at config load', async () => {
    for (const url of ['https://example.com/v1', 'file:///tmp/model', 'http://user:secret@localhost/v1',
      'not a URL', 'http://localhost/v1#fragment']) {
      for (const extra of [
        { embedding_models: { encoder: { model: 'encoder', base_url: url } } },
        { health_urls: [url] },
      ]) {
        await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig(extra) }) },
          () => assert.throws(() => resolveGatewayConfig(), /loopback HTTP/));
      }
    }
    for (const extra of [{ health_urls: 'http://localhost/health' },
      { embedding_models: { encoder: { base_url: 'http://localhost/v1' } } }]) {
      await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig(extra) }) },
        () => assert.throws(() => resolveGatewayConfig(), /Invalid/));
    }
  });

  it('parses chat aliases and prevents unmanaged routing from bypassing their owner', async () => {
    await withEnv({
      LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig({
        chat_models: { alternate: 'installed-model:variant' },
      }), pending: runtimeConfig({ enabled: false, chat_models: { unfinished: 'missing-model' } }) }),
      LOCAL_MODEL_GATEWAY_OPENAI_UPSTREAMS: JSON.stringify([
        { base_url: 'https://example.org/v1', models: ['alternate'] },
      ]),
    }, () => {
      const config = resolveGatewayConfig();
      assert.deepEqual(config.managedRuntimes[0].chatModels, { alternate: 'installed-model:variant' });
      assert.equal(config.managedRuntimes.length, 1);
      assert.equal(config.openAiUpstreams.length, 0);
    });
  });

  it('rejects invalid and ambiguous chat aliases before services are started', async () => {
    for (const chat_models of [{ alternate: '' }, { ' ': 'model' }, { alternate: { model: 'model' } }]) {
      await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig({ chat_models }) }) },
        () => assert.throws(() => resolveGatewayConfig(), /Invalid chat model mapping/));
    }
    for (const runtimes of [
      { owner: runtimeConfig({ chat_models: { OWNER: 'model' } }) },
      { owner: runtimeConfig({ chat_models: { encoder: 'model' }, embedding_models: { encoder: 'encoder' } }) },
      { owner: runtimeConfig({ chat_models: { alternate: 'model' } }), other: runtimeConfig({ chatModels: { ALTERNATE: 'model2' } }) },
    ]) {
      await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify(runtimes) },
        () => assert.throws(() => resolveGatewayConfig(), /Chat model alias is already configured/));
    }
  });

  it('validates can_stay_loaded_with against configured runtime aliases', async () => {
    await withEnv({
      LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({
        primary: runtimeConfig({ can_stay_loaded_with: ['secondary', 'pending'] }),
        secondary: runtimeConfig(),
        pending: runtimeConfig({ enabled: false }),
      }),
    }, () => {
      const config = resolveGatewayConfig();
      assert.deepEqual(config.managedRuntimes.find((item) => item.alias === 'primary')?.canStayLoadedWith,
        ['secondary', 'pending']);
    });
    for (const can_stay_loaded_with of [['missing'], ['primary']]) {
      await withEnv({
        LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ primary: runtimeConfig({ can_stay_loaded_with }) }),
      }, () => assert.throws(() => resolveGatewayConfig(), /Invalid can_stay_loaded_with entry for runtime primary/));
    }
  });

  it('allows only explicit serialized loopback Ollama import owners', async () => {
    await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig({
      ollama_create_models: ['pending-model:variant'], max_concurrency: 1,
    }) }) }, () => {
      const config = resolveGatewayConfig();
      assert.deepEqual(config.managedRuntimes[0].ollamaCreateModels, ['pending-model:variant']);
    });
    for (const extra of [
      { ollama_create_models: 'pending-model' }, { ollama_create_models: ['invalid model'] },
      { ollama_create_models: ['pending-model'], max_concurrency: 2 },
      { ollama_create_models: ['pending-model'], base_url: 'https://example.org/v1' },
    ]) {
      await withEnv({ LOCAL_MODEL_GATEWAY_MANAGED_RUNTIMES: JSON.stringify({ owner: runtimeConfig(extra) }) },
        () => assert.throws(() => resolveGatewayConfig(), /Invalid|loopback|serialized|max_concurrency/));
    }
  });

  it('refuses non-loopback binds without auth', async () => {
    await withEnv({ LOCAL_MODEL_GATEWAY_HOST: '0.0.0.0' }, () => {
      assert.throws(
        () => resolveGatewayConfig(),
        /Refusing to bind 0\.0\.0\.0:8787 without auth/,
      );
    });
  });
});
