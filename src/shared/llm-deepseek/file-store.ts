/** Resolved file-store policy from the plugin configuration. */
export interface DeepSeekFilePolicy {
  expiresAfterSeconds: number
  refreshMarginSeconds: number
  quotaCleanupBatch: number
  /** Maximum simultaneous file resolutions in one model request. */
  uploadConcurrency: number
  /** Per-image resolution deadline, including retry delays. */
  uploadTimeoutMs: number
  /** Additional attempts shared by rate-limit and quota recovery. */
  uploadMaxRetries: number
  /** Local delay after HTTP 429, in milliseconds. */
  uploadRetryDelayMs: number
}
