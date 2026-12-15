/** Vision patch edge in pixels. */
const PATCH_SIZE = 14

/** Per-axis patch-to-token downsampling ratio. */
const DOWNSAMPLE_RATIO = 3

/** Total-pixel floor; smaller images are scaled up before grid projection. */
const MIN_PIXELS = 544 * 544

/** Pixels covered by one token cell along either axis. */
const CELL_SIZE = PATCH_SIZE * DOWNSAMPLE_RATIO
