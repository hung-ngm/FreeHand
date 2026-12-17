import { type Dict, field } from "./runtime/pycompat.ts"

export const INPUT_MAX = 20_000_000
export const IMAGES_MAX = 8
export const OUTPUT_MAX = 4_000_000
export const OUTPUT_MIN = 1024

export const budget = (cfg: Dict): number => {
  const limit = field(cfg, "image_max_bytes")
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, OUTPUT_MAX) : OUTPUT_MAX
}
