/** 导航器文本输入清洗。 */

export function graphemes(text: string): string[] {
  const Segmenter = Intl.Segmenter;
  return Segmenter ? [...new Segmenter().segment(text)].map((entry) => entry.segment) : Array.from(text);
}

/** 移除非终端的控制序列，同时保留普通粘贴文本。 */
export function safeInputText(data: string): string {
  let out = "";
  let index = 0;
  while (index < data.length) {
    if (data.charCodeAt(index) === 0x1b) {
      const next = data[index + 1];
      if (next === "[") {
        // CSI：一直消费到其末尾字节（0x40–0x7e）。
        index += 2;
        while (index < data.length) {
          const code = data.charCodeAt(index++);
          if (code >= 0x40 && code <= 0x7e) break;
        }
        continue;
      }
      if (next === "]") {
        // OSC：消费整条命令（含参数）直到 BEL 或 ST 终结符。
        // 未终结的 OSC 直接丢弃到末尾，而不是把标题/参数泄漏进用户的
        // 过滤器或重命名输入。
        index += 2;
        while (index < data.length) {
          if (data.charCodeAt(index) === 0x07) {
            index++;
            break;
          }
          if (data.charCodeAt(index) === 0x1b && data[index + 1] === "\\") {
            index += 2;
            break;
          }
          index++;
        }
        continue;
      }
      // 丢弃裸 ESC 与 ST 终结符；两者都不是用户文本。
      index += next === "\\" ? 2 : 1;
      continue;
    }

    const codePoint = data.codePointAt(index) ?? 0;
    const char = String.fromCodePoint(codePoint);
    if (codePoint === 0x7f || codePoint < 0x20 || (codePoint >= 0x80 && codePoint <= 0x9f)) {
      index += char.length;
      continue;
    }
    if (/\p{Cf}/u.test(char)) {
      index += char.length;
      continue;
    }
    out += char;
    index += char.length;
  }
  return out;
}
