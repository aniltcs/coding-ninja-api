export type ToolName = 'duckduckgo_search' | 'wikipedia' | 'arxiv' | 'pubmed';

export interface SimpleChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ToolCallTrace {
  id: string;
  iteration: number;
  name: string;
  arguments: {
    query: string;
  };
  output: string;
  status: 'success' | 'fallback' | 'budget_blocked';
  durationMs: number;
}

export interface QueryRequestPayload {
  query: string;
  chat_history?: SimpleChatMessage[];
  chatHistory?: SimpleChatMessage[];
}

export interface QueryResponsePayload {
  response: string;
  model: string;
  provider: 'openrouter' | 'openai';
  baseUrl: string;
  tool_calls: ToolCallTrace[];
  internal_history: unknown[];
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

export interface HealthResponsePayload {
  ok: boolean;
  keyConfigured: boolean;
  keyEnvVar: 'OPENROUTER_API_KEY' | 'OPENAI_API_KEY' | null;
  provider: 'openrouter' | 'openai';
  model: string;
  baseUrl: string;
  maxToolCallsPerQuery: number;
  tools: ToolMetadata[];
}

export interface ToolMetadata {
  name: ToolName;
  langchainEquivalent: string;
  source: string;
  description: string;
  parameters: {
    type: 'object';
    properties: {
      query: {
        type: 'string';
        description: string;
      };
    };
    required: string[];
  };
}
