import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { proxyOpenAiJson, type ProxyCompletionOutcome } from '@local-model-gateway/core';
import { registerFastMcpResponseHandling } from '../src/fastmcp-response.js';

describe('FastMCP OpenAI error delivery', () => {
  it('forwards an upstream 404 body and completes the proxy lease', { timeout: 5000 }, async () => {
    const body = JSON.stringify({ error: { message: 'model weights are not installed' } });
    const upstream = http.createServer((_request, response) => {
      response.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      response.end(body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    const app = new Hono();
    registerFastMcpResponseHandling(app);
    let completed: { errorText?: string; outcome?: ProxyCompletionOutcome } | undefined;
    app.post('/v1/chat/completions', async () => proxyOpenAiJson([{
      apiKey: '', apiKeyEnv: '', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      models: ['missing-model'], name: 'test-runtime', timeoutMs: 2000, upstreamModel: 'missing-model',
    }], '/chat/completions', { stream: false }, 'missing-model', undefined, (errorText, outcome) => {
      completed = { errorText, outcome };
    }));
    try {
      const response = await app.request('/v1/chat/completions', { method: 'POST' });
      assert.equal(response.status, 502); // FastMCP will forward this; it discards status 404.
      assert.equal(response.headers.get('x-gateway-original-status'), '404');
      assert.equal(await response.text(), body);
      assert.deepEqual(completed, { errorText: 'Upstream test-runtime returned HTTP 404', outcome: 'failed' });
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('preserves successful SSE, other failures, and unknown route status', async () => {
    const app = new Hono();
    registerFastMcpResponseHandling(app);
    app.post('/v1/chat/completions', () => new Response('data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
    app.post('/v1/responses', () => Response.json({ error: 'invalid input' }, { status: 400 }));
    const stream = await app.request('/v1/chat/completions', { method: 'POST' });
    assert.equal(stream.status, 200);
    assert.equal(await stream.text(), 'data: [DONE]\n\n');
    const badInput = await app.request('/v1/responses', { method: 'POST' });
    assert.equal(badInput.status, 400);
    assert.deepEqual(await badInput.json(), { error: 'invalid input' });
    assert.equal((await app.request('/v1/unknown', { method: 'POST' })).status, 404);
  });
});
