export function nextStep(id: string, input: object) {
  return { type: 'tool_use', name: 'mcp__ccd_turn__wrap_up', id, input }
}

export function nextStepResult(id: string, failed = false) {
  return { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed }] } }
}
