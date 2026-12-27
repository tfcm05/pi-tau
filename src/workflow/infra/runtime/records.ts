/** 判定低信任输入是否为普通对象；不是普通对象时返回 undefined，不回退成空对象。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function lastMatching<T>(rows: readonly T[], matches: (row: T) => boolean): T | undefined {
  for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!)) return rows[i];
  return undefined;
}
