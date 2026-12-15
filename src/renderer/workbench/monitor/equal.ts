/**
 * Compare the enumerable fields of two immutable monitor views.
 * @param left - previous immutable monitor view.
 * @param right - candidate with the same view type.
 * @returns whether fields match, comparing nested views by identity.
 */
export function equalFields<T extends object>(left: T, right: T): boolean {
  if (left === right) return true
  const keys = Object.keys(left) as (keyof T)[]
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key])
}
