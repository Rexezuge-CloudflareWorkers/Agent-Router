import { CommandCodeAccumulator } from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import { sse } from './CommandCodeTranslator';
import type { CommandCodeTranslator } from './CommandCodeTranslator';
import type { CommandCodeEvent, CommandCodeMappedError } from '@agent-router/provider-clients/commandcode/CommandCodeTypes';

type ItemKind = 'message' | 'reasoning' | 'function_call';

interface CurrentItem {
  kind: ItemKind;
  index: number;
  item: Record<string, unknown>;
  text: string;
}

type ResponseStatus = 'completed' | 'incomplete';

class CommandCodeResponsesTranslator implements CommandCodeTranslator {
  public readonly accumulator = new CommandCodeAccumulator();
  private started = false;
  private sequence = 0;
  private outputIndex = 0;
  private itemSequence = 0;
  private current: CurrentItem | null = null;
  private readonly completedItems: Array<Record<string, unknown>> = [];

  constructor(
    private readonly model: string,
    private readonly responseId: string,
    private readonly created: number,
    private readonly request: Record<string, unknown> = {},
  ) {}

  public start(): string[] {
    const output: string[] = [];
    this.ensureStart(output);
    return output;
  }

  public feed(event: CommandCodeEvent): string[] {
    this.accumulator.add(event);
    const output: string[] = [];
    switch (event.type) {
      case 'text-delta': {
        const text = event.text ?? event.delta ?? '';
        if (!text) return output;
        this.ensureStart(output);
        if (this.current?.kind !== 'message') {
          this.openItem(output, 'message', {
            type: 'message',
            id: this.nextItemId('msg'),
            status: 'in_progress',
            role: 'assistant',
            content: [],
          });
        }
        if (!this.current) return output;
        this.current.text += text;
        output.push(
          this.event('response.output_text.delta', {
            item_id: this.current.item.id,
            output_index: this.current.index,
            content_index: 0,
            delta: text,
            logprobs: [],
          }),
        );

        break;
      }
      case 'reasoning-delta': {
        const text = event.text ?? event.delta ?? '';
        if (!text) return output;
        this.ensureStart(output);
        if (this.current?.kind !== 'reasoning') {
          this.openItem(output, 'reasoning', {
            type: 'reasoning',
            id: this.nextItemId('rs'),
            summary: [],
            status: 'in_progress',
          });
        }
        if (!this.current) return output;
        this.current.text += text;
        output.push(
          this.event('response.reasoning_summary_text.delta', {
            item_id: this.current.item.id,
            output_index: this.current.index,
            summary_index: 0,
            delta: text,
          }),
        );

        break;
      }
      case 'tool-call': {
        const call = this.accumulator.toolCalls.at(-1);
        if (!call) return output;
        this.ensureStart(output);
        this.openItem(output, 'function_call', {
          type: 'function_call',
          id: this.nextItemId('fc'),
          call_id: call.id,
          name: call.name,
          arguments: '',
          status: 'in_progress',
        });
        if (!this.current) return output;
        this.current.text = call.arguments;
        this.current.item.arguments = call.arguments;
        output.push(
          this.event('response.function_call_arguments.delta', {
            item_id: this.current.item.id,
            output_index: this.current.index,
            delta: call.arguments,
          }),
        );

        break;
      }
      case 'error': {
        // The terminal `response.failed` is emitted from `finalize` once the
        // stream settles, so a mid-stream error still closes the open item.
        break;
      }
      // No default
    }
    return output;
  }

  public finalize(): string[] {
    const output: string[] = [];
    this.ensureStart(output);
    this.closeItem(output);
    if (this.accumulator.error) {
      output.push(this.failedEvent(this.accumulator.error.code ?? 'upstream_error', this.accumulator.error.message));
      return output;
    }
    const incomplete = this.accumulator.incomplete();
    if (incomplete) {
      output.push(
        this.failedEvent('upstream_error', `Upstream stream ended without a completion finish (${incomplete}) — response was truncated`),
      );
      return output;
    }
    if (!this.accumulator.hasOutput() && this.completedItems.length === 0) {
      output.push(this.failedEvent('rate_limit_error', 'Empty response from upstream (zero output tokens)'));
      return output;
    }
    const { status } = this.terminalState();
    const type = status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    output.push(this.event(type, { response: this.finalJson() }));
    return output;
  }

  public finalJson(): Record<string, unknown> {
    const { status, incompleteDetails } = this.terminalState();
    const request = this.request;
    return {
      ...this.baseResponse(status, this.outputItems()),
      completed_at: Math.floor(Date.now() / 1000),
      input: request.input ?? [],
      instructions: request.instructions ?? null,
      max_output_tokens: request.max_output_tokens ?? null,
      output_text: this.accumulator.text,
      parallel_tool_calls: typeof request.parallel_tool_calls === 'boolean' ? request.parallel_tool_calls : true,
      previous_response_id: null,
      reasoning: request.reasoning ?? null,
      store: false,
      temperature: request.temperature ?? 1,
      text: request.text ?? { format: { type: 'text' } },
      tool_choice: request.tool_choice ?? 'auto',
      tools: Array.isArray(request.tools) ? request.tools : [],
      top_p: request.top_p ?? 1,
      truncation: typeof request.truncation === 'string' ? request.truncation : 'disabled',
      user: request.user ?? null,
      metadata: request.metadata ?? {},
      incomplete_details: incompleteDetails,
      usage: this.usageRecord(),
    };
  }

