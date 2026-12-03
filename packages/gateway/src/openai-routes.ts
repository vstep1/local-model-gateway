import { Hono } from 'hono';
import { z } from 'zod';
import { Scheduler } from '@local-model-gateway/core';
import type { ActiveRuntimeSettings, ChatMessage, JobRecord } from '@local-model-gateway/core';
import { compilePromptFromMessages, parseResponsesInputToMessages } from '@local-model-gateway/core';
import { OpenAiUpstreamPool } from '@local-model-gateway/core';
import { GpuCoordinator } from '@local-model-gateway/core';

const chatSchema = z
  .object({
    avoid_runtime_switch: z.boolean().optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user', 'assistant', 'tool']),
          content: z.unknown(),
        }).passthrough(), // Keep tool-call IDs, assistant calls, names and runtime reasoning metadata.
      )
      .min(1),
    max_queue_wait_ms: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    model: z.string().optional(),
    priority: z.number().int().optional(),
    repeat_penalty: z.number().positive().optional(),
    stream: z.boolean().optional().default(false),
    temperature: z.number().min(0).optional(),
    top_p: z.number().positive().max(1).optional(),
  })
  .passthrough();

const responsesSchema = z
  .object({
    avoid_runtime_switch: z.boolean().optional(),
    input: z.unknown(),
    instructions: z.string().optional(),
    max_queue_wait_ms: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    model: z.string().optional(),
    priority: z.number().int().optional(),
    repeat_penalty: z.number().positive().optional(),
    stream: z.boolean().optional().default(false),
    temperature: z.number().min(0).optional(),
    top_p: z.number().positive().max(1).optional(),
  })
  .passthrough();

const embeddingsSchema = z.object({
  avoid_runtime_switch: z.boolean().optional(),
  model: z.string().trim().min(1),
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(256)]),
  dimensions: z.number().int().positive().optional(),
  encoding_format: z.enum(['float', 'base64']).optional(),
  max_queue_wait_ms: z.number().int().positive().optional(),
  priority: z.number().int().optional(),
});

const audioSpeechSchema = z
  .object({
    input: z.string().refine((value) => value.trim().length > 0, 'input must be non-empty'),
    instructions: z
      .string()
      .refine((value) => value.trim().length > 0, 'instructions must be non-empty'),
    max_queue_wait_ms: z.number().int().positive().optional(),
    model: z
      .string()
      .refine((value) => value.trim().length > 0, 'model must be non-empty')
      .transform((value) => value.trim()),
    response_format: z.literal('wav').optional().default('wav'),
    stream: z.literal(false).optional().default(false),
  })
  .passthrough();

function makeError(
  status: number,
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
): Response {
  return Response.json(
    {
      error: {
        message,
        type,
        param: null,
        code,
      },
    },
    { status },
  );
}

function chunkTextForStream(text: string): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const chunks: string[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > 60 && current) {
      chunks.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function streamHeaders(): Headers {
  return new Headers({
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream',
  });
}

function asPriority(value: number | undefined): 0 | 1 | 2 | undefined {
  if (value === undefined) return undefined;
  if (value <= 0) return 0;
  if (value >= 2) return 2;
  return 1;
}

function generationOverridesFromOpenAi(parsed: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  const maxTokens = parsed.max_tokens ?? parsed.max_completion_tokens ?? parsed.max_output_tokens;
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens)) out.maxTokens = maxTokens;
  if (typeof parsed.temperature === 'number' && Number.isFinite(parsed.temperature)) {
    out.temperature = parsed.temperature;
  }
  if (typeof parsed.top_p === 'number' && Number.isFinite(parsed.top_p)) out.topP = parsed.top_p;
  if (typeof parsed.repeat_penalty === 'number' && Number.isFinite(parsed.repeat_penalty)) {
    out.repeatPenalty = parsed.repeat_penalty;
  }
  return out;
}

const STOP_COMMANDS = new Set([
  'abort',
  'abort current request',
  'cancel',
  'cancel current generation',
  'cancel current request',
  'cancel generation',
  'cancel request',
  'discard output',
  'dont need this anymore',
  'enough',
  'halt',
  'i dont need this anymore',
  'never mind',
  'nevermind',
  'no longer needed',
  'output no longer needed',
  'stop',
  'stop current generation',
  'stop current request',
  'stop generating',
  'thats enough',
]);

function normalizeCommandText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^[\s/]+/, '')
    .replace(/[.,!?;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:ok|okay|please|pls)\s+)+/, '')
    .replace(/\s+(please|pls)$/, '')
    .replace(/'/g, '')
    .trim();
}

