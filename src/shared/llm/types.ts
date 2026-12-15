/** Merge-extensible provider model modality vocabulary. */
export interface ModelModalityMap {
  text: 'text'
  image: 'image'
}

/** Any declared provider model modality. */
export type ModelModality = ModelModalityMap[keyof ModelModalityMap]

/**
 * Whether a model accepts native system updates within conversation history.
 * `'in-history'` preserves later system messages as additions or explicit
 * supersession notices. Without it, the adapter uses its supported prompt or
 * reminder format. This capability does not select system-section admission.
 */
export type SystemPromptUpdate = 'in-history'

/**
 * How a model accepts native tool declarations that change mid-conversation.
 * `'addition-only'`: the model reads a `tool-addition` block in a later
 * developer message as activating a tool declared with `deferLoading`, so an
 * added tool follows the cached history instead of rewriting the declaration
 * list. `'in-history'`: the model additionally reads `tool-removal` blocks,
 * so a removed tool keeps its declaration and the removal follows the history.
 * Absent means every request declares the complete current tool list.
 */
export type ToolUpdate = 'in-history' | 'addition-only'
