import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from 'openai/resources/chat/completions';
import type { SimpleChatMessage, ToolCallTrace, ToolName } from '../src/types/api.ts';
import { OPENAI_TOOLS, toolRepo } from './tools.ts';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL = 'gpt-4o-mini';
export const MAX_TOOL_CALLS_PER_QUERY = 3;
const MAX_LOOP_ITERATIONS = 5;

export const SYSTEM_PROMPT =
  "Use tools only when needed. Once the results sufficiently answer the question, respond. Do not repeatedly search for the same information.If a tool fails, use information already retrieved when sufficient.Make at most 3 tool calls per user question. If evidence remains incomplete, explain the limitation. Don't answer any question on your own use external tools if information is asked";

export interface ResolvedLlmConfig {
  apiKey: string;
  baseUrl: string;
  provider: 'openrouter' | 'openai';
  keyEnvVar: 'OPENROUTER_API_KEY' | 'OPENAI_API_KEY';
}

export function resolveLlmConfig(): ResolvedLlmConfig | null {
  const openrouterKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (openrouterKey) {
    return {
      apiKey: openrouterKey,
      baseUrl: OPENROUTER_BASE_URL,
      provider: 'openrouter',
      keyEnvVar: 'OPENROUTER_API_KEY',
    };
  }

  const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey) {
    const isOpenRouterKey = openaiKey.startsWith('sk-or-');
    return {
      apiKey: openaiKey,
      baseUrl: isOpenRouterKey ? OPENROUTER_BASE_URL : OPENAI_BASE_URL,
      provider: isOpenRouterKey ? 'openrouter' : 'openai',
      keyEnvVar: 'OPENAI_API_KEY',
    };
  }

  return null;
}

export interface AgentLoopInput {
  userMessage: string;
  chatHistory: ChatCompletionMessageParam[];
  llmConfig: ResolvedLlmConfig;
  appUrl?: string;
}

export interface AgentLoopResult {
  responseText: string;
  internalHistory: ChatCompletionMessageParam[];
  toolCalls: ToolCallTrace[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    toolCallCount: number;
    maxToolCalls: number;
    iterations: number;
    durationMs: number;
  };
}

function parseToolQuery(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs) as { query?: unknown; __arg1?: unknown };
    if (typeof parsed.query === 'string') return parsed.query;
    if (typeof parsed.__arg1 === 'string') return parsed.__arg1;
    return rawArgs;
  } catch {
    return rawArgs;
  }
}

function isKnownTool(name: string): name is ToolName {
  return Object.prototype.hasOwnProperty.call(toolRepo, name);
}

export function sanitizeClientHistory(
  history?: SimpleChatMessage[]
): ChatCompletionMessageParam[] {
  if (!Array.isArray(history)) return [];
  return history
    .filter(
      (msg) =>
        msg &&
        (msg.role === 'user' || msg.role === 'assistant') &&
        typeof msg.content === 'string' &&
        msg.content.trim().length > 0
    )
    .slice(-20)
    .map((msg) => ({
      role: msg.role,
      content: msg.content.slice(0, 8000),
    }));
}

