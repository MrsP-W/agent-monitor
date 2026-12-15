import type { Volatile } from '../cosmokit/volatile.ts'
import z from '../schemastery/index.ts'
import { deepSeekConfigFields } from '../llm-deepseek/config.ts'
import { modelListingConfigFields } from '../llm-deepseek/listing-config.ts'
import type { Config as ProtocolConfig } from '../llm-deepseek/config.ts'
import type { ModelListingConfig } from '../llm-deepseek/listing-config.ts'

/** Messages configuration with a per-request API-key reference. */
export interface Config extends ProtocolConfig, ModelListingConfig {
  /** Credential reference resolved per request; defaults to DEEPSEEK_API_KEY. */
  apiKeyEnv: Volatile<string>
}
export const Config = z.object({
  ...deepSeekConfigFields,
  ...modelListingConfigFields,
  apiKeyEnv: z.string().role('credential-ref').default('DEEPSEEK_API_KEY').volatile(),
})
