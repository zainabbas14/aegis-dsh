#!/usr/bin/env node
// Minimal OpenAI-compatible mock (chat/completions, streaming + non-streaming).
// Turn 1 (tools offered, no tool result yet): asks to call $MOCK_TOOL (default `aegis_ping`) with $MOCK_ARGS.
// Turn 2 (a tool result is present): answers with the tool output.
// Requests without tools (e.g. session-title generation) get a short text reply.
// Every request body is appended to $MOCK_LOG (JSONL) so tests can assert on it.
import http from 'node:http'
import { appendFileSync } from 'node:fs'

const port = Number(process.env.MOCK_PORT ?? 18080)
const host = process.env.MOCK_HOST ?? '127.0.0.1'
const log = process.env.MOCK_LOG ?? './mock-requests.jsonl'

function reply(body) {
  const msgs = body.messages ?? []
  const tool = process.env.MOCK_TOOL ?? 'aegis_ping'
  const toolArgs = process.env.MOCK_ARGS ?? JSON.stringify({ message: 'hello from mock' })
  const hasTools = Array.isArray(body.tools) && body.tools.some(t => t.function?.name === tool)
  const toolMsg = msgs.findLast?.(m => m.role === 'tool')
  if (toolMsg) {
    const text = typeof toolMsg.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg.content)
    return { kind: 'text', text: `PING_RESULT: ${text}` }
  }
  if (hasTools) {
    return { kind: 'tool', name: tool, args: toolArgs }
  }
  return { kind: 'text', text: 'Mock title' }
}

function chunk(model, delta, finish = null) {
  return `data: ${JSON.stringify({ id: 'mock-1', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
  }
  let raw = ''
  req.on('data', d => { raw += d })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    appendFileSync(log, JSON.stringify(body) + '\n')
    const r = reply(body)
    const model = body.model ?? 'mock-model'
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (r.kind === 'tool') {
        res.write(chunk(model, { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: r.name, arguments: r.args } }] }))
        res.write(chunk(model, {}, 'tool_calls'))
      } else {
        res.write(chunk(model, { role: 'assistant', content: r.text }))
        res.write(chunk(model, {}, 'stop'))
      }
      res.write(`data: ${JSON.stringify({ id: 'mock-1', object: 'chat.completion.chunk', created: 0, model, choices: [], usage })}\n\n`)
      return res.end('data: [DONE]\n\n')
    }
    const message = r.kind === 'tool'
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: r.name, arguments: r.args } }] }
      : { role: 'assistant', content: r.text }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'mock-1', object: 'chat.completion', created: 0, model, choices: [{ index: 0, message, finish_reason: r.kind === 'tool' ? 'tool_calls' : 'stop' }], usage }))
  })
}).listen(port, host, () => console.error(`mock-llm listening on ${host}:${port}`))
