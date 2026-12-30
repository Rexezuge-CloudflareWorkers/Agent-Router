/* eslint-disable unicorn/prefer-switch -- else-if chains avoid break-in-nested-loop */
import { asArray, asRecord, asString, asText } from '@agent-router/provider-clients/shared/coercion';
import { decodeWebSearchResultBlocks } from '@agent-router/provider-clients/commandcode/CommandCodeWebSearch';
import { DEFAULT_WEB_SEARCH_MAX_USES } from './CommandCodeSearchTypes';
import type { CommandCodeServerToolState } from './CommandCodeSearchTypes';

const SERVER_TOOL_TYPES: Record<string, string> = {
  web_search_20250305: 'web_search',
  web_fetch_20250910: 'web_fetch',
};

interface AnthropicConversion {
  chat: Record<string, unknown>;
  serverTools: Map<string, CommandCodeServerToolState> | null;
}

interface ConversionContext {
  messages: Array<Record<string, unknown>>;
  toolNameFromId: Map<string, string>;
}

function anthropicToolChoice(choice: unknown): unknown {
  const record = asRecord(choice);
  if (record.type === 'any') return 'required';
  if (record.type === 'none') return 'none';
  if (record.type === 'tool') return { type: 'function', function: { name: asString(record.name) } };
  if (record.type === 'auto' || record.type === undefined) return 'auto';
  return choice;
}

function convertAssistantMessage(message: Record<string, unknown>, ctx: ConversionContext): void {
  let textContent = '';
  let thinkingContent = '';
  let textParts: Array<Record<string, unknown>> = [];
  let textHasCache = false;
  let toolCalls: Array<Record<string, unknown>> = [];
  let pushedAny = false;
  const flushAssistant = (): void => {
    if (textParts.length === 0 && !thinkingContent && toolCalls.length === 0) return;
    const assistant: Record<string, unknown> = {
      role: 'assistant',
      content: textParts.length > 1 || textHasCache ? textParts : textContent || null,
    };
    if (thinkingContent) assistant.reasoning_content = thinkingContent;
    if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
    ctx.messages.push(assistant);
    pushedAny = true;
    textContent = '';
    thinkingContent = '';
    textParts = [];
    textHasCache = false;
    toolCalls = [];
  };
  const blocks = Array.isArray(message.content)
    ? message.content
    : [{ type: 'text', text: typeof message.content === 'string' ? message.content : '' }];
  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock);
    if (block.type === 'text') {
      const text = asString(block.text);
      textContent += text;
      const part: Record<string, unknown> = { type: 'text', text };
      if (block.cache_control) {
        part.cache_control = block.cache_control;
        textHasCache = true;
      }
      textParts.push(part);
    } else if (block.type === 'thinking') {
      thinkingContent += asString(block.thinking) || asString(block.text);
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      // server_tool_use blocks are this proxy's own earlier web-search calls
      // coming back in history; replay them as ordinary tool calls.
      const id = asString(block.id);
      const name = asString(block.name);
      if (id) ctx.toolNameFromId.set(id, name);
      toolCalls.push({
        id,
        type: 'function',
        function: { name, arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}) },
      });
    } else if (block.type === 'web_search_tool_result') {
      flushAssistant();
      const toolUseId = asString(block.tool_use_id);
      ctx.messages.push({
        role: 'tool',
        tool_call_id: toolUseId,
        name: ctx.toolNameFromId.get(toolUseId) ?? 'web_search',
        content: decodeWebSearchResultBlocks(block.content),
      });
      pushedAny = true;
    }
  }
  flushAssistant();
  if (!pushedAny) ctx.messages.push({ role: 'assistant', content: null });
}

