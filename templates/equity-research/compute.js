/** @type {Record<string, string>} */
const VERDICT_FALLBACK = {
  pending: "待兑现",
  beat: "超预期",
  inline: "符合预期",
  miss: "低于预期",
};

/** @type {Record<string, import("../perga-template.d.ts").EditorialTone>} */
const VERDICT_TONE = {
  pending: "neutral",
  beat: "good",
  inline: "accent",
  miss: "bad",
};

/**
 * @param {Record<string, any>} data
 * @param {Readonly<Record<string, any>>} inputs
 * @param {Readonly<Record<string, any>>} refs
 */
function valuationAxis(data, inputs, refs) {
  const v = data.valuation || { unit: "$", targets: [] };
  const live = refs.quote;
  let currentPrice = v.currentPrice;
  let currentLabel = v.currentLabel || "现价";
  if (typeof live?.last === "number" && Number.isFinite(live.last)) {
    currentPrice = live.last;
    const date = typeof live.tradeDate === "string" && live.tradeDate ? live.tradeDate : live.asOf;
    if (typeof live.label === "string" && live.label) currentLabel = live.label;
    else if (typeof date === "string" && date) currentLabel = `${currentLabel} (${date})`;
  }
  /** @type {any[]} */
  const targets = Array.isArray(v.targets) ? v.targets : [];
  return {
    ticker: inputs.ticker || data.ticker || null,
    unit: v.unit || "$",
    current: typeof currentPrice === "number" ? {
      value: currentPrice,
      display: `${v.unit || "$"}${Number(currentPrice).toFixed(2)}`,
      label: currentLabel,
    } : null,
    points: targets.map((pt) => ({
      value: pt.price,
      display: `${v.unit || "$"}${pt.price}`,
      emphasis: Boolean(pt.emphasis),
      note: pt.assumption ?? null,
      docRef: pt.docRef ?? null,
    })),
  };
}

/**
 * @param {Record<string, any>} data
 * @param {import("../perga-template.d.ts").KernelFactsSnapshot} kernel
 * @returns {import("../perga-template.d.ts").BuiltinListView}
 */
function eventChronicle(data, kernel) {
  const tasks = kernel?.tasks ?? {};
  const events = Array.isArray(data.events) ? data.events.slice() : [];
  events.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  return {
    items: events.map((e) => {
      const kTask = e.taskRef ? tasks[e.taskRef] : undefined;
      const effectiveStatus = kTask ? kTask.status : (e.status || (e.verdict === "pending" ? "pending" : "done"));
      /** @type {Array<{ label: string, expected: string, actual?: string, status: string }>} */
      const expects = Array.isArray(e.expects) ? e.expects : [];
      return {
        id: e.id,
        date: e.date ?? null,
        title: e.title,
        status: effectiveStatus,
        badge: e.verdictLabel || VERDICT_FALLBACK[e.verdict] || e.verdict || null,
        tone: VERDICT_TONE[e.verdict] ?? null,
        taskKey: e.taskRef ?? null,
        sessionId: kTask?.sessionId ?? null,
        meta: kTask?.model ?? e.assign ?? null,
        subtitle: e.triggerAt ?? null,
        summary: e.summary ?? null,
        table: expects.length === 0 ? null : {
          columns: [
            { key: "metric", label: "指标" },
            { key: "expected", label: "事前预期" },
            ...(expects.some((row) => row.actual) ? [{ key: "actual", label: "实际兑现" }] : []),
            { key: "status", label: "判定" },
          ],
          rows: expects.map((row) => ({
            metric: row.label,
            expected: row.expected,
            actual: row.actual ?? null,
            status: { text: VERDICT_FALLBACK[row.status] || row.status, tone: VERDICT_TONE[row.status] ?? "neutral" },
          })),
        },
      };
    }),
  };
}

/** @type {import("../perga-template.d.ts").TemplateComputeFn} */
export function compute(data, kernel, inputs, refs) {
  return { valuationAxis: valuationAxis(data, inputs, refs), eventChronicle: eventChronicle(data, kernel) };
}
