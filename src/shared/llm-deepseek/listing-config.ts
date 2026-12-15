import type { Volatile } from '../cosmokit/volatile.ts'
import z from '../schemastery/index.ts'
import { MAX_TIMER_DELAY_MS } from '../timeout/index.ts'

/** Default deadline of one model-listing request and of a first-use wait. */
export const DEFAULT_MODELS_TIMEOUT_MS = 5_000
/** Default interval between automatic listing refreshes after first use. */
export const DEFAULT_MODELS_MAX_AGE_MS = 600_000

/** Listing fields of a route Config. */
export interface ModelListingConfig {
  /** Deadline of one listing request, which also bounds a first-use wait (default five seconds). */
  modelsTimeoutMs: Volatile<number>
  /**
   * Listing refresh interval after first use; failures retry at the same interval (default ten minutes).
   * Zero refreshes on each access and disables automatic refresh.
   */
  modelsMaxAgeMs: Volatile<number>
}

/** Schemas of the {@link ModelListingConfig} fields. */
export const modelListingConfigFields = {
  modelsTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_MODELS_TIMEOUT_MS).volatile(),
  modelsMaxAgeMs: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MODELS_MAX_AGE_MS).volatile(),
}