function textFromContent(content: unknown): string | null {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        if ((record.type === 'text' || record.type === 'input_text') && typeof record.text === 'string') {
          parts.push(record.text);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }

  if (content && typeof content === 'object') {
    const text = (content as Record<string, unknown>).text;
    if (typeof text === 'string') return text;
  }

  return null;
}

function lastUserText(messages: ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'user') continue;
    return textFromContent(message.content);
  }
  return null;
}

function isStopCommand(text: string | null): boolean {
  return Boolean(text && STOP_COMMANDS.has(normalizeCommandText(text)));
}

function stopCommandText(cancelledCount: number): string {
  if (cancelledCount === 1) return 'Cancelled 1 in-flight local request.';
  if (cancelledCount > 1) return `Cancelled ${cancelledCount} in-flight local requests.`;
  return 'No matching in-flight local request was running or queued.';
}

function streamFromEvents(events: Array<Record<string, unknown> | '[DONE]'>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(
          encoder.encode(event === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(event)}\n\n`),
        );
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: streamHeaders() });
}

function stopCommandChatResponse(model: string, cancelledIds: string[], stream: boolean): Response {
  const content = stopCommandText(cancelledIds.length);
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-stop-${created}`;

  if (stream) {
    const base = { id, object: 'chat.completion.chunk', created, model };
    return streamFromEvents([
      { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      '[DONE]',
    ]);
  }

  return Response.json({
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        finish_reason: 'stop',
        index: 0,
        message: { content, role: 'assistant' },
      },
    ],
    local_model_gateway: {
      cancelled_work_item_ids: cancelledIds,
      stop_command: true,
    },
  });
}

function stopCommandResponsesResponse(model: string, cancelledIds: string[], stream: boolean): Response {
  const content = stopCommandText(cancelledIds.length);
  const created = Math.floor(Date.now() / 1000);
  const id = `resp_stop_${created}`;

  if (stream) {
    return streamFromEvents([
      { type: 'response.output_text.delta', response_id: id, delta: content },
      {
        type: 'response.completed',
        response: {
          id,
          object: 'response',
          model,
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: content }],
            },
          ],
        },
      },
      '[DONE]',
    ]);
  }

  return Response.json({
    id,
    object: 'response',
    created_at: created,
    model,
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: content }],
      },
    ],
    status: 'completed',
    local_model_gateway: {
      cancelled_work_item_ids: cancelledIds,
      stop_command: true,
    },
  });
}

function ensureSuccessOrError(job: JobRecord): Response | null {
  if (job.state === 'succeeded') {
    return null;
  }

  if (job.state === 'timed_out') {
    return makeError(504, 'Queue wait timeout exceeded', 'rate_limit_error');
  }

  const message = job.errorText || `Job failed with state ${job.state}`;
  return makeError(500, message, 'api_error');
}

async function waitForStartedThenTerminal(
  scheduler: Scheduler,
  jobId: string,
  maxQueueWaitMs: number,
): Promise<JobRecord> {
  const started = await scheduler.waitForOpenAiJobStart(jobId, maxQueueWaitMs);
  if (started.timedOut) {
    return started.job;
  }

  if (
    started.job.state === 'succeeded' ||
    started.job.state === 'failed' ||
    started.job.state === 'cancelled' ||
    started.job.state === 'timed_out'
  ) {
    return started.job;
  }

  const terminal = await scheduler.waitForJob(jobId);
  return terminal.job;
}

