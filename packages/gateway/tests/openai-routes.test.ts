import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { initialConfigEntries } from '@local-model-gateway/core';
import { GatewayStore } from '@local-model-gateway/core';
import { GpuCoordinator } from '@local-model-gateway/core';
import { ModelRegistry } from '@local-model-gateway/core';
import { OpenAiUpstreamPool } from '@local-model-gateway/core';
import { registerOpenAiRoutes } from '../src/openai-routes.js';
import { Scheduler } from '@local-model-gateway/core';
import { ensureDir, fileSha256 } from '@local-model-gateway/core';
import {
  ActiveRuntimeSettings,
  GatewayConfig,
  GenerationBackend,
  GenerationRequest,
  ManagedRuntimeConfig,
} from '@local-model-gateway/core';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  check: () => boolean,
  timeoutMs = 2000,
  pollMs = 10,
  message = 'condition not met',
): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(message);
    }
    await sleep(pollMs);
  }
}

class TestBackend implements GenerationBackend {
  private activePrompt: string | null = null;
  private resolver: (() => void) | null = null;

  block(prompt: string): () => void {
    this.activePrompt = prompt;
    return () => {
      if (this.resolver) {
        this.resolver();
      }
      this.activePrompt = null;
      this.resolver = null;
    };
  }

  async generate(request: GenerationRequest) {
    if (this.activePrompt === request.prompt) {
      await new Promise<void>((resolve) => {
        this.resolver = resolve;
      });
    }
    await sleep(5);
    return {
      durationMs: 5,
      outputText: `assistant:${request.prompt}`,
      rawTail: '',
    };
  }
}

function runtime(alias: string, baseUrl: string): ManagedRuntimeConfig {
  return {
    alias,
    baseUrl,
    contextNotes: null,
    contextWindow: 4096,
    enabled: true,
    healthUrl: `${baseUrl}/models`,
    idleTtlMs: 60_000,
    loadProgressPath: null,
    loadTimeoutMs: 10_000,
    maxConcurrency: 1,
    recommendedPromptBudget: 3072,
    serviceScript: '/usr/bin/env',
    startArgs: ['true'],
    stopArgs: ['true'],
    stopSequences: [],
    stopTimeoutMs: 10_000,
    supportsAudio: alias.includes('music'),
    supportsReasoning: false,
    supportsStreaming: true,
    upstreamModel: alias,
  };
}

async function createOpenAiApp(): Promise<{
  app: Hono;
  cleanup: () => Promise<void>;
  scheduler: Scheduler;
  backend: TestBackend;
  store: GatewayStore;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-model-gateway-openai-'));
  const dataDir = path.join(root, 'data');
  const modelsDir = path.join(root, 'models');
  const sourceDir = path.join(root, 'source');
  const adapterPath = path.join(sourceDir, 'ep2.gguf');

  await ensureDir(dataDir);
  await ensureDir(modelsDir);
  await ensureDir(sourceDir);
  await fs.writeFile(adapterPath, 'ep2-adapter', 'utf8');

  const config: GatewayConfig = {
    authToken: '',
    baseModelPath: '/tmp/base.gguf',
    configPath: null,
    ctxSize: 4096,
    dataDir,
    dbPath: path.join(dataDir, 'gateway.sqlite'),
    defaultModel: 'ep2',
    gpuLayers: 'all',
    historyTtlDays: 7,
    host: '127.0.0.1',
    llamaCliPath: '/usr/bin/env',
    allowUnmanagedLocalUpstreams: false,
    maxQueue: 100,
    maxQueueWaitMs: 300,
    maxTokens: 128,
    modelSourceDir: sourceDir,
    modelsDir,
    port: 8787,
    repeatPenalty: 1.0,
    schedulerPollMs: 5,
    startupModels: {},
    temperature: 0.8,
    timeoutMs: 10_000,
    topP: 0.95,
    waitPollMs: 5,
    openAiUpstreams: [],
    managedRuntimes: [],
  };

  const store = new GatewayStore(config.dbPath);
  store.initSchema();
  store.seedConfig(initialConfigEntries(config));

  const checksum = await fileSha256(adapterPath);
  store.upsertModel({
    adapterPath,
    alias: 'ep2',
    checksumSha256: checksum,
    enabled: true,
    managedPath: adapterPath,
    sourcePath: adapterPath,
  });

  const settings: ActiveRuntimeSettings = store.getRuntimeSettings();
  const registry = new ModelRegistry(store, config);
  const backend = new TestBackend();
  const scheduler = new Scheduler(
    store,
    registry,
    backend,
    settings,
    config.schedulerPollMs,
    config.waitPollMs,
  );
  scheduler.start();

  const app = new Hono();
  registerOpenAiRoutes(app, scheduler, settings, () => ['ep2']);

  const cleanup = async () => {
    await scheduler.stop();
    store.close();
    await fs.rm(root, { force: true, recursive: true });
  };

  return { app, cleanup, scheduler, backend, store };
}

