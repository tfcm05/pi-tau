/**
 * hostGate / maxCost 短标（纯展示；不进 callHash / 不改门闩）。
 */
export function formatGateCostSuffix(a: {
  hostGateSummary?: string;
  maxCost?: number;
}): string {
  let out = "";
  if (typeof a.hostGateSummary === "string" && a.hostGateSummary.length > 0) {
    out += ` · hostGate:${a.hostGateSummary}`;
  }
  if (typeof a.maxCost === "number" && Number.isFinite(a.maxCost)) {
    out += ` · maxCost:${a.maxCost}`;
  }
  return out;
}

export function formatGateCostDetailLines(a: {
  hostGateSummary?: string;
  maxCost?: number;
}): string[] {
  const lines: string[] = [];
  if (typeof a.hostGateSummary === "string" && a.hostGateSummary.length > 0) {
    lines.push(`宿主门：${a.hostGateSummary}`);
  }
  if (typeof a.maxCost === "number" && Number.isFinite(a.maxCost)) {
    lines.push(`单步上限：${a.maxCost}`);
  }
  return lines;
}
