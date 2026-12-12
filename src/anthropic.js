// Anthropic Messages API <-> OpenAI Chat Completions translation,
// so Claude Code can connect to LLMPool. Answers come from free models;
// responses always name the model that actually served the request.

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

export function anthropicToOpenAI(body) {
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const toolResults = blocks.filter((b) => b.type === 'tool_result');
    const toolUses = blocks.filter((b) => b.type === 'tool_use');
    const text = textOf(blocks);
    const images = blocks.filter((b) => b.type === 'image' && b.source?.data);

    if (msg.role === 'user' && toolResults.length) {
      for (const tr of toolResults) {
        messages.push({
          role: 'tool',
          tool_call_id: tr.tool_use_id,
          content: typeof tr.content === 'string' ? tr.content : textOf(tr.content),
        });
      }
      if (text) messages.push({ role: 'user', content: text });
      continue;
    }
    if (msg.role === 'assistant' && toolUses.length) {
      messages.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolUses.map((tu) => ({
          id: tu.id,
          type: 'function',
          function: { name: tu.name, arguments: JSON.stringify(tu.input ?? {}) },
        })),
      });
      continue;
    }
    if (images.length) {
      messages.push({
        role: msg.role,
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.source.media_type || 'image/png'};base64,${img.source.data}` },
          })),
        ],
      });
      continue;
    }
    messages.push({ role: msg.role, content: text });
  }

  const out = {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
  };
  if (body.stop_sequences?.length) out.stop = body.stop_sequences;
  if (body.tools?.length) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } },
    }));
  }
  if (body.tool_choice) {
    if (body.tool_choice.type === 'any') out.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool') out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    else out.tool_choice = 'auto';
  }
  return out;
}

const stopReason = (finish, hasTools) =>
  hasTools ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';

export function openAIToAnthropic(data, servedModel) {
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  // Some OpenAI-compatible providers return content as an array of parts.
  const text = typeof msg.content === 'string' ? msg.content : textOf(msg.content);
  if (text) content.push({ type: 'text', text });
  for (const call of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(call.function?.arguments || '{}'); } catch {}
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${Math.random().toString(36).slice(2, 12)}`,
      name: call.function?.name || '',
      input,
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: `msg_${(data.id || Math.random().toString(36).slice(2)).toString().replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: servedModel,
    content,
    stop_reason: stopReason(choice.finish_reason, (msg.tool_calls || []).length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: data.usage?.prompt_tokens || 0,
      output_tokens: data.usage?.completion_tokens || 0,
    },
  };
}

// Streaming translator: feed OpenAI chunks, emit Anthropic SSE events.
export class AnthropicStream {
  constructor(emit, servedModel) {
    this.emit = emit;
    this.model = servedModel;
    this.started = false;
    this.blockIndex = -1;
    this.openBlock = null; // {kind:'text'} | {kind:'tool', toolIndex}
    this.toolBlocks = new Map();
    this.finish = null;
    this.usage = { input_tokens: 0, output_tokens: 0 };
  }

  event(type, data) {
    this.emit(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.event('message_start', {
      message: {
        id: `msg_${Math.random().toString(36).slice(2, 14)}`,
        type: 'message', role: 'assistant', model: this.model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  closeBlock() {
    if (!this.openBlock) return;
    this.event('content_block_stop', { index: this.blockIndex });
    this.openBlock = null;
  }

  openTextBlock() {
    this.closeBlock();
    this.blockIndex += 1;
    this.openBlock = { kind: 'text' };
    this.event('content_block_start', {
      index: this.blockIndex,
      content_block: { type: 'text', text: '' },
    });
  }

  chunk(chunk) {
    // Name the model that actually served the stream, not the requested
    // alias, when the upstream chunk tells us before we have started.
    if (!this.started && chunk !== '[DONE]' && chunk.model) this.model = chunk.model;
    this.start();
    if (chunk === '[DONE]') return this.finishStream();
    if (chunk.usage) {
      this.usage = {
        input_tokens: chunk.usage.prompt_tokens || 0,
        output_tokens: chunk.usage.completion_tokens || 0,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) this.finish = choice.finish_reason;
    const delta = choice.delta || {};
    if (delta.content) {
      if (!this.openBlock || this.openBlock.kind !== 'text') this.openTextBlock();
      this.event('content_block_delta', {
        index: this.blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      });
    }
    for (const call of delta.tool_calls || []) {
      const key = call.index ?? 0;
      const isOpen = this.openBlock?.kind === 'tool' && this.openBlock.toolIndex === key;
      if (!isOpen) {
        // First sight of this tool call, or it resumed after a text block
        // closed it: (re)open a block, reusing its id/name when known.
        this.closeBlock();
        this.blockIndex += 1;
        const known = this.toolBlocks.get(key) || {};
        const meta = {
          index: this.blockIndex,
          id: call.id || known.id || `toolu_${Math.random().toString(36).slice(2, 12)}`,
          name: call.function?.name || known.name || '',
        };
        this.toolBlocks.set(key, meta);
        this.openBlock = { kind: 'tool', toolIndex: key };
        this.event('content_block_start', {
          index: this.blockIndex,
          content_block: { type: 'tool_use', id: meta.id, name: meta.name, input: {} },
        });
      }
      const args = call.function?.arguments;
      if (args) {
        this.event('content_block_delta', {
          index: this.toolBlocks.get(key).index,
          delta: { type: 'input_json_delta', partial_json: args },
        });
      }
    }
  }

  finishStream() {
    if (this.done) return;
    this.done = true;
    this.start();
    if (this.blockIndex === -1) this.openTextBlock();
    this.closeBlock();
    this.event('message_delta', {
      delta: { stop_reason: stopReason(this.finish, this.toolBlocks.size > 0), stop_sequence: null },
      usage: { output_tokens: this.usage.output_tokens },
    });
    this.event('message_stop', {});
  }
}
