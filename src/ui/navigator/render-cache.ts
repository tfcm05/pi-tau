/** `/workflows` 导航器渲染缓存与浮层边框常量。 */

export class NavigatorTextRenderCache {
  private readonly entries = new Map<string, { lines: string[]; weight: number }>();
  private readonly resultJson = new WeakMap<object, string>();
  private weight = 0;

  get(key: string): string[] | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // 刷新插入顺序，让淘汰近似小型 LRU。
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.lines;
  }

  stringify(result: object): string {
    const cached = this.resultJson.get(result);
    if (cached !== undefined) return cached;
    let json: string;
    try {
      json = JSON.stringify(result, null, 2) ?? String(result);
    } catch {
      json = String(result);
    }
    this.resultJson.set(result, json);
    return json;
  }

  set(key: string, lines: string[], weight: number): string[] {
    const MAX_ENTRIES = 96;
    const MAX_WEIGHT = 4_000_000;
    if (weight > MAX_WEIGHT) return lines;
    const previous = this.entries.get(key);
    if (previous) this.weight -= previous.weight;
    this.entries.delete(key);
    this.entries.set(key, { lines, weight });
    this.weight += weight;
    while (this.entries.size > MAX_ENTRIES || this.weight > MAX_WEIGHT) {
      const oldest = this.entries.entries().next().value as [string, { lines: string[]; weight: number }] | undefined;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.weight -= oldest[1].weight;
    }
    return lines;
  }
}

// 浮层边框字符
export const BOX_BORDER_LEFT = "│ ";
export const BOX_BORDER_RIGHT = " │";
export const BOX_BORDER_OVERHEAD = BOX_BORDER_LEFT.length + BOX_BORDER_RIGHT.length;
