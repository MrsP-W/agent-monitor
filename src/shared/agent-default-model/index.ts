import z from '../schemastery/index.ts'

export const Config = z.object({
  provider: z.string().required().volatile(),
  model: z.string().required().volatile(),
  reasoningEffort: z.string().volatile(),
})
