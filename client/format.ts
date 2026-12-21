import type { LiveUsageResult, LiveUsageStep, LiveUsageSupported, LiveUsageTotals, SubagentUsage } from "../shared/rpc.ts";

export function fmtTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${Math.round(value)}`;
}

/** Cache reads/writes are separate from fresh input. Output already includes reasoning. */
function tokenCount(source: LiveUsageTotals): number {
  return source.input + source.cacheRead + source.cacheWrite + source.output;
}

export function tokenUsageLabel(data: LiveUsageSupported): string | null {
  const source = data.totals ?? data.last;
  if (!source) return null;
  const tokens = tokenCount(source);
  return tokens > 0 ? `${fmtTokens(tokens)} tok` : null;
}

export function subagentSummary(entries: SubagentUsage[], parent: LiveUsageResult, partial: boolean) {
  let tokens = 0;
  let counted = 0;
  let turns = 0;
  let steps = 0;
  let measured = 0;
  for (const { usage } of entries) {
    // A last-call fallback is useful in the individual row but is not a total.
    if (!usage?.totals) continue;
    const value = tokenCount(usage.totals);
    if (value > 0) {
      tokens += value;
      counted++;
    }
    const counts = usage.speed?.turns ? usage.speed : usage.totals;
    if (counts.turns != null && counts.steps != null) {
      turns += counts.turns;
      steps += counts.steps;
      measured++;
    }
  }
  const bits: string[] = [];
  if (measured === entries.length) bits.push(`${turns} 轮 ${steps} 步`);
  if (counted < entries.length) bits.push(`已统计 ${counted}/${entries.length} 个`);
  if (counted) bits.push(`${fmtTokens(tokens)} tok`);
  // Some other providers (notably Droid) already report inclusive usage.
  const parentTotals = parent.supported &&
    ["codex-session", "claude-session", "opencode-db", "agy-db"].includes(parent.source)
    ? parent.totals : null;
  return {
    subtotal: bits.join(" · "),
    combined: !partial && counted === entries.length && parentTotals && tokenCount(parentTotals) > 0
      ? `${fmtTokens(tokenCount(parentTotals) + tokens)} tok` : null,
  };
}

/** Keeps the pill label from ever widening: 4 digits max, k above 1000. */
export function fmtTps(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return value >= 100 ? `${Math.round(value)}` : value.toFixed(1);
}

export function fmtRate(
  rate: Pick<LiveUsageStep, "tokensPerSecond" | "requestTokensPerSecond" | "rateIncludesWait"> | null | undefined,
  compact = false,
): string | null {
  if (!rate) return null;
  const { tokensPerSecond: tps, requestTokensPerSecond: request } = rate;
  const primary = tps != null && tps > 0 && Number.isFinite(tps) ? fmtTps(tps) : null;
  if (request === undefined) {
    return primary && `${primary} t/s${rate.rateIncludesWait ? "（含等待）" : ""}`;
  }
  // Keep both numbers from the same call, turn or session, even when one is missing.
  const parts: string[] = [];
  if (primary) parts.push(`流式 ${primary}`);
  if (request != null && request > 0 && Number.isFinite(request)) {
    parts.push(`含等待 ${fmtTps(request)}`);
  }
  if (!parts.length) return null;
  return compact ? `${parts.join(" · ")} t/s` : parts.map(part => `${part} t/s`).join(" · ");
}

/**
 * Durations in the pill: one decimal below ten seconds, whole seconds above.
 * Same shape as `fmtSec` but never wider than `14s`.
 */
export function fmtTtft(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`;
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  return `${Math.round(value / 60_000)}m`;
}

/**
 * Label inside the composer pill, one line, mirroring the dsh status bar:
 *
 *   `4 轮 49 步 · 124 t/s · 6.3M tok · 命中 98% · 20% ctx`
 *
 * The speed is the newest measured rate, in this order:
 *   - dsh reports the open turn (`turnSpeed`);
 *   - pi reports the last sampled call (`speed.latest`), whose denominator is the
 *     decode window — the session file's per-request wall clock includes the
 *     first-token wait and would show 7 t/s for a call that decoded at 140;
 *   - OpenCode flags request throughput when the stream is too short to time;
 *   - missing call rates fall through to the session-wide rate;
 *   - providers without any decode split have one wall clock per call (`last`).
 * Missing fields are omitted rather than invented; totals fall back to `last`
 * only when the store keeps no session totals.
 */
