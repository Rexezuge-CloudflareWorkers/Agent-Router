/* eslint-disable unicorn/prefer-switch -- switch needed for item-type dispatch clarity */
import { UUIDUtil } from '@rexezuge/shared';
import { asArray, asRecord, asString } from '@agent-router/provider-clients/shared/coercion';

// Responses API request → OpenAI Chat request, mirroring the upstream
// proxy's convertResponsesToChat: reasoning/message/function_call items are
// regrouped under one assistant message, images a tool returns are batched
// after all tool results, inline data-URL screenshots are lifted out of
// tool-output text, and the whole-request tool-image budget trims oldest
// screenshots first.

const INLINE_IMAGE_MIN = 256 * 1024;
const MAX_TOOL_IMAGE_URL = 12 * 1024 * 1024;
const DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Z0-9+/=]+/gi;
const DEFAULT_MAX_TOOL_IMAGE_BYTES = 6 * 1024 * 1024;

function responsesTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'object' && part !== null ? asString(asRecord(part).text) : '')).join('');
}

function isResponsesImagePart(part: unknown): part is Record<string, unknown> {
  if (typeof part !== 'object' || part === null) return false;
  const record = part as Record<string, unknown>;
  return record.type === 'input_image' || record.image_url !== undefined;
}

function responsesImagePartsOf(parts: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(parts)) return [];
  const images: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (!isResponsesImagePart(part)) continue;
    const raw = part.image_url === undefined ? part.input_image : part.image_url;
    const url = typeof raw === 'string' ? raw : isRecordLike(raw) ? asString(asRecord(raw).url) : '';
    if (url) images.push({ type: 'image_url', image_url: { url } });
  }
  return images;
}

function isRecordLike(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

function extractInlineImages(text: string): { text: string; images: string[] } {
  const images: string[] = [];
  const stripped = text.replaceAll(DATA_URL_RE, (url) => {
    if (url.length < INLINE_IMAGE_MIN) return url;
    if (url.length > MAX_TOOL_IMAGE_URL) return '[image omitted: too large]';
    images.push(url);
    return '[image]';
  });
  return { text: stripped, images };
}

function splitToolOutput(output: unknown): { text: string; images: string[] } {
  if (output === undefined || output === null) return { text: '', images: [] };
  const texts: string[] = [];
  const images: string[] = [];
  const pushText = (raw: string): void => {
    const extracted = extractInlineImages(raw);
    if (extracted.text) texts.push(extracted.text);
    images.push(...extracted.images);
  };
  if (typeof output === 'string') {
    pushText(output);
  } else if (Array.isArray(output)) {
    for (const rawPart of output) {
      if (!rawPart || typeof rawPart !== 'object') continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type === 'input_image' || part.type === 'image_url') {
        const rawUrl = part.image_url;
        const url = typeof rawUrl === 'string' ? rawUrl : isRecordLike(rawUrl) ? asString(asRecord(rawUrl).url) : '';
        if (url.startsWith('data:')) {
          if (url.length <= MAX_TOOL_IMAGE_URL) images.push(url);
          else texts.push('[image omitted: too large]');
        } else if (url) {
          texts.push(`[image: ${url}]`);
        }
      } else if (typeof part.text === 'string') {
        pushText(part.text);
      } else {
        pushText(JSON.stringify(part));
      }
    }
  } else {
    pushText(JSON.stringify(output));
  }
  return { text: texts.filter(Boolean).join('\n'), images };
}

/**
Oldest-first trimming of tool-returned screenshots. Requests resend the
whole history every turn, so screenshots dominate memory and first-token
latency; keep the newest images that fit the budget (always at least one)
and replace the rest with a placeholder so the model knows they existed.
Budget 0 disables trimming.
*/
function trimToolImages(messages: Array<Record<string, unknown>>, budgetBytes: number): void {
  if (!budgetBytes) return;
  const refs: Array<{ message: Record<string, unknown>; part: Record<string, unknown> }> = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as unknown[]) {
      if (typeof part === 'object' && part !== null && (part as Record<string, unknown>)._toolImage === true) {
        refs.push({ message, part: part as Record<string, unknown> });
      }
    }
  }
  if (refs.length === 0) return;
  const imageUrlOf = (part: Record<string, unknown>): string => asString(asRecord(part.image_url).url);
  const keep = new Set<number>();
  let used = 0;
  for (let index = refs.length - 1; index >= 0; index -= 1) {
    const length = imageUrlOf(refs[index].part).length;
    if (!(keep.size === 0 || used + length <= budgetBytes)) {
      continue;
    }

    keep.add(index);
    used += length;
  }
  if (keep.size === refs.length) return;
  for (const [index, ref] of refs.entries()) {
    if (keep.has(index)) continue;
    const content = ref.message.content as unknown[];
    const at = content.indexOf(ref.part);
    if (at !== -1) content[at] = { type: 'text', text: '[older tool screenshot omitted: image budget exceeded]' };
  }
}

function responsesReasoningOf(item: Record<string, unknown>): string {
  if (Array.isArray(item.summary) && item.summary.length > 0) {
    return item.summary.map((part) => asString(asRecord(part).text)).join('');
  }
  if (Array.isArray(item.content) && item.content.length > 0) {
    return item.content.map((part) => asString(asRecord(part).text)).join('');
  }
  return typeof item.text === 'string' ? item.text : '';
}

