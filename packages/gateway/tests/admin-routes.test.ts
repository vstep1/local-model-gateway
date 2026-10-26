import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { GatewayStore, GpuCoordinator, type ManagedRuntimeConfig } from '@local-model-gateway/core';
import { registerAdminRoutes } from '../src/admin-routes.js';

const body = { model: 'pending-model:variant', files: { 'config.json': `sha256:${'a'.repeat(64)}` },
  parameters: { num_ctx: 32768 } };

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for mock gateway work');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function runtime(alias: string, baseUrl: string): ManagedRuntimeConfig {
  return { alias, baseUrl, healthUrl: `${baseUrl}/models`, enabled: true,
    contextNotes: null, contextWindow: 32768, recommendedPromptBudget: 24576,
    idleTtlMs: 60000, loadTimeoutMs: 5000, stopTimeoutMs: 1000, maxConcurrency: 1,
    loadProgressPath: null, serviceScript: '/mock-service', startArgs: ['start'], stopArgs: ['stop'],
    stopSequences: [], supportsReasoning: true, supportsStreaming: true, upstreamModel: 'baseline',
    ollamaCreateModels: [body.model], embeddingModels: { encoder: 'encoder-upstream' } };
}

async function harness(foreignResident = false) {
  const received: Array<{ path: string; body: Record<string, unknown> }> = [];
  const commands: string[] = [];
  let importResponse: http.ServerResponse | undefined;
  let importClosed = false;
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    received.push({ path: request.url!, body: JSON.parse(raw) });
    if (request.url === '/api/create') {
      importResponse = response;
      response.on('close', () => { importClosed = true; });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write('{"status":"writing manifest"}\n');
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ index: 0, embedding: [0.2, 0.8] }] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const store = new GatewayStore(':memory:');
  store.initSchema();
  const owner = runtime('owner', `http://127.0.0.1:${address.port}/v1`);
  const coordinator = new GpuCoordinator([owner,
    { ...runtime('foreign', 'http://127.0.0.1:1/v1'), ollamaCreateModels: [], embeddingModels: {} }], store, {
    isHealthy: async (config) => config.alias === 'owner' || foreignResident,
    runServiceCommand: async (config, args) => { commands.push(`${config.alias}:${args[0]}`); },
  });
  const app = new Hono();
  registerAdminRoutes(app, coordinator);
  return { received, commands, store, coordinator, app,
    post: (value: unknown = body, signal?: AbortSignal) => app.request('/admin/runtimes/owner/ollama/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal }),
    finish: (line = '{"status":"success"}\n') => importResponse!.end(line),
    disconnect: () => importResponse!.destroy(),
    closed: () => importClosed,
    cleanup: async () => {
      importResponse?.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  while (!(await reader.read()).done) { /* Consume the real proxied body to completion. */ }
}

describe('setup-only managed Ollama import', () => {
  it('reports import preflight without a lease, engine start or upstream request', async () => {
    const h = await harness();
    try {
      const response = await h.app.request('/admin/runtimes/owner/ollama/create');
      assert.equal(response.status, 200);
      const value = await response.json();
      assert.deepEqual(value, { enabled: true, runtime_alias: 'owner', allowed_models: [body.model],
        max_concurrency: 1, context_window: 32768, max_queue_wait_ms: 45000, timeout_ms: 5000,
        blob_base_url: value.blob_base_url, create_path: '/admin/runtimes/owner/ollama/create' });
      assert.match(value.blob_base_url, /^http:\/\/127\.0\.0\.1:\d+\/api\/blobs$/);
      const disabled = await (await h.app.request('/admin/runtimes/foreign/ollama/create')).json();
      assert.equal(disabled.enabled, false);
      assert.deepEqual(disabled.allowed_models, []);
      assert.equal(disabled.blob_base_url, null);
      assert.equal((await h.app.request('/admin/runtimes/missing/ollama/create')).status, 404);
      assert.deepEqual(h.received, []);
      assert.deepEqual(h.commands, []);
      assert.equal(h.coordinator.status().recent_work.length, 0);
    } finally { await h.cleanup(); }
  });

  it('holds one owner lease for the entire stream and queues inference behind it', async () => {
    const h = await harness();
    try {
      const response = await h.post();
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /writing manifest/);
      const active = h.coordinator.status().active_work[0];
      assert.equal(active.runtimeAlias, 'owner');
      assert.equal(active.model, body.model);
      assert.equal(active.priority, 0);
      assert.equal(JSON.parse(h.store.getGpuWorkItemById(active.id)!.metadataJson).avoidRuntimeSwitch, true);
      const embedding = h.coordinator.proxyEmbeddings({ model: 'encoder', input: ['water'] }, 'encoder', 'openai', 2, 5000)
        .then((result) => result.text());
      await waitFor(() => h.store.listQueuedGpuWorkItems().length === 1);
      assert.deepEqual(h.received.map((request) => request.path), ['/api/create']);
      assert.deepEqual(h.received[0].body, { ...body, stream: true });
      assert.equal(h.coordinator.listModels().includes(body.model), false);
      h.finish();
      await drain(reader);
      await embedding;
      await waitFor(() => h.coordinator.status().active_work.length === 0);
      assert.deepEqual(h.received.map((request) => request.path), ['/api/create', '/v1/embeddings']);
      assert.equal(h.coordinator.status().recent_work.find((work) => work.model === body.model)?.state, 'succeeded');
      assert.deepEqual(h.commands, []);
    } finally { await h.cleanup(); }
  });

  it('forwards NDJSON errors and records a failed import despite HTTP 200', async () => {
    const h = await harness();
    try {
      const response = await h.post();
      h.finish('{"error":"unsupported source tensor","status":400}\n');
      assert.match(await response.text(), /unsupported source tensor/);
      await waitFor(() => h.coordinator.status().active_work.length === 0);
      const work = h.coordinator.status().recent_work[0];
      assert.equal(work.state, 'failed');
      assert.match(work.errorText!, /unsupported source tensor/);
    } finally { await h.cleanup(); }
  });

  it('fails interrupted or incomplete streams and releases admission', async () => {
    for (const disconnect of [false, true]) {
      const h = await harness();
      try {
        const response = await h.post();
        const reader = response.body!.getReader();
        await reader.read();
        if (disconnect) h.disconnect(); else h.finish('');
        await assert.rejects(drain(reader));
        await waitFor(() => h.coordinator.status().active_work.length === 0);
        assert.equal(h.coordinator.status().recent_work[0].state, 'failed');
      } finally { await h.cleanup(); }
    }
  });

  it('cancels imports and releases admission when the client disconnects or cancels the response body', async () => {
    for (const cancelBody of [false, true]) {
      const h = await harness();
      try {
        const controller = new AbortController();
        const response = await h.post(body, controller.signal);
        if (cancelBody) await response.body!.cancel('client stopped setup');
        else controller.abort(new Error('client disconnected'));
        await waitFor(() => h.coordinator.status().active_work.length === 0 && h.closed());
        assert.equal(h.coordinator.status().recent_work[0].state, 'cancelled');
      } finally { await h.cleanup(); }
    }
  });

  it('defers imports while a foreign runtime is resident without stopping or starting engines', async () => {
    const h = await harness(true);
    try {
      const response = await h.post();
      assert.equal(response.status, 409);
      assert.match(await response.text(), /resident/);
      assert.deepEqual(h.commands, []);
      assert.deepEqual(h.received, []);
    } finally { await h.cleanup(); }
  });

  it('rejects malformed requests and non-allowlisted models before admission', async () => {
    const h = await harness();
    try {
      for (const invalid of [
        { ...body, base_url: 'http://example.org' }, { ...body, stream: false },
        { ...body, files: {} }, { ...body, files: { '/tmp/model': `sha256:${'a'.repeat(64)}` } },
        { ...body, files: { '../model': `sha256:${'a'.repeat(64)}` } },
        { ...body, files: { 'config.json': 'not-a-digest' } },
        { ...body, parameters: { num_gpu: 0 } }, { ...body, parameters: { num_ctx: 65536 } },
      ]) assert.equal((await h.post(invalid)).status, 400);
      assert.equal((await h.post({ ...body, model: 'unlisted' })).status, 404);
      assert.deepEqual(h.received, []);
      assert.deepEqual(h.commands, []);
      assert.equal(h.coordinator.status().recent_work.length, 0);
    } finally { await h.cleanup(); }
  });
});