export function pillLabel(data: LiveUsageResult | undefined): string {
  if (!data) return "…";
  if (!data.supported) return "–";
  const parts: string[] = [];
  const speed = data.speed ?? null;
  const totals = data.totals ?? null;
  const last = data.last ?? null;

  const turns = speed !== null && speed.turns > 0 ? speed.turns : totals?.turns;
  const steps = speed !== null && speed.turns > 0 ? speed.steps : totals?.steps;
  if (turns !== undefined || steps !== undefined) {
    parts.push(`${turns ?? 0} 轮 ${steps ?? "?"} 步`);
  }

  // Only measured rates ever reach the label.
  for (const candidate of [data.turnSpeed, speed?.latest, speed, last]) {
    const rate = fmtRate(candidate, true);
    if (rate) {
      parts.push(rate);
      break;
    }
  }

  const tokens = tokenUsageLabel(data);
  if (tokens) parts.push(tokens);

  const hit = last?.hitPct ?? totals?.hitPct ?? null;
  const hitText = fmtHit(hit);
  if (hitText !== null) parts.push(`命中 ${hitText}%`);

  if (data.context && data.context.window > 0) {
    parts.push(`${Math.round((data.context.used / data.context.window) * 100)}% ctx`);
  }

  if (parts.length === 0) {
    const ttft = data.speed?.latest?.ttftMs ?? null;
    if (ttft !== null && Number.isFinite(ttft) && ttft > 0) parts.push(`首字 ${fmtTtft(ttft)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "–";
}

export function fmtHit(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  // Never round up to a "100%" that was not measured: 99.8 keeps its decimal.
  if (value >= 99.95) return "99.9";
  if (value >= 99) return value.toFixed(1);
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

export function fmtMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–";
  return value < 1000 ? `${Math.round(value)}ms` : `${(value / 1000).toFixed(1)}s`;
}

export function fmtAge(value: number): string {
  if (value < 3_000) return "刚刚";
  if (value < 60_000) return `${Math.round(value / 1000)} 秒前`;
  if (value < 3_600_000) return `${Math.round(value / 60_000)} 分钟前`;
  return `${(value / 3_600_000).toFixed(1)} 小时前`;
}

/** Local HH:MM for "when did that call land". */
export function fmtClock(at: number | null | undefined): string {
  if (at === null || at === undefined || !Number.isFinite(at)) return "--:--";
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function fmtCost(value: number, currency: "USD" | "CNY"): string {
  const symbol = currency === "CNY" ? "¥" : "$";
  if (value < 0.01) return `${symbol}${value.toFixed(4)}`;
  if (value < 1) return `${symbol}${value.toFixed(3)}`;
  return `${symbol}${value.toFixed(2)}`;
}

export const SOURCE_LABELS: Record<string, string> = {
  "dsh-log": "dsh 会话日志",
  "pi-session": "pi 会话文件",
  "claude-session": "Claude 会话文件",
  "codex-session": "Codex 会话文件",
  "grok-session": "Grok 会话文件",
  "devin-db": "Devin CLI 会话",
  "droid-session": "droid 会话文件",
  "agy-db": "Antigravity 会话库",
  "opencode-db": "OpenCode 会话库",
  "paseo-usage": "Paseo lastUsage",
};

/** Row-2 style duration: 4.7s / 25s / 1m30s. */
export function fmtSec(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`;
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/** Row-3 style duration: 45s / 3.2m / 78m / 1.3h. */
export function fmtMin(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  const minutes = value / 60_000;
  if (minutes < 10) return `${minutes.toFixed(1)}m`;
  if (minutes < 1000) return `${Math.round(minutes)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

/**
 * Breakdown durations. Same scale as `fmtMin` but keeps one decimal below ten
 * seconds, so a 0.4s thinking span reads as "0.4s" instead of rounding to "0s".
 */
export function fmtDur(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`;
  return fmtMin(value);
}