interface ResponsesConvertOptions {
  maxToolImageBytes?: number;
}

function convertResponsesToChat(respReq: unknown, opts: ResponsesConvertOptions = {}): Record<string, unknown> {
  const request = asRecord(respReq);
  const messages: Array<Record<string, unknown>> = [];
  if (request.instructions !== undefined && request.instructions !== null) {
    const sys = responsesTextOf(request.instructions);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  let pending: Record<string, unknown> | null = null;
  let pendingToolImages: Array<Record<string, unknown>> = [];
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return;
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: '[images returned by tool calls]' }, ...pendingToolImages],
    });
    pendingToolImages = [];
  };
  const ensurePending = (): Record<string, unknown> => {
    pending ??= { role: 'assistant', content: null, tool_calls: [] };
    return pending;
  };
  const flushPending = (): void => {
    if (!pending) return;
    const calls = pending.tool_calls as unknown[];
    if (!calls || calls.length === 0) delete pending.tool_calls;
    if (!pending.reasoning_content) delete pending.reasoning_content;
    if (pending.content === null && !pending.tool_calls) {
      pending = null;
      return;
    }
    messages.push(pending);
    pending = null;
  };

  const input = request.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const rawItem of input) {
      if (typeof rawItem !== 'object' || rawItem === null) continue;
      const item = rawItem as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : item.role ? 'message' : undefined;
      if (itemType !== 'function_call_output') flushToolImages();
      switch (itemType) {
        case 'reasoning': {
          const text = responsesReasoningOf(item);
          if (text) ensurePending().reasoning_content = text;
          break;
        }
        case 'message': {
          const text = responsesTextOf(item.content);
          const images = responsesImagePartsOf(item.content);
          if (item.role === 'assistant') {
            if (text) ensurePending().content = text;
          } else if (item.role === 'system' || item.role === 'developer') {
            flushPending();
            messages.push({ role: 'system', content: text });
          } else if (images.length > 0) {
            flushPending();
            messages.push({
              role: 'user',
              content: [...(text ? [{ type: 'text', text }] : []), ...images],
            });
          } else {
            flushPending();
            messages.push({ role: 'user', content: text });
          }
          break;
        }
        case 'function_call': {
          const target = ensurePending();
          const calls = (target.tool_calls as Array<Record<string, unknown>>) ?? [];
          calls.push({
            id: asString(item.call_id) || asString(item.id) || `call_${UUIDUtil.getRandomUUID().slice(0, 8)}`,
            type: 'function',
            function: { name: asString(item.name), arguments: asString(item.arguments) || '{}' },
          });
          target.tool_calls = calls;
          break;
        }
        case 'function_call_output': {
          flushPending();
          const { text, images } = splitToolOutput(item.output);
          messages.push({ role: 'tool', tool_call_id: asString(item.call_id), content: text });
          for (const url of images) pendingToolImages.push({ type: 'image_url', image_url: { url }, _toolImage: true });
          break;
        }
        default: {
          break;
        }
      }
    }
  }
  flushPending();
  flushToolImages();
  trimToolImages(messages, opts.maxToolImageBytes ?? DEFAULT_MAX_TOOL_IMAGE_BYTES);

  const chat: Record<string, unknown> = {
    model: asString(request.model),
    messages,
    stream: request.stream === true,
  };
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    const tools = asArray(request.tools)
      .map(asRecord)
      .filter((tool) => tool.type === 'function' || typeof tool.name === 'string')
      .map((tool) => ({
        type: 'function',
        function: {
          name: asString(tool.name),
          description: asString(tool.description),
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      }));
    if (tools.length > 0) chat.tools = tools;
  }
  const toolChoice = request.tool_choice;
  if (typeof toolChoice === 'string') {
    chat.tool_choice = toolChoice;
  } else if (typeof toolChoice === 'object' && toolChoice !== null && asString(asRecord(toolChoice).name)) {
    chat.tool_choice = { type: 'function', function: { name: asString(asRecord(toolChoice).name) } };
  }
  if (request.max_output_tokens !== undefined) chat.max_tokens = request.max_output_tokens;
  if (request.temperature !== undefined) chat.temperature = request.temperature;
  if (request.top_p !== undefined) chat.top_p = request.top_p;
  if (request.parallel_tool_calls !== undefined) chat.parallel_tool_calls = request.parallel_tool_calls;
  if (request.prompt_cache_key !== undefined) chat.prompt_cache_key = request.prompt_cache_key;
  const effort = asRecord(request.reasoning).effort;
  if (effort) chat.reasoning_effort = effort;
  return chat;
}

export {
  DEFAULT_MAX_TOOL_IMAGE_BYTES,
  INLINE_IMAGE_MIN,
  MAX_TOOL_IMAGE_URL,
  convertResponsesToChat,
  extractInlineImages,
  isResponsesImagePart,
  responsesImagePartsOf,
  responsesReasoningOf,
  responsesTextOf,
  splitToolOutput,
  trimToolImages,
};
export type { ResponsesConvertOptions };
