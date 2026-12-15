import { resolveAdapterOptions, type Options } from './llm-deepseek/config.ts'
import { resolveProfiles, type PiAiProviderProfile } from './llm-pi-ai/config.ts'
import { getSupportedThinkingLevels } from './llm-pi-ai/models.ts'

export function modelEfforts(route: string, config: Record<string, unknown>): Record<string, string[]> {
  if (route === 'deepseek-official') {
    const levels = config.thinking === 'disabled' ? ['off'] : ['off', 'low', 'high', 'max']
    return Object.fromEntries(resolveAdapterOptions(config as Options).models.map(model => [model.id, levels]))
  }
  const models = resolveProfiles({ [route]: config as PiAiProviderProfile }).get(route)?.piProvider?.getModels() ?? []
  return Object.fromEntries(models.map(model => [model.id, getSupportedThinkingLevels(model)]))
}