function imageToolPart(block: Record<string, unknown>): Record<string, unknown> | null {
  const source = asRecord(block.source);
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    const mediaType = asString(source.media_type) || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${source.data}` } };
  }
  const url = asString(source.url);
  return url ? { type: 'image_url', image_url: { url } } : null;
}

function toolResultText(block: Record<string, unknown>): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => asString(asRecord(part).text)).join('\n');
  }
  return asText(content);
}

function convertUserMessage(message: Record<string, unknown>, ctx: ConversionContext): void {
  let textContent = '';
  const parts: Array<Record<string, unknown>> = [];
  let textHasCache = false;
  const toolResults: Array<Record<string, unknown>> = [];
  if (typeof message.content === 'string') {
    textContent = message.content;
  } else if (Array.isArray(message.content)) {
    for (const rawBlock of message.content) {
      const block = asRecord(rawBlock);
      if (block.type === 'text') {
        const text = asString(block.text);
        textContent += text;
        const part: Record<string, unknown> = { type: 'text', text };
        if (block.cache_control) {
          part.cache_control = block.cache_control;
          textHasCache = true;
        }
        parts.push(part);
      } else if (block.type === 'image') {
        const image = imageToolPart(block);
        if (image) parts.push(image);
      } else if (block.type === 'tool_result') {
        toolResults.push(block);
        const resultContent = block.content;
        if (Array.isArray(resultContent)) {
          for (const rawInner of resultContent) {
            const inner = asRecord(rawInner);
            if (inner.type !== 'image') continue;
            const image = imageToolPart(inner);
            if (image) parts.push(image);
          }
        }
      }
    }
  }
  // Tool results first: OpenAI semantics require tool messages to directly
  // follow the assistant tool_calls, ahead of any sibling user text.
  for (const result of toolResults) {
    const toolUseId = asString(result.tool_use_id);
    const toolMessage: Record<string, unknown> = {
      role: 'tool',
      tool_call_id: toolUseId,
      content: toolResultText(result),
    };
    const toolName = ctx.toolNameFromId.get(toolUseId);
    if (toolName) toolMessage.name = toolName;
    ctx.messages.push(toolMessage);
  }
  if (parts.length === 0 && !textContent) return;
  const singleText = parts.length <= 1 && (parts.length === 0 || parts[0].type === 'text') && !textHasCache;
  ctx.messages.push({ role: 'user', content: singleText ? textContent : parts });
}

function convertTools(
  tools: unknown,
  webSearchEnabled: boolean,
): { mapped: Array<Record<string, unknown>>; serverTools: Map<string, CommandCodeServerToolState> | null } {
  const mapped: Array<Record<string, unknown>> = [];
  const serverTools = new Map<string, CommandCodeServerToolState>();
  for (const rawTool of asArray(tools)) {
    const tool = asRecord(rawTool);
    const serverKind = SERVER_TOOL_TYPES[asString(tool.type)];
    if (serverKind) {
      // Server tools have no input_schema and nothing upstream executes
      // them. Stripped by default; when CC-native web search is enabled,
      // web_search becomes a real function tool the loop below serves.
      if (!webSearchEnabled || serverKind !== 'web_search') continue;
      const name = asString(tool.name);
      serverTools.set(name, {
        name,
        kind: 'web_search',
        maxUses: Number.isInteger(tool.max_uses) && (tool.max_uses as number) > 0 ? (tool.max_uses as number) : DEFAULT_WEB_SEARCH_MAX_USES,
        allowedDomains:
          Array.isArray(tool.allowed_domains) && tool.allowed_domains.length > 0 ? (tool.allowed_domains as unknown[]).map(asString) : null,
        blockedDomains:
          Array.isArray(tool.blocked_domains) && tool.blocked_domains.length > 0 ? (tool.blocked_domains as unknown[]).map(asString) : null,
        used: 0,
      });
      mapped.push({
        type: 'function',
        function: {
          name,
          description:
            'Search the web for current information. Returns a numbered list of results with title, URL and snippet. Use it when the answer depends on recent events or facts you are not certain about.',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'The search query' } },
            required: ['query'],
          },
        },
      });
      continue;
    }
    mapped.push({
      type: 'function',
      function: {
        name: asString(tool.name),
        description: asString(tool.description),
        parameters: tool.input_schema ?? { type: 'object', properties: {} },
      },
    });
  }
  return { mapped, serverTools: serverTools.size > 0 ? serverTools : null };
}

/**
Anthropic Messages request → OpenAI Chat request, mirroring the upstream
proxy's convertAnthropicToOpenAI (including server-tool strip/rewrite and
web_search history replay). With web search disabled this is a pure
conversion; enabling it also returns the server-tool registry the search
loop consumes.
*/
function convertAnthropicRequest(anthropicRequest: unknown, opts: { webSearchEnabled: boolean }): AnthropicConversion {
  const request = asRecord(anthropicRequest);
  let systemPrompt = '';
  let systemBlocks: Array<Record<string, unknown>> | null = null;
  const system = request.system;
  if (typeof system === 'string') {
    systemPrompt = system;
  } else if (Array.isArray(system)) {
    systemBlocks = system
      .map(asRecord)
      .filter((block) => block.type === 'text')
      .map((block) => {
        const mapped: Record<string, unknown> = { type: 'text', text: asString(block.text) };
        if (block.cache_control) mapped.cache_control = block.cache_control;
        return mapped;
      });
    systemPrompt = systemBlocks.map((block) => asString(block.text)).join('\n');
  }

  const ctx: ConversionContext = { messages: [], toolNameFromId: new Map() };
  if (systemPrompt) {
    ctx.messages.push({ role: 'system', content: systemBlocks && systemBlocks.length > 0 ? systemBlocks : systemPrompt });
  }
  for (const rawMessage of asArray(request.messages)) {
    const message = asRecord(rawMessage);
    if (message.role === 'assistant') convertAssistantMessage(message, ctx);
    else if (message.role === 'user') convertUserMessage(message, ctx);
  }

  const chat: Record<string, unknown> = {
    model: asString(request.model) || 'deepseek/deepseek-v4-flash',
    messages: ctx.messages,
    max_tokens: request.max_tokens || 64_000,
    stream: request.stream === true,
  };
  const { mapped, serverTools } = convertTools(request.tools, opts.webSearchEnabled);
  if (mapped.length > 0) chat.tools = mapped;
  if (request.tool_choice !== undefined) chat.tool_choice = anthropicToolChoice(request.tool_choice);
  if (request.temperature !== undefined) chat.temperature = request.temperature;
  if (request.top_p !== undefined) chat.top_p = request.top_p;
  if (request.stop_sequences !== undefined) chat.stop = request.stop_sequences;
  const userId = asString(asRecord(request.metadata).user_id);
  if (userId) chat.user = userId;
  const thinking = asRecord(request.thinking);
  if (request.thinking && thinking.type !== 'disabled' && thinking.type !== 'none') {
    if (thinking.type === 'adaptive') {
      chat.reasoning_effort = asString(thinking.effort) || 'medium';
    } else if (typeof thinking.budget_tokens === 'number') {
      const budget = thinking.budget_tokens;
      chat.reasoning_effort = budget >= 10_000 ? 'high' : budget >= 5000 ? 'medium' : 'low';
    }
  }
  return { chat, serverTools };
}

function convertAnthropicToChat(anthropicRequest: unknown): Record<string, unknown> {
  return convertAnthropicRequest(anthropicRequest, { webSearchEnabled: false }).chat;
}

export { anthropicToolChoice, convertAnthropicRequest, convertAnthropicToChat };
export type { AnthropicConversion };