export async function runToolLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const startedAt = Date.now();
  const { llmConfig } = input;

  const client = new OpenAI({
    baseURL: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    ...(llmConfig.provider === 'openrouter'
      ? {
          defaultHeaders: {
            ...(input.appUrl ? { 'HTTP-Referer': input.appUrl } : {}),
            'X-Title': 'QueryRouter API',
          },
        }
      : {}),
  });

  const internalHistory: ChatCompletionMessageParam[] = [];
  const toolTrace: ToolCallTrace[] = [];

  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let toolCallCount = 0;
  let iterations = 0;

  while (iterations < MAX_LOOP_ITERATIONS) {
    iterations += 1;
    const budgetRemaining = MAX_TOOL_CALLS_PER_QUERY - toolCallCount;

    const messages: ChatCompletionMessageParam[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...input.chatHistory,
      { role: 'user', content: input.userMessage },
      ...internalHistory,
    ];

    const completion = await client.chat.completions.create({
      model: DEFAULT_MODEL,
      messages,
      tools: OPENAI_TOOLS,
      tool_choice: budgetRemaining > 0 ? 'auto' : 'none',
    });

    if (completion.usage) {
      totalPromptTokens += completion.usage.prompt_tokens ?? 0;
      totalCompletionTokens += completion.usage.completion_tokens ?? 0;
      totalTokens += completion.usage.total_tokens ?? 0;
    }

    const choice = completion.choices[0];
    const assistantMessage = choice?.message;

    if (!assistantMessage) {
      throw new Error('Upstream LLM returned an empty completion choice.');
    }

    const requestedToolCalls = assistantMessage.tool_calls ?? [];

    internalHistory.push({
      role: 'assistant',
      content: assistantMessage.content ?? null,
      ...(requestedToolCalls.length > 0 ? { tool_calls: requestedToolCalls } : {}),
    });

    if (requestedToolCalls.length === 0) {
      return {
        responseText: assistantMessage.content?.trim() || '',
        internalHistory,
        toolCalls: toolTrace,
        usage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens,
          toolCallCount,
          maxToolCalls: MAX_TOOL_CALLS_PER_QUERY,
          iterations,
          durationMs: Date.now() - startedAt,
        },
      };
    }

    for (const tc of requestedToolCalls) {
      if (tc.type !== 'function') {
        continue;
      }
      const fnCall = tc as ChatCompletionMessageToolCall & {
        function: { name: string; arguments: string };
      };
      const toolName = fnCall.function.name;
      const queryArg = parseToolQuery(fnCall.function.arguments);
      const callStart = Date.now();

      if (toolCallCount >= MAX_TOOL_CALLS_PER_QUERY) {
        const blockedOutput =
          'Tool call limit (3) reached for this user question. Use the information already retrieved to answer or explain the limitation.';
        toolTrace.push({
          id: fnCall.id,
          iteration: iterations,
          name: toolName,
          arguments: { query: queryArg },
          output: blockedOutput,
          status: 'budget_blocked',
          durationMs: 0,
        });
        internalHistory.push({
          role: 'tool',
          tool_call_id: fnCall.id,
          content: blockedOutput,
        });
        continue;
      }

      toolCallCount += 1;

      let output = 'No output found';
      let status: ToolCallTrace['status'] = 'success';

      try {
        if (!isKnownTool(toolName)) {
          throw new Error(`Unknown tool: ${toolName}`);
        }
        output = await toolRepo[toolName](queryArg);
      } catch {
        output = 'No output found';
        status = 'fallback';
      }

      toolTrace.push({
        id: fnCall.id,
        iteration: iterations,
        name: toolName,
        arguments: { query: queryArg },
        output,
        status,
        durationMs: Date.now() - callStart,
      });

      internalHistory.push({
        role: 'tool',
        tool_call_id: fnCall.id,
        content: output,
      });
    }
  }

  const finalCompletion = await client.chat.completions.create({
    model: DEFAULT_MODEL,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      ...input.chatHistory,
      { role: 'user', content: input.userMessage },
      ...internalHistory,
    ],
  });

  if (finalCompletion.usage) {
    totalPromptTokens += finalCompletion.usage.prompt_tokens ?? 0;
    totalCompletionTokens += finalCompletion.usage.completion_tokens ?? 0;
    totalTokens += finalCompletion.usage.total_tokens ?? 0;
  }

  const finalText =
    finalCompletion.choices[0]?.message?.content?.trim() ||
    'Unable to complete the response within the maximum tool-loop iterations.';

  internalHistory.push({
    role: 'assistant',
    content: finalText,
  });

  return {
    responseText: finalText,
    internalHistory,
    toolCalls: toolTrace,
    usage: {
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens,
      toolCallCount,
      maxToolCalls: MAX_TOOL_CALLS_PER_QUERY,
      iterations: iterations + 1,
      durationMs: Date.now() - startedAt,
    },
  };
}