describe('openai-compatible routes', () => {
  it('returns model list', async () => {
    const harness = await createOpenAiApp();
    try {
      const res = await harness.app.request('/v1/models');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.object, 'list');
      assert.equal(Array.isArray(body.data), true);
      assert.equal(body.data[0].id, 'ep2');
    } finally {
      await harness.cleanup();
    }
  });

  it('refuses unknown text models without queueing a job', async () => {
    const harness = await createOpenAiApp();
    const post = (url: string, body: unknown) => harness.app.request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      for (const stream of [false, true]) {
        for (const response of [
          await post('/v1/chat/completions', {
            messages: [{ role: 'user', content: 'hello' }], model: 'missing-model', stream,
          }),
          await post('/v1/responses', { input: 'hello', model: 'missing-model', stream }),
        ]) {
          assert.equal(response.status, 400);
          const { error } = await response.json();
          assert.equal(error.code, 'model_not_found');
          assert.match(error.message, /missing-model/);
        }
      }
      assert.deepEqual(harness.scheduler.listJobs(10), []);
    } finally {
      await harness.cleanup();
    }
  });

  it('handles chat completions non-stream response', async () => {
    const harness = await createOpenAiApp();
    try {
      const res = await harness.app.request('/v1/chat/completions', {
        body: JSON.stringify({
          messages: [{ content: 'Write one line.', role: 'user' }],
          model: 'ep2',
          stream: false,
        }),
        headers: {
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.object, 'chat.completion');
      assert.equal(body.choices[0].message.role, 'assistant');
      assert.equal(typeof body.choices[0].message.content, 'string');
    } finally {
      await harness.cleanup();
    }
  });

  it('handles Responses API non-stream and stream responses', async () => {
    const harness = await createOpenAiApp();
    try {
      const nonStream = await harness.app.request('/v1/responses', {
        body: JSON.stringify({
          input: 'Write one sentence.',
          instructions: 'Be concise.',
          model: 'ep2',
          stream: false,
        }),
        headers: {
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      assert.equal(nonStream.status, 200);
      const nonStreamBody = await nonStream.json();
      assert.equal(nonStreamBody.object, 'response');
      assert.equal(nonStreamBody.output[0].role, 'assistant');
      assert.match(nonStreamBody.output[0].content[0].text, /SYSTEM:\nBe concise/);

      const stream = await harness.app.request('/v1/responses', {
        body: JSON.stringify({
          input: [{ role: 'user', content: 'Stream a sentence.' }],
          model: 'ep2',
          stream: true,
        }),
        headers: {
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      assert.equal(stream.status, 200);
      assert.equal(stream.headers.get('content-type'), 'text/event-stream');
      const text = await stream.text();
      assert.match(text, /response\.output_text\.delta/);
      assert.match(text, /response\.completed/);
      assert.match(text, /\[DONE\]/);
    } finally {
      await harness.cleanup();
    }
  });

  it('returns OpenAI-style validation errors for invalid request bodies', async () => {
    const harness = await createOpenAiApp();
    try {
      const chat = await harness.app.request('/v1/chat/completions', {
        body: JSON.stringify({ messages: [] }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      assert.equal(chat.status, 400);
      assert.equal((await chat.json()).error.type, 'invalid_request_error');

      const responses = await harness.app.request('/v1/responses', {
        body: '{not-json',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      assert.equal(responses.status, 400);
      assert.equal((await responses.json()).error.type, 'invalid_request_error');
    } finally {
      await harness.cleanup();
    }
  });

  it('times out queued jobs for chat completions and returns OpenAI-style error', async () => {
    const harness = await createOpenAiApp();
    try {
      const release = harness.backend.block('USER:\nhold the worker');

      const running = harness.scheduler.submitJob({
        prompt: 'USER:\nhold the worker',
        requestedPriority: 1,
        source: 'mcp',
      });
      await waitFor(
        () => harness.scheduler.getJob(running.id)?.state === 'running',
        2000,
        5,
        'running blocker did not start',
      );

      const timeoutRes = await harness.app.request('/v1/chat/completions', {
        body: JSON.stringify({
          max_queue_wait_ms: 30,
          messages: [{ content: 'This should queue timeout.', role: 'user' }],
          stream: false,
        }),
        headers: {
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      assert.equal(timeoutRes.status, 504);
      const body = await timeoutRes.json();
      assert.equal(body.error.type, 'rate_limit_error');
      assert.match(body.error.message, /Queue wait timeout/i);

      release();
      await harness.scheduler.waitForJob(running.id, 2000);
    } finally {
      await harness.cleanup();
    }
  });

  it('proxies configured MiniMax aliases through upstreams round-robin', async () => {
    const calls: Array<{ name: string; model: string }> = [];
    const servers: http.Server[] = [];

    async function startUpstream(name: string): Promise<string> {
      const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }

        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          const body = JSON.parse(raw) as { model?: string };
          calls.push({ model: body.model ?? '', name });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  index: 0,
                  message: { content: name, role: 'assistant' },
                },
              ],
              created: 0,
              id: `chatcmpl-${name}`,
              model: body.model,
              object: 'chat.completion',
            }),
          );
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      return `http://127.0.0.1:${address.port}/v1`;
    }

    const harness = await createOpenAiApp();
    try {
      const first = await startUpstream('first');
      const second = await startUpstream('second');
      const upstreamPool = new OpenAiUpstreamPool([
        {
          apiKey: '',
          apiKeyEnv: '',
          baseUrl: first,
          models: ['minimax-m2.7', 'MiniMaxAI/MiniMax-M2.7'],
          name: 'first',
          timeoutMs: 1000,
          upstreamModel: 'MiniMaxAI/MiniMax-M2.7',
        },
        {
          apiKey: '',
          apiKeyEnv: '',
          baseUrl: second,
          models: ['minimax-m2.7', 'MiniMaxAI/MiniMax-M2.7'],
          name: 'second',
          timeoutMs: 1000,
          upstreamModel: 'MiniMaxAI/MiniMax-M2.7',
        },
      ]);
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', ...upstreamPool.listModels()],
        upstreamPool,
      );

      const modelsRes = await app.request('/v1/models');
      const modelsBody = await modelsRes.json();
      assert.deepEqual(
        modelsBody.data.map((item: { id: string }) => item.id),
        ['ep2', 'MiniMaxAI/MiniMax-M2.7', 'minimax-m2.7'],
      );

      for (let i = 0; i < 2; i += 1) {
        const res = await app.request('/v1/chat/completions', {
          body: JSON.stringify({
            messages: [{ content: 'ping', role: 'user' }],
            model: 'minimax-m2.7',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        });
        assert.equal(res.status, 200);
      }

      assert.deepEqual(calls, [
        { model: 'MiniMaxAI/MiniMax-M2.7', name: 'first' },
        { model: 'MiniMaxAI/MiniMax-M2.7', name: 'second' },
      ]);
    } finally {
      await harness.cleanup();
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
    }
  });

  it('preserves tool-call history and reasoning through managed streaming chat', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const toolCall = {
      id: 'call_library_1',
      type: 'function',
      function: { name: 'search_library', arguments: '{"query":"water storage"}' },
    };
    const toolChunk = {
      id: 'chatcmpl-tool-call',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: 'tool_calls' }],
    };
    const streamedResponse = `data: ${JSON.stringify(toolChunk)}\n\ndata: [DONE]\n\n`;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        receivedBodies.push(body);
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(streamedResponse);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Use the source.' } }] }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const harness = await createOpenAiApp();
    try {
      const coordinator = new GpuCoordinator(
        [runtime('tool-runtime', `http://127.0.0.1:${address.port}/v1`)],
        harness.store,
        { isHealthy: async () => true, runServiceCommand: async () => undefined },
      );
      const app = new Hono();
      registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(),
        () => ['tool-runtime'], undefined, coordinator);
      const tools = [{ type: 'function', function: {
        name: 'search_library', parameters: { type: 'object', properties: { query: { type: 'string' } } },
      } }];
      const initialMessages = [{ role: 'user', content: 'Find a source about water storage.', name: 'reader' }];
      const first = await app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'tool-runtime', messages: initialMessages, tools, stream: true }),
      });
      assert.equal(first.status, 200);
      assert.equal(await first.text(), streamedResponse);
      const messages = [
        ...initialMessages,
        { role: 'assistant', content: null, tool_calls: [toolCall], reasoning_content: 'Search the local library.' },
        { role: 'tool', content: 'Retrieved passage.', tool_call_id: toolCall.id, name: 'search_library' },
      ];
      const second = await app.request('/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'tool-runtime', messages, tools, stream: false }),
      });
      assert.equal(second.status, 200);
      assert.equal((await second.json()).choices[0].message.content, 'Use the source.');
      assert.deepEqual(receivedBodies[0]?.messages, initialMessages);
      assert.deepEqual(receivedBodies[1]?.messages, messages);
      assert.deepEqual(receivedBodies[1]?.tools, tools);
      assert.equal(coordinator.status().active_work.length, 0);
    } finally {
      await harness.cleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('passes through streaming chat completion chunks from upstreams without buffering', async () => {
    let receivedBody: { model?: string; stream?: boolean } | null = null;
    let resolveSecondChunk!: () => void;
    const sendSecondChunk = new Promise<void>((resolve) => {
      resolveSecondChunk = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }

      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        receivedBody = JSON.parse(raw) as { model?: string; stream?: boolean };
        res.writeHead(200, {
          'cache-control': 'no-cache',
          'content-type': 'text/event-stream',
        });
        res.write('data: {"choices":[{"delta":{"content":"first"},"index":0}]}\n\n');
        void sendSecondChunk.then(() => {
          res.write('data: {"choices":[{"delta":{"content":"second"},"index":0}]}\n\n');
          res.end('data: [DONE]\n\n');
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const harness = await createOpenAiApp();
    try {
      const upstreamPool = new OpenAiUpstreamPool([
        {
          apiKey: '',
          apiKeyEnv: '',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          models: ['minimax-m2.7'],
          name: 'streaming-upstream',
          timeoutMs: 10_000,
          upstreamModel: 'MiniMaxAI/MiniMax-M2.7',
        },
      ]);
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', ...upstreamPool.listModels()],
        upstreamPool,
      );

      const res = await app.request('/v1/chat/completions', {
        body: JSON.stringify({
          messages: [{ content: 'stream please', role: 'user' }],
          model: 'minimax-m2.7',
          stream: true,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      assert.deepEqual(receivedBody, {
        messages: [{ content: 'stream please', role: 'user' }],
        model: 'MiniMaxAI/MiniMax-M2.7',
        stream: true,
      });

      const reader = res.body?.getReader();
      assert.ok(reader, 'streaming response body missing');
      const decoder = new TextDecoder();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.match(decoder.decode(first.value), /first/);

      const secondRead = reader.read();
      const early = await Promise.race([
        secondRead.then(() => 'chunk' as const),
        sleep(30).then(() => 'waiting' as const),
      ]);
      assert.equal(early, 'waiting');

      resolveSecondChunk();
      let streamed = decoder.decode((await secondRead).value ?? new Uint8Array());
      while (!streamed.includes('[DONE]')) {
        const next = await reader.read();
        if (next.done) break;
        streamed += decoder.decode(next.value);
      }
      assert.match(streamed, /second/);
      assert.match(streamed, /\[DONE\]/);
    } finally {
      await harness.cleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts proxied MiniMax requests when the client disconnects', async () => {
    let resolveReceived: () => void = () => {};
    let resolveClosed: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }

      req.resume();
      req.on('end', () => {
        resolveReceived();
      });
      res.on('close', () => {
        resolveClosed();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const harness = await createOpenAiApp();
    try {
      const upstreamPool = new OpenAiUpstreamPool([
        {
          apiKey: '',
          apiKeyEnv: '',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          models: ['minimax-m2.7'],
          name: 'held-open-upstream',
          timeoutMs: 10_000,
          upstreamModel: 'MiniMaxAI/MiniMax-M2.7',
        },
      ]);
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', ...upstreamPool.listModels()],
        upstreamPool,
      );

      const abortController = new AbortController();
      const request = Promise.resolve(
        app.request('/v1/chat/completions', {
          body: JSON.stringify({
            messages: [{ content: 'hold open', role: 'user' }],
            model: 'minimax-m2.7',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
          signal: abortController.signal,
        }),
      ).catch((error: unknown) => error);

      await Promise.race([
        received,
        sleep(1000).then(() => {
          throw new Error('upstream did not receive request');
        }),
      ]);
      abortController.abort(new Error('test client disconnect'));

      await Promise.race([
        closed,
        sleep(1000).then(() => {
          throw new Error('upstream request was not aborted');
        }),
      ]);

      const result = await request;
      if (result instanceof Response) {
        assert.equal(result.status, 499);
      } else {
        assert.ok(result instanceof Error);
      }
    } finally {
      await harness.cleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('proxies audio speech through managed runtime admission', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const wav = Buffer.from('RIFF-test-wave');
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/audio/speech') {
        res.writeHead(404).end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        receivedBodies.push(JSON.parse(raw) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(wav);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const harness = await createOpenAiApp();
    try {
      const coordinator = new GpuCoordinator(
        [runtime('minimax-music3', `http://127.0.0.1:${address.port}/v1`)],
        harness.store,
        {
          isHealthy: async () => true,
          runServiceCommand: async () => undefined,
        },
      );
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', 'minimax-music3'],
        undefined,
        coordinator,
      );

      const res = await app.request('/v1/audio/speech', {
        body: JSON.stringify({
          input: '[Verse]\nA small test song',
          instructions: 'Warm acoustic pop.',
          model: ' minimax-music3 ',
          response_format: 'wav',
          seed: 7,
          stream: false,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'audio/wav');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), wav);
      assert.equal(receivedBodies[0]?.model, 'minimax-music3');
      assert.equal(receivedBodies[0]?.seed, 7);
      assert.equal(coordinator.status().recent_work[0]?.state, 'succeeded');
    } finally {
      await harness.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects audio speech for runtimes without audio capability', async () => {
    const harness = await createOpenAiApp();
    try {
      const coordinator = new GpuCoordinator(
        [runtime('text-only', 'http://127.0.0.1:18999/v1')],
        harness.store,
      );
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['text-only'],
        undefined,
        coordinator,
      );

      const res = await app.request('/v1/audio/speech', {
        body: JSON.stringify({
          input: '[Verse]\nA test',
          instructions: 'Acoustic pop.',
          model: 'text-only',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      assert.equal(res.status, 404);
      assert.match(await res.text(), /No managed audio runtime configured/);
    } finally {
      await harness.cleanup();
    }
  });

  it('rejects whitespace-only audio fields before GPU admission', async () => {
    const harness = await createOpenAiApp();
    try {
      const coordinator = new GpuCoordinator(
        [{ ...runtime('minimax-music3', 'http://127.0.0.1:18999/v1'), supportsAudio: true }],
        harness.store,
        {
          isHealthy: async () => true,
          runServiceCommand: async () => undefined,
        },
      );
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', 'minimax-music3'],
        undefined,
        coordinator,
      );

      for (const field of ['input', 'instructions'] as const) {
        const body = {
          input: 'A test lyric',
          instructions: 'Acoustic pop.',
          model: 'minimax-music3',
          [field]: '   ',
        };
        const res = await app.request('/v1/audio/speech', {
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        });

        assert.equal(res.status, 400);
      }
      assert.equal(coordinator.status().active_work.length, 0);
      assert.equal(coordinator.status().recent_work.length, 0);
    } finally {
      await harness.cleanup();
    }
  });

  it('cancels active managed runtime work when a stop command arrives', async () => {
    let resolveReceived: () => void = () => {};
    let resolveClosed: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }

      req.resume();
      req.on('end', () => {
        resolveReceived();
      });
      res.on('close', () => {
        resolveClosed();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const harness = await createOpenAiApp();
    try {
      const coordinator = new GpuCoordinator(
        [runtime('qwen3-32b', `http://127.0.0.1:${address.port}/v1`)],
        harness.store,
        {
          isHealthy: async () => true,
          runServiceCommand: async () => undefined,
        },
      );
      const app = new Hono();
      registerOpenAiRoutes(
        app,
        harness.scheduler,
        harness.store.getRuntimeSettings(),
        () => ['ep2', 'qwen3-32b'],
        undefined,
        coordinator,
      );

      const running = Promise.resolve(
        app.request('/v1/chat/completions', {
          body: JSON.stringify({
            messages: [{ content: 'hold this open', role: 'user' }],
            model: 'qwen3-32b',
            stream: true,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
      ).catch((error: unknown) => error);

      await Promise.race([
        received,
        sleep(1000).then(() => {
          throw new Error('managed upstream did not receive request');
        }),
      ]);
      assert.equal(coordinator.status().active_work.length, 1);

      const stop = await app.request('/v1/chat/completions', {
        body: JSON.stringify({
          messages: [{ content: 'stop', role: 'user' }],
          model: 'qwen3-32b',
          stream: false,
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      assert.equal(stop.status, 200);
      const stopBody = await stop.json();
      assert.equal(stopBody.local_model_gateway.stop_command, true);
      assert.equal(stopBody.local_model_gateway.cancelled_work_item_ids.length, 1);
      assert.match(stopBody.choices[0].message.content, /Cancelled 1 in-flight local request/);

      await Promise.race([
        closed,
        sleep(1000).then(() => {
          throw new Error('managed upstream request was not aborted');
        }),
      ]);

      const result = await running;
      if (result instanceof Response) {
        assert.equal(result.status, 499);
      } else {
        assert.ok(result instanceof Error);
      }
      await waitFor(() => coordinator.status().active_work.length === 0);
    } finally {
      await harness.cleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('managed embeddings', () => {
  it('lets an interactive request pass queued background batches without interrupting active work', async () => {
    const harness = await createOpenAiApp();
    const received: Array<{ input: string; release: () => void }> = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      received.push({ input: body.input, release: () => {
        if (res.writableEnded) return;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ index: 0, embedding: [1, 0] }] }));
      } });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    let starts = 0;
    const coordinator = new GpuCoordinator([{ ...runtime('chat-owner', `http://127.0.0.1:${address.port}/v1`),
      embeddingModels: { 'embeddinggemma-2': 'embeddinggemma-2:270m-bf16-text' } }], harness.store, {
      isHealthy: async () => starts > 0,
      runServiceCommand: async () => { starts++; },
    });
    const app = new Hono();
    registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(), () => [], undefined, coordinator);
    const post = async (input: string, priority?: number) => app.request('/v1/embeddings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'embeddinggemma-2', input, priority, max_queue_wait_ms: 5000 }),
    });
    const pending: Array<Promise<unknown>> = [];
    try {
      const active = post('active batch', 0).then((response) => response.json());
      pending.push(active);
      await waitFor(() => received.length === 1);
      const background = post('next background batch', 0).then((response) => response.json());
      pending.push(background);
      await waitFor(() => harness.store.listQueuedGpuWorkItems().length === 1);
      const interactive = post('interactive search').then((response) => response.json());
      pending.push(interactive);
      await waitFor(() => harness.store.listQueuedGpuWorkItems().length === 2);
      assert.deepEqual(harness.store.listQueuedGpuWorkItems().map((item) => item.priority), [2, 0]);
      assert.equal(received.length, 1);
      assert.equal(coordinator.status().active_work[0].model, 'embeddinggemma-2');
      assert.equal(coordinator.status().active_work[0].runtimeAlias, 'chat-owner');
      assert.equal(coordinator.status().active_work[0].priority, 0);
      received[0].release();
      await active;
      await waitFor(() => received.length === 2);
      assert.equal(received[1].input, 'interactive search');
      received[1].release();
      await interactive;
      await waitFor(() => received.length === 3);
      assert.equal(received[2].input, 'next background batch');
      received[2].release();
      await background;
      assert.equal(starts, 1);
      assert.equal(coordinator.status().active_work.length, 0);
    } finally {
      for (const request of received) request.release();
      server.closeAllConnections();
      await Promise.allSettled(pending);
      await harness.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('lists shared chat aliases and routes JSON, SSE and Responses without restarting their engine', async () => {
    const harness = await createOpenAiApp();
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    const commands: string[] = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      received.push({ path: req.url!, body });
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'streamed alias' } }] })}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'alias response' } }] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const coordinator = new GpuCoordinator([{ ...runtime('owner', `http://127.0.0.1:${address.port}/v1`),
      chatModels: { alternate: 'installed-variant' },
    }], harness.store, {
      isHealthy: async () => commands.length > 0,
      runServiceCommand: async (_runtime, args) => { commands.push(args[0]); },
    });
    const app = new Hono();
    registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(), () => coordinator.listModels(), undefined, coordinator);
    const post = (url: string, body: unknown) => app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      assert.deepEqual((await (await app.request('/v1/models')).json()).data.map((model: { id: string }) => model.id), ['alternate', 'owner']);
      for (const stream of [false, true]) {
        const response = await post('/v1/chat/completions', { model: 'alternate',
          messages: [{ role: 'user', content: 'hello' }], stream });
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.match(text, /installed-variant/);
        if (stream) assert.match(text, /data: \[DONE\]/);
      }
      const response = await post('/v1/responses', { model: 'alternate', input: 'hello', stream: false });
      assert.equal(response.status, 200);
      await response.text();
      assert.deepEqual(received.map((request) => request.path), ['/v1/chat/completions', '/v1/chat/completions', '/v1/responses']);
      assert.ok(received.every((request) => request.body.model === 'installed-variant'));
      assert.deepEqual(commands, ['true']);
      assert.ok(coordinator.status().recent_work.every((work) => work.model === 'alternate' && work.runtimeAlias === 'owner'));
    } finally {
      server.closeAllConnections();
      await harness.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('routes embeddings and chat through one resident service with distinct model names', async () => {
    const harness = await createOpenAiApp();
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    let starts = 0;
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      received.push({ path: req.url!, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/v1/embeddings'
        ? { object: 'list', data: [{ index: 0, embedding: [0.2, 0.8] }], model: body.model }
        : { choices: [{ message: { content: 'ok' } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const coordinator = new GpuCoordinator([{ ...runtime('chat-owner', `http://127.0.0.1:${address.port}/v1`),
      embeddingModels: { 'embeddinggemma-2': 'embeddinggemma-2:270m-bf16-text' } }], harness.store, {
      isHealthy: async () => starts > 0,
      runServiceCommand: async () => { starts++; },
    });
    const app = new Hono();
    registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(), () => [], undefined, coordinator);
    const post = (url: string, body: unknown) => app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      assert.equal((await post('/v1/embeddings', { model: 'unknown', input: 'water' })).status, 404);
      const embeddingChat = await post('/v1/chat/completions', { model: 'embeddinggemma-2', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(embeddingChat.status, 400);
      assert.equal((await embeddingChat.json()).error.code, 'model_not_found');
      assert.equal((await post('/v1/embeddings', { model: 'embeddinggemma-2', input: [] })).status, 400);
      assert.equal(received.length, 0);
      const result = await post('/v1/embeddings', { model: 'embeddinggemma-2', input: ['water', 'shelter'], dimensions: 2, priority: 0, max_queue_wait_ms: 1000, avoid_runtime_switch: true });
      assert.equal(result.status, 200);
      assert.deepEqual((await result.json()).data[0].embedding, [0.2, 0.8]);
      const work = coordinator.status().recent_work.find((item) => item.model === 'embeddinggemma-2');
      assert.ok(work);
      assert.equal(work.runtimeAlias, 'chat-owner');
      assert.equal(work.priority, 0);
      const storedWork = harness.store.getGpuWorkItemById(work.id)!;
      assert.equal(storedWork.model, 'chat-owner');
      assert.equal(JSON.parse(storedWork.metadataJson).avoidRuntimeSwitch, true);
      assert.equal('avoid_runtime_switch' in received[0].body, false);
      assert.equal('priority' in received[0].body, false);
      assert.equal('max_queue_wait_ms' in received[0].body, false);
      const chat = await post('/v1/chat/completions', { model: 'chat-owner', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(chat.status, 200);
      await chat.text();
      assert.equal(starts, 1);
      assert.equal(received[0].body.model, 'embeddinggemma-2:270m-bf16-text');
      assert.deepEqual(received[0].body.input, ['water', 'shelter']);
      assert.equal(received[1].body.model, 'chat-owner');
      assert.equal(coordinator.status().active_work.length, 0);
      assert.equal(coordinator.listEmbeddingModels()[0].runtimeAlias, 'chat-owner');
    } finally {
      await harness.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('managed background chat admission', () => {
  it('honors background residency guards for chat and Responses while preserving foreground defaults', async () => {
    for (const endpoint of ['/v1/chat/completions', '/v1/responses']) {
      const harness = await createOpenAiApp();
      const received: Array<Record<string, unknown>> = [];
      const commands: string[] = [];
      const healthy = new Set(['foreign']);
      const server = http.createServer(async (request, response) => {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        received.push(JSON.parse(raw));
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address() as { port: number };
      const base = `http://127.0.0.1:${address.port}/v1`;
      const coordinator = new GpuCoordinator(['owner', 'foreign'].map((alias) => ({
        ...runtime(alias, base), startArgs: ['start'], stopArgs: ['stop'],
      })), harness.store, {
        isHealthy: async (config) => healthy.has(config.alias),
        runServiceCommand: async (config, args) => {
          commands.push(`${config.alias}:${args[0]}`);
          if (args[0] === 'start') healthy.add(config.alias); else healthy.delete(config.alias);
        },
      });
      const app = new Hono();
      registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(), () => [], undefined, coordinator);
      const input = endpoint.endsWith('/responses') ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] };
      const post = (extra: Record<string, unknown>) => app.request(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'owner', ...input, ...extra }),
      });
      try {
        assert.equal((await post({ avoid_runtime_switch: 'true' })).status, 400);
        assert.equal((await post({ priority: '0' })).status, 400);
        const deferred = await post({ priority: 0, avoid_runtime_switch: true, max_queue_wait_ms: 1000 });
        assert.equal(deferred.status, 409);
        assert.match(await deferred.text(), /resident/);
        assert.deepEqual(commands, []);
        assert.equal(received.length, 0);
        assert.equal(coordinator.status().recent_work[0].priority, 0);
        const foreground = await post({});
        assert.equal(foreground.status, 200);
        await foreground.text();
        assert.deepEqual(commands, ['foreign:stop', 'owner:start']);
        const foregroundWork = coordinator.status().recent_work.find((work) => work.state === 'succeeded')!;
        assert.equal(foregroundWork.priority, 2);
        assert.equal(JSON.parse(harness.store.getGpuWorkItemById(foregroundWork.id)!.metadataJson).avoidRuntimeSwitch, false);
        const resident = await post({ priority: 0, avoid_runtime_switch: true, max_queue_wait_ms: 1000 });
        assert.equal(resident.status, 200);
        await resident.text();
        assert.equal(received.length, 2);
        assert.ok(received.every((body) => !('priority' in body) && !('avoid_runtime_switch' in body) && !('max_queue_wait_ms' in body)));
        assert.deepEqual(commands, ['foreign:stop', 'owner:start']);
      } finally {
        server.closeAllConnections();
        await harness.cleanup();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('rechecks the guard when foreground work changes residency ahead of a queued setup alias', async () => {
    const harness = await createOpenAiApp();
    const received: Array<{ model: string; release: () => void }> = [];
    const healthy = new Set<string>();
    const commands: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const server = http.createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      received.push({ model: body.model, release: () => {
        if (response.writableEnded) return;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: 'done' } }] }));
      } });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}/v1`;
    const coordinator = new GpuCoordinator([
      { ...runtime('owner', base), startArgs: ['start'], stopArgs: ['stop'], chatModels: { 'setup-alias': 'variant' } },
      { ...runtime('foreign', base), startArgs: ['start'], stopArgs: ['stop'] },
    ], harness.store, {
      isHealthy: async (config) => healthy.has(config.alias),
      runServiceCommand: async (config, args) => {
        commands.push(`${config.alias}:${args[0]}`);
        if (args[0] === 'start') healthy.add(config.alias); else healthy.delete(config.alias);
      },
    });
    const app = new Hono();
    registerOpenAiRoutes(app, harness.scheduler, harness.store.getRuntimeSettings(), () => [], undefined, coordinator);
    const post = async (model: string, extra: Record<string, unknown> = {}) => app.request('/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'check' }], max_queue_wait_ms: 5000, ...extra }),
    });
    try {
      const active = post('owner').then((response) => response.text());
      pending.push(active);
      await waitFor(() => received.length === 1);
      const background = post('setup-alias', { priority: 0, avoid_runtime_switch: true });
      pending.push(background);
      await waitFor(() => harness.store.listQueuedGpuWorkItems().length === 1);
      const foreground = post('foreign').then((response) => response.text());
      pending.push(foreground);
      await waitFor(() => harness.store.listQueuedGpuWorkItems().length === 2);
      assert.deepEqual(harness.store.listQueuedGpuWorkItems().map((work) => work.priority), [2, 0]);
      received[0].release();
      await active;
      await waitFor(() => received.length === 2);
      assert.equal(received[1].model, 'foreign');
      received[1].release();
      await foreground;
      const deferred = await background;
      assert.equal(deferred.status, 409);
      assert.match(await deferred.text(), /foreign.*resident/);
      assert.deepEqual(received.map((request) => request.model), ['owner', 'foreign']);
      assert.deepEqual(commands, ['owner:start', 'owner:stop', 'foreign:start']);
      const work = coordinator.status().recent_work.find((item) => item.model === 'setup-alias')!;
      assert.equal(work.runtimeAlias, 'owner');
      assert.equal(work.priority, 0);
      assert.equal(work.state, 'failed');
    } finally {
      received.forEach((request) => request.release());
      server.closeAllConnections();
      await Promise.allSettled(pending);
      await harness.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
