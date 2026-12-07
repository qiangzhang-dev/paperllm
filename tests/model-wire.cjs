'use strict';

// Parse the *outgoing wire protocol* as a synthetic provider would. This does
// not import the app's parsing, retrieval, or answer generation code.
function readTurn(body, responses) {
  const items = responses
    ? (Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input }])
    : body.messages;
  const content = items.find(m => m?.role === 'user')?.content;
  const userText = Array.isArray(content)
    ? content.filter(p => ['input_text', 'text'].includes(p?.type)).map(p => p.text).join('')
    : content;
  const outputs = items.filter(m => responses ? m?.type === 'function_call_output' : m?.role === 'tool')
    .map(m => ({ id: responses ? m.call_id : m.tool_call_id, value: JSON.parse(responses ? m.output : m.content) }));
  return { userText, outputs };
}

function toolCall(responses, id, name, args) {
  const fn = { name, arguments: JSON.stringify(args) };
  if (responses) return { object: 'response', status: 'completed', output: [
    { type: 'function_call', id: 'fc_' + id, call_id: id, status: 'completed', ...fn },
  ] };
  return { object: 'chat.completion', choices: [{ index: 0, finish_reason: 'tool_calls', message: {
    role: 'assistant', content: null, tool_calls: [{ type: 'function', id, function: fn }],
  } }] };
}

function finalText(responses, content) {
  return responses
    ? { object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: content }] }] }
    : { object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] };
}

module.exports = { readTurn, toolCall, finalText };