  public failure(): CommandCodeMappedError | { status: number; type: string; message: string } | null {
    if (this.accumulator.error) return this.accumulator.error;
    const incomplete = this.accumulator.incomplete();
    if (incomplete) {
      return {
        status: 502,
        type: 'upstream_error',
        message: `Upstream stream ended without a completion finish (${incomplete}) — response was truncated`,
      };
    }
    return this.accumulator.hasOutput()
      ? null
      : { status: 429, type: 'rate_limit_error', message: 'Empty response from upstream (zero output tokens)' };
  }

  public errorEvent(message: string): string[] {
    return [this.event('error', { code: null, message, param: null })];
  }

  private event(type: string, data: Record<string, unknown>): string {
    return sse(type, { type, sequence_number: this.sequence++, ...data });
  }

  private baseResponse(status: string, output: Array<Record<string, unknown>> = []): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.created,
      status,
      output,
      output_text: '',
      model: this.model,
      error: null,
      incomplete_details: null,
      parallel_tool_calls: true,
      previous_response_id: null,
      store: false,
      tools: [],
      metadata: {},
    };
  }

  private terminalState(): { status: ResponseStatus; incompleteDetails: Record<string, unknown> | null } {
    if (this.accumulator.finishReason === 'length') {
      return { status: 'incomplete', incompleteDetails: { reason: 'max_output_tokens' } };
    }
    if (this.accumulator.finishReason === 'pause_turn') {
      return { status: 'incomplete', incompleteDetails: { reason: 'pause_turn' } };
    }
    return { status: 'completed', incompleteDetails: null };
  }

  private usageRecord(): Record<string, unknown> {
    const usage = this.accumulator.usage;
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    return {
      input_tokens: inputTokens,
      input_tokens_details: {
        cached_tokens: usage.cachedInputTokens ?? 0,
        cache_write_tokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
      },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: inputTokens + outputTokens,
    };
  }

  private outputItems(): Array<Record<string, unknown>> {
    if (this.completedItems.length > 0) return this.completedItems;
    const accumulator = this.accumulator;
    const output: Array<Record<string, unknown>> = [];
    if (accumulator.reasoning) {
      output.push({ type: 'reasoning', id: `rs_${this.responseId}`, summary: [{ type: 'summary_text', text: accumulator.reasoning }] });
    }
    if (accumulator.text) {
      output.push({
        type: 'message',
        id: `msg_${this.responseId}`,
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: accumulator.text, annotations: [] }],
      });
    }
    for (const call of accumulator.toolCalls) {
      output.push({ type: 'function_call', id: call.id, call_id: call.id, name: call.name, arguments: call.arguments });
    }
    return output;
  }

  private nextItemId(prefix: string): string {
    return `${prefix}_${this.responseId}_${this.itemSequence++}`;
  }

  private openItem(output: string[], kind: ItemKind, item: Record<string, unknown>): void {
    this.closeItem(output);
    const index = this.outputIndex++;
    this.current = { kind, index, item, text: '' };
    output.push(this.event('response.output_item.added', { output_index: index, item }));
    if (kind === 'message') {
      output.push(
        this.event('response.content_part.added', {
          item_id: item.id,
          output_index: index,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }),
      );
    } else if (kind === 'reasoning') {
      output.push(
        this.event('response.reasoning_summary_part.added', {
          item_id: item.id,
          output_index: index,
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        }),
      );
    }
  }

  private closeItem(output: string[]): void {
    if (!this.current) return;
    const { kind, index, item, text } = this.current;
    if (kind === 'message') {
      output.push(
        this.event('response.output_text.done', {
          item_id: item.id,
          output_index: index,
          content_index: 0,
          text,
          logprobs: [],
        }),
        this.event('response.content_part.done', {
          item_id: item.id,
          output_index: index,
          content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        }),
      );
      item.content = [{ type: 'output_text', text, annotations: [] }];
    } else if (kind === 'function_call') {
      output.push(
        this.event('response.function_call_arguments.done', {
          item_id: item.id,
          output_index: index,
          arguments: text,
        }),
      );
      item.arguments = text;
    } else {
      output.push(
        this.event('response.reasoning_summary_text.done', {
          item_id: item.id,
          output_index: index,
          summary_index: 0,
          text,
        }),
        this.event('response.reasoning_summary_part.done', {
          item_id: item.id,
          output_index: index,
          summary_index: 0,
          part: { type: 'summary_text', text },
        }),
      );
      item.summary = [{ type: 'summary_text', text }];
    }
    item.status = 'completed';
    output.push(this.event('response.output_item.done', { output_index: index, item }));
    this.completedItems.push(item);
    this.current = null;
  }

  private failedEvent(code: string, message: string): string {
    return this.event('response.failed', {
      response: {
        ...this.baseResponse('failed'),
        error: { code, message },
      },
    });
  }

  private ensureStart(output: string[]): void {
    if (this.started) return;
    this.started = true;
    output.push(
      this.event('response.created', { response: this.baseResponse('in_progress') }),
      this.event('response.in_progress', { response: this.baseResponse('in_progress') }),
    );
  }
}

export { CommandCodeResponsesTranslator };
