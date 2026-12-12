import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  DEFAULT_MODEL,
  MAX_TOOL_CALLS_PER_QUERY,
  OPENROUTER_BASE_URL,
  resolveLlmConfig,
  runToolLoop,
  sanitizeClientHistory,
} from './server/agent.ts';
import { TOOL_METADATA, toolRepo } from './server/tools.ts';
import type {
  HealthResponsePayload,
  QueryRequestPayload,
  QueryResponsePayload,
  ToolName,
} from './src/types/api.ts';

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

function isValidToolName(value: unknown): value is ToolName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(toolRepo, value);
}

function getRequestOrigin(req: Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  const forwardedProto = req.get('x-forwarded-proto');
  const forwardedHost = req.get('x-forwarded-host');
  if (forwardedHost) {
    return `${forwardedProto || 'https'}://${forwardedHost}`;
  }
  const host = req.get('host');
  if (host) {
    return `${req.protocol}://${host}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return `http://localhost:${PORT}`;
}

async function handleQuery(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Partial<QueryRequestPayload>;
  const rawQuery = typeof body.query === 'string' ? body.query.trim() : '';

  if (!rawQuery) {
    res.status(400).json({
      error: 'Request body must include a non-empty "query" string.',
      code: 'INVALID_QUERY',
    });
    return;
  }

  if (rawQuery.length > 4000) {
    res.status(400).json({
      error: 'Query exceeds maximum length of 4000 characters.',
      code: 'QUERY_TOO_LONG',
    });
    return;
  }

  const llmConfig = resolveLlmConfig();
  if (!llmConfig) {
    res.status(503).json({
      error:
        'Neither OPENAI_API_KEY nor OPENROUTER_API_KEY is configured in server environment variables.',
      code: 'MISSING_API_KEY',
    });
    return;
  }

  const rawHistory = body.chat_history ?? body.chatHistory;
  const chatHistory = sanitizeClientHistory(rawHistory);

  try {
    const result = await runToolLoop({
      userMessage: rawQuery,
      chatHistory,
      llmConfig,
      appUrl: getRequestOrigin(req),
    });

    const responsePayload: QueryResponsePayload = {
      response: result.responseText,
      model: DEFAULT_MODEL,
      provider: llmConfig.provider,
      baseUrl: llmConfig.baseUrl,
      tool_calls: result.toolCalls,
      internal_history: result.internalHistory,
      usage: result.usage,
    };

    res.json(responsePayload);
  } catch (err: unknown) {
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 502;
    const rawMessage = err instanceof Error ? err.message : 'Upstream LLM request failed.';
    const safeMessage = rawMessage
      .replace(/sk-or-[a-zA-Z0-9_-]+/g, '[REDACTED]')
      .replace(/sk-[a-zA-Z0-9_-]+/g, '[REDACTED]');

    if (status === 401 || status === 403) {
      res.status(401).json({
        error: `Upstream provider rejected ${llmConfig.keyEnvVar}. Verify the environment variable value.`,
        code: 'AUTH_ERROR',
      });
      return;
    }

    res.status(status >= 400 && status < 600 ? status : 502).json({
      error: safeMessage,
      code: 'UPSTREAM_LLM_ERROR',
    });
  }
}

function handleHealth(_req: Request, res: Response): void {
  const llmConfig = resolveLlmConfig();
  const payload: HealthResponsePayload = {
    ok: true,
    keyConfigured: Boolean(llmConfig),
    keyEnvVar: llmConfig?.keyEnvVar ?? null,
    provider: llmConfig?.provider ?? 'openrouter',
    model: DEFAULT_MODEL,
    baseUrl: llmConfig?.baseUrl ?? OPENROUTER_BASE_URL,
    maxToolCallsPerQuery: MAX_TOOL_CALLS_PER_QUERY,
    tools: TOOL_METADATA,
  };
  res.json(payload);
}

export function createApp() {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  // Public stateless JSON API CORS headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/', (req: Request, res: Response) => {
    const origin = getRequestOrigin(req);
    const llmConfig = resolveLlmConfig();
    res.json({
      service: 'QueryRouter API',
      keyConfigured: Boolean(llmConfig),
      provider: llmConfig?.provider ?? 'openrouter',
      model: DEFAULT_MODEL,
      endpoints: {
        chat: `POST ${origin}/api/chat`,
        query: `POST ${origin}/api/query`,
        docs: `GET ${origin}/docs`,
        openapi: `GET ${origin}/api/openapi.json`,
        health: `GET ${origin}/api/health`,
      },
      exampleBody: {
        query: 'What are the latest arXiv papers on FlashAttention?',
      },
    });
  });

  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

  app.post('/query', handleQuery);
  app.post('/api/query', handleQuery);
  app.post('/chat', handleQuery);
  app.post('/api/chat', handleQuery);

  const handleDocs = (req: Request, res: Response): void => {
    const origin = getRequestOrigin(req);
    res.json({
      title: 'QueryRouter API Documentation',
      version: '1.0.0',
      openapiSpecUrl: `${origin}/api/openapi.json`,
      endpoints: [
        {
          method: 'POST',
          url: `${origin}/api/chat`,
          aliases: [`${origin}/api/query`, `${origin}/chat`, `${origin}/query`],
          description:
            'Send a query (and optional chat_history) to gpt-4o-mini with DuckDuckGo, Wikipedia, arXiv, and PubMed tools (max 3 tool calls per query).',
          requestBody: {
            query: 'string (required, 1-4000 chars)',
            chat_history: 'Array<{ role: "user" | "assistant", content: string }> (optional)',
          },
          curlExample: `curl -X POST "${origin}/api/chat" -H "Content-Type: application/json" -d '{"query":"Latest arXiv papers on FlashAttention"}'`,
        },
        {
          method: 'GET',
          url: `${origin}/api/health`,
          description: 'Check key configuration status, active provider/model, and tool metadata.',
        },
        {
          method: 'GET',
          url: `${origin}/api/openapi.json`,
          description: 'Machine-readable OpenAPI 3.1.0 specification.',
        },
      ],
      tools: TOOL_METADATA,
    });
  };

  app.get('/docs', handleDocs);
  app.get('/api/docs', handleDocs);

  app.post('/api/tools/run', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { tool?: unknown; query?: unknown };
    if (!isValidToolName(body.tool)) {
      res.status(400).json({
        error: 'Invalid "tool". Must be one of: duckduckgo_search, wikipedia, arxiv, pubmed.',
        code: 'INVALID_TOOL',
      });
      return;
    }

    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query || query.length > 500) {
      res.status(400).json({
        error: 'Request body must include a "query" string between 1 and 500 characters.',
        code: 'INVALID_QUERY',
      });
      return;
    }

    const startedAt = Date.now();
    try {
      const output = await toolRepo[body.tool](query);
      res.json({
        tool: body.tool,
        query,
        output,
        durationMs: Date.now() - startedAt,
      });
    } catch {
      res.json({
        tool: body.tool,
        query,
        output: 'No output found',
        durationMs: Date.now() - startedAt,
      });
    }
  });

  app.get('/api/openapi.json', (req: Request, res: Response) => {
    const origin = getRequestOrigin(req);
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'QueryRouter API',
        version: '1.0.0',
        description:
          'Stateless multi-tool research agent API powered by gpt-4o-mini with DuckDuckGo, Wikipedia, arXiv, and PubMed tools (max 3 tool calls per question).',
      },
      servers: [{ url: origin }],
      paths: {
        '/api/chat': {
          post: {
            summary: 'Send a query to the multi-tool research agent',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['query'],
                    properties: {
                      query: { type: 'string', maxLength: 4000 },
                      chat_history: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['role', 'content'],
                          properties: {
                            role: { type: 'string', enum: ['user', 'assistant'] },
                            content: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            responses: {
              '200': { description: 'Final agent response with tool_calls and usage' },
              '400': { description: 'Invalid query' },
              '401': { description: 'API key rejected by upstream provider' },
              '503': { description: 'API key missing from server environment variables' },
            },
          },
        },
        '/api/health': {
          get: {
            summary: 'Check server health and key readiness',
            responses: { '200': { description: 'Health payload' } },
          },
        },
      },
    });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Endpoint not found', code: 'NOT_FOUND' });
  });

  return app;
}

const app = createApp();

if (process.env.VERCEL !== '1') {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`QueryRouter API listening on http://0.0.0.0:${PORT}`);
  });
}

export default app;