export function registerOpenAiRoutes(
  app: Hono,
  scheduler: Scheduler,
  settings: ActiveRuntimeSettings,
  getModelAliases: () => string[],
  upstreamPool?: OpenAiUpstreamPool,
  gpuCoordinator?: GpuCoordinator,
): void {
  const unavailableTextModelError = (model: string): Response | null => (
    getModelAliases().includes(model) && !gpuCoordinator?.hasEmbeddingModel(model)
      ? null
      : makeError(
        400,
        `No text model configured: ${model}. GET /v1/models lists the available models.`,
        'invalid_request_error',
        'model_not_found',
      )
  );

  app.get('/v1/models', async () => {
    const aliases = getModelAliases();
    const data = aliases.map((alias) => ({
      id: alias,
      object: 'model',
      created: 0,
      owned_by: 'local-model-gateway',
    }));

    return Response.json({ object: 'list', data });
  });

  app.post('/v1/embeddings', async (c) => {
    let parsed: z.infer<typeof embeddingsSchema>;
    try {
      parsed = embeddingsSchema.parse(await c.req.json());
    } catch (error) {
      return makeError(400, error instanceof Error ? error.message : 'Invalid embeddings request');
    }
    if (!gpuCoordinator?.hasEmbeddingModel(parsed.model)) {
      return makeError(404, `No managed embeddings model configured: ${parsed.model}`);
    }
    const { priority, max_queue_wait_ms: maxQueueWaitMs, avoid_runtime_switch: avoidRuntimeSwitch, ...body } = parsed;
    return gpuCoordinator.proxyEmbeddings(body, parsed.model, 'openai', asPriority(priority) ?? 2,
      maxQueueWaitMs ?? settings.maxQueueWaitMs, c.req.raw.signal, avoidRuntimeSwitch);
  });

  app.post('/v1/audio/speech', async (c) => {
    let parsed: z.infer<typeof audioSpeechSchema>;
    try {
      const body = await c.req.json();
      parsed = audioSpeechSchema.parse(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid request body';
      return makeError(400, message);
    }

    if (!gpuCoordinator?.hasAudioModel(parsed.model)) {
      return makeError(404, `No managed audio runtime configured for model: ${parsed.model}`);
    }

    return gpuCoordinator.proxyAudioSpeech(
      parsed as Record<string, unknown>,
      parsed.model,
      'openai',
      2,
      parsed.max_queue_wait_ms ?? settings.maxQueueWaitMs,
      c.req.raw.signal,
    );
  });

  app.post('/v1/chat/completions', async (c) => {
    let parsed: z.infer<typeof chatSchema>;
    try {
      const body = await c.req.json();
      parsed = chatSchema.parse(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid request body';
      return makeError(400, message);
    }

    const { priority, max_queue_wait_ms: requestedQueueWait,
      avoid_runtime_switch: avoidRuntimeSwitch, ...upstreamBody } = parsed;
    const maxQueueWaitMs = requestedQueueWait ?? settings.maxQueueWaitMs;
    const requestedModel = parsed.model?.trim() || settings.defaultModel;
    const stopRequested = isStopCommand(lastUserText(parsed.messages as ChatMessage[]));

    if (stopRequested && gpuCoordinator) {
      const cancelled = gpuCoordinator.cancelOpenAiRequests({
        model: requestedModel,
        reason: 'OpenAI chat stop command received',
      });
      return stopCommandChatResponse(requestedModel, cancelled.map((item) => item.id), parsed.stream);
    }

    if (gpuCoordinator?.hasModel(requestedModel)) {
      return gpuCoordinator.proxyChatCompletions(
        upstreamBody as Record<string, unknown>,
        requestedModel,
        'openai',
        asPriority(priority) ?? 2,
        maxQueueWaitMs,
        c.req.raw.signal,
        avoidRuntimeSwitch,
      );
    }

    if (upstreamPool?.hasModel(requestedModel)) {
      return upstreamPool.proxyChatCompletions(
        upstreamBody as Record<string, unknown>,
        requestedModel,
        c.req.raw.signal,
      );
    }

    const modelError = unavailableTextModelError(requestedModel);
    if (modelError) return modelError;

    const prompt = compilePromptFromMessages(parsed.messages as ChatMessage[]);
    const generationOverrides = generationOverridesFromOpenAi(parsed as Record<string, unknown>);

    let job: JobRecord;
    try {
      job = scheduler.submitJob({
        source: 'openai',
        requestedPriority: asPriority(parsed.priority),
        model: requestedModel,
        prompt,
        metadata: {
          endpoint: '/v1/chat/completions',
          generation_overrides: generationOverrides,
          stream: parsed.stream,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Queue submit failed';
      return makeError(429, message, 'rate_limit_error');
    }

    if (!parsed.stream) {
      const terminal = await waitForStartedThenTerminal(scheduler, job.id, maxQueueWaitMs);
      const err = ensureSuccessOrError(terminal);
      if (err) return err;

      const content = terminal.resultText ?? '';
      return Response.json({
        id: `chatcmpl-${terminal.id}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: terminal.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
      });
    }

    const started = await scheduler.waitForOpenAiJobStart(job.id, maxQueueWaitMs);
    if (started.timedOut) {
      return makeError(504, 'Queue wait timeout exceeded', 'rate_limit_error');
    }

    if (
      started.job.state === 'failed' ||
      started.job.state === 'cancelled' ||
      started.job.state === 'timed_out'
    ) {
      return ensureSuccessOrError(started.job) ?? makeError(500, 'Unexpected job state', 'api_error');
    }

    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          const terminal =
            started.job.state === 'succeeded'
              ? started.job
              : (await scheduler.waitForJob(job.id)).job;

          const err = ensureSuccessOrError(terminal);
          if (err) {
            const payload = {
              error: {
                message: terminal.errorText || 'Generation failed',
                type: 'api_error',
              },
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
            return;
          }

          const created = Math.floor(Date.now() / 1000);
          const base = {
            id: `chatcmpl-${terminal.id}`,
            object: 'chat.completion.chunk',
            created,
            model: terminal.model,
          };

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
              })}\n\n`,
            ),
          );

          const chunks = chunkTextForStream(terminal.resultText ?? '');
          for (const chunk of chunks) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  ...base,
                  choices: [{ index: 0, delta: { content: `${chunk} ` }, finish_reason: null }],
                })}\n\n`,
              ),
            );
          }

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              })}\n\n`,
            ),
          );

          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        })().catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ error: { message, type: 'api_error' } })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        });
      },
    });

    return new Response(body, { status: 200, headers: streamHeaders() });
  });

  app.post('/v1/responses', async (c) => {
    let parsed: z.infer<typeof responsesSchema>;
    try {
      const body = await c.req.json();
      parsed = responsesSchema.parse(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid request body';
      return makeError(400, message);
    }

    const { priority, max_queue_wait_ms: requestedQueueWait,
      avoid_runtime_switch: avoidRuntimeSwitch, ...upstreamBody } = parsed;
    const maxQueueWaitMs = requestedQueueWait ?? settings.maxQueueWaitMs;
    const requestedModel = parsed.model?.trim() || settings.defaultModel;
    const messages = parseResponsesInputToMessages(parsed.input);
    if (parsed.instructions) {
      messages.unshift({ role: 'system', content: parsed.instructions });
    }
    const streamRequested = parsed.stream !== false;
    const stopRequested = isStopCommand(lastUserText(messages));

    if (stopRequested && gpuCoordinator) {
      const cancelled = gpuCoordinator.cancelOpenAiRequests({
        model: requestedModel,
        reason: 'OpenAI responses stop command received',
      });
      return stopCommandResponsesResponse(requestedModel, cancelled.map((item) => item.id), streamRequested);
    }

    if (gpuCoordinator?.hasModel(requestedModel)) {
      return gpuCoordinator.proxyResponses(
        upstreamBody as Record<string, unknown>,
        requestedModel,
        'openai',
        asPriority(priority) ?? 2,
        maxQueueWaitMs,
        c.req.raw.signal,
        avoidRuntimeSwitch,
      );
    }

    if (upstreamPool?.hasModel(requestedModel)) {
      return upstreamPool.proxyResponses(
        upstreamBody as Record<string, unknown>,
        requestedModel,
        c.req.raw.signal,
      );
    }

    const modelError = unavailableTextModelError(requestedModel);
    if (modelError) return modelError;

    const prompt = compilePromptFromMessages(messages);
    const generationOverrides = generationOverridesFromOpenAi(parsed as Record<string, unknown>);

    let job: JobRecord;
    try {
      job = scheduler.submitJob({
        source: 'openai',
        requestedPriority: asPriority(parsed.priority),
        model: requestedModel,
        prompt,
        metadata: {
          endpoint: '/v1/responses',
          generation_overrides: generationOverrides,
          stream: parsed.stream,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Queue submit failed';
      return makeError(429, message, 'rate_limit_error');
    }

    if (!streamRequested) {
      const terminal = await waitForStartedThenTerminal(scheduler, job.id, maxQueueWaitMs);
      const err = ensureSuccessOrError(terminal);
      if (err) return err;

      return Response.json({
        id: `resp_${terminal.id}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        model: terminal.model,
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: terminal.resultText ?? '' }],
          },
        ],
        status: 'completed',
      });
    }

    const started = await scheduler.waitForOpenAiJobStart(job.id, maxQueueWaitMs);
    if (started.timedOut) {
      return makeError(504, 'Queue wait timeout exceeded', 'rate_limit_error');
    }

    if (
      started.job.state === 'failed' ||
      started.job.state === 'cancelled' ||
      started.job.state === 'timed_out'
    ) {
      return ensureSuccessOrError(started.job) ?? makeError(500, 'Unexpected job state', 'api_error');
    }

    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          const terminal =
            started.job.state === 'succeeded'
              ? started.job
              : (await scheduler.waitForJob(job.id)).job;

          const err = ensureSuccessOrError(terminal);
          if (err) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'response.failed', error: terminal.errorText || 'Generation failed' })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
            return;
          }

          const chunks = chunkTextForStream(terminal.resultText ?? '');
          const responseId = `resp_${terminal.id}`;

          for (const chunk of chunks) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: 'response.output_text.delta',
                  response_id: responseId,
                  delta: `${chunk} `,
                })}\n\n`,
              ),
            );
          }

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: 'response.completed',
                response: {
                  id: responseId,
                  object: 'response',
                  model: terminal.model,
                  status: 'completed',
                  output: [
                    {
                      type: 'message',
                      role: 'assistant',
                      content: [{ type: 'output_text', text: terminal.resultText ?? '' }],
                    },
                  ],
                },
              })}\n\n`,
            ),
          );

          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        })().catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'response.failed', error: message })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        });
      },
    });

    return new Response(body, { status: 200, headers: streamHeaders() });
  });
}
