import type {
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ComponentType } from "react";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { LiveUsageSupported, SubagentUsage } from "../shared/rpc.ts";
import { fmtClock, fmtCost, fmtDur, fmtHit, fmtRate, fmtSec, fmtTokens, pillLabel, subagentSummary, tokenUsageLabel } from "./format.ts";
import { useLiveUsage, useSubagentUsage } from "./use-live-usage.ts";
import { EMPTY_CLOCK } from "./turn-clock.ts";
import { useTurnClock, type LiveTurnClock } from "./use-turn-clock.ts";

function hitColor(theme: PluginTheme, hit: number | null): string {
  if (hit === null) return theme.colors.foregroundMuted;
  if (hit < 50) return theme.colors.statusDanger;
  if (hit < 90) return theme.colors.statusWarning;
  return theme.colors.foreground;
}

/**
 * Icon component for one agent's pill. Polling lives here because Paseo mounts
 * pill icons only for visible agents, which is exactly when polling is wanted.
 */
export function createPillIcon(
  getHandle: () => PluginButtonRegistration | null,
  agentId: string,
): ComponentType<PluginButtonIconProps> {
  return function LiveUsagePillIcon(props: PluginButtonIconProps) {
    const { data } = useLiveUsage(agentId);
    // Acquires the shared per-agent timeline clock while this pill is mounted.
    useTurnClock(agentId);
    useEffect(() => {
      getHandle()?.update({ label: pillLabel(data) });
    }, [data]);
    const active = data?.supported === true && data.inFlight;
    return <Icon name={active ? "Activity" : "Gauge"} size={props.size} color={props.color} />;
  };
}

function Row({
  label,
  value,
  color,
  theme,
}: {
  label: string;
  value: string;
  color?: string;
  theme: PluginTheme;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "flex-start",
        gap: 24,
        paddingVertical: 2,
      }}
    >
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
          flexShrink: 0,
        }}
      >
        {label}
      </Text>
      <Text
        style={{
          color: color ?? theme.colors.foreground,
          fontSize: 12,
          lineHeight: 18,
          textAlign: "right",
          flexShrink: 1,
        }}
      >
        {value}
      </Text>
    </View>
  );
}

function phaseLine(
  waitMs: number | null,
  thinkMs: number | null,
  outMs: number | null,
  toolMs: number,
  format: (ms: number) => string,
): string {
  // null = that phase was never observed (the turn start or the phase itself
  // happened before the subscription attached): show `–`, never a 0 it did not
  // measure.
  const shown = (ms: number | null) => (ms === null ? "–" : format(ms));
  return `等待 ${shown(waitMs)} · 思考 ${shown(thinkMs)} · 输出 ${shown(outMs)} · 工具 ${format(
    toolMs,
  )}`;
}

/**
 * Mirrors the pi statusline's metric set: 行1 (context / cost / hit rate / last
 * request clock), 行2 (decode + this turn's wait/think/out/tool, live), 行3
 * (thread totals). Token buckets are computed in the daemon but not shown.
 *
 * For dsh the speed rows are dsh's OWN accounting (`dsh-tui` 的会话统计): 输出速度
 * divides output by the decode window only — the first-token wait and tool
 * execution are in neither the numerator nor the denominator.
 */
function Details({
  data,
  theme,
  clock,
}: {
  data: LiveUsageSupported;
  theme: PluginTheme;
  clock: LiveTurnClock;
}) {
  const last = data.last;
  const rows: Array<{ label: string; value: string; color?: string }> = [];

  // Codex exposes per-turn first-token latency. The per-call wait is inferred
  // from the recorded intervals, so distinguish it from a measured sample.
  const fileRate = fmtRate(last);
  const speed = data.speed;
  const waitPrefix = data.source === "codex-session" ? "≈" : "";
  const cost = data.cost ? fmtCost(data.cost.value, data.cost.currency) : null;
  const hit = last && last.hitPct !== null ? `${last.hitPct.toFixed(1)}%` : null;

  // This turn goes FIRST: it is what the user is watching right now. Every value
  // is wall clock measured from the timeline stream.
  const hasLiveTurn =
    clock.running ||
    (clock.waitMs ?? 0) + (clock.thinkMs ?? 0) + (clock.outMs ?? 0) + clock.toolMs > 0;
  if (hasLiveTurn) {
    rows.push({
      label: "本轮",
      value: phaseLine(clock.waitMs, clock.thinkMs, clock.outMs, clock.toolMs, fmtSec),
    });
  }

  // The pill's numbers, spelled out: the newest call the store sampled. pi's
  // statusline stamps every call, so this is the same rate the label shows.
  const latest = speed?.latest ?? null;
  if (latest != null) {
    const bits: string[] = [];
    const latestRate = fmtRate(latest);
    if (latestRate) bits.push(latestRate);
    if (latest.ttftMs != null) bits.push(`首字 ${fmtSec(latest.ttftMs)}`);
    bits.push(`输出 ${fmtTokens(latest.output)} tok`);
    if (latest.at !== null) bits.push(fmtClock(latest.at));
    rows.push({ label: "最近", value: bits.join(" · ") });
  }

  // OpenCode can retain token totals after the individual messages are gone.
  const missingTiming = data.source === "opencode-db" && speed?.samples === 0 && speed.modelMs === 0;
  if (missingTiming && (data.totals || last)) {
    rows.push({ label: "速度", value: "缺少调用计时" });
  } else if (speed != null) {
    const rates: string[] = [];
    const turnRate = fmtRate(data.turnSpeed);
    const sessionRate = fmtRate(speed);
    const dualRates = speed.requestTokensPerSecond !== undefined;
    if (dualRates) {
      if (turnRate) rows.push({ label: "本轮速度", value: turnRate });
      if (sessionRate) rates.push(sessionRate);
    } else {
      if (turnRate) rates.push(`本轮输出 ${turnRate}`);
      if (sessionRate) rates.push(`总输出 ${sessionRate}`);
    }
    if (speed.ttftAvgMs != null) rates.push(`首字均 ${waitPrefix}${fmtSec(speed.ttftAvgMs)}`);
    if (rates.length > 0) rows.push({ label: dualRates ? "会话速度" : "速度", value: rates.join(" · ") });
  } else if (fileRate !== null) {
    rows.push({ label: "速度", value: fileRate });
  }

  // Durations: the total first, then only the parts the store measured.
  if (speed && data.source === "opencode-db" && speed.modelMs > speed.ttftMs + speed.decodeMs) {
    // Some requests lack a first-token timestamp, so only their total is known.
    rows.push({
      label: "耗时",
      value: `总 ${fmtDur(speed.modelMs + speed.toolMs)} = 模型 ${fmtDur(speed.modelMs)} + 工具 ${fmtDur(speed.toolMs)}`,
    });
  } else if (speed != null && !missingTiming) {
    const totalMs = speed.modelMs + speed.toolMs + (speed.compactionMs ?? 0);
    const parts: string[] = [`等待首字 ${waitPrefix}${fmtDur(speed.ttftMs)}`];
    if (speed.thinkMs !== null && speed.outMs !== null) {
      parts.push(`思考 ${fmtDur(speed.thinkMs)}`, `输出 ${fmtDur(speed.outMs)}`);
    } else {
      // No reasoning records (devin, or a log predating them): keep the measured
      // generation window whole instead of splitting it into invented numbers.
      parts.push(`生成 ${fmtDur(speed.decodeMs)}`);
    }
    parts.push(`工具 ${fmtDur(speed.toolMs)}`);
    if (speed.compactionMs) parts.push(`压缩 ${fmtDur(speed.compactionMs)}`);
    rows.push({ label: "耗时", value: `总 ${fmtDur(totalMs)} = ${parts.join(" + ")}` });
  } else if (data.timing && data.timing.totalMs > 0) {
    // No per-token timing, but the store still measured these walls and they add
    // up to the total exactly (request + other + tool). `其它` is real time the
    // adapter could not attribute to a model call or a tool (codex has this);
    // leaving it out would print an equation that does not hold.
    const timing = data.timing;
    const parts = [`模型 ${fmtDur(timing.requestMs)}`, `工具 ${fmtDur(timing.toolMs)}`];
    if (timing.otherMs > 0) parts.push(`其它 ${fmtDur(timing.otherMs)}`);
    rows.push({ label: "耗时", value: `总 ${fmtDur(timing.totalMs)} = ${parts.join(" + ")}` });
  }

  // Usage row: rounds/steps only exist where the store counts them.
  const usage: string[] = [];
  const turns = speed != null && speed.turns > 0 ? speed.turns : data.totals?.turns;
  const steps = speed != null && speed.turns > 0 ? speed.steps : data.totals?.steps;
  if (turns != null || steps != null) usage.push(`${turns ?? 0} 轮 ${steps ?? "?"} 步`);
  const tokens = tokenUsageLabel(data);
  if (tokens) usage.push(`${data.totals ? "累计" : "最近"} ${tokens}`);
  if (hit !== null) usage.push(`命中 ${hit}`);
  if (cost !== null) usage.push(cost);
  if (last) usage.push(`结束 ${fmtClock(last.endedAt)}`);
  if (usage.length > 0) {
    rows.push({ label: "用量", value: usage.join(" · "), color: hitColor(theme, last?.hitPct ?? null) });
  }

  return (
    <View style={{ gap: 10 }}>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 16,
          fontWeight: "600",
          lineHeight: 22,
          marginBottom: 2,
        }}
      >
        {data.provider} 实时用量
      </Text>
      {rows.map((row) => (
        <Row key={row.label} label={row.label} value={row.value} color={row.color} theme={theme} />
      ))}
    </View>
  );
}

function SubagentRow({ entry, theme, open }: {
  entry: SubagentUsage;
  theme: PluginTheme;
  open: () => void;
}) {
  const { name, provider, usage } = entry;
  const label = usage && pillLabel(usage);
  return (
    <Pressable
      disabled={!usage}
      accessibilityRole="button"
      accessibilityLabel={`查看 ${name} 用量`}
      onPress={open}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {name}
          <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}> · {provider}</Text>
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
          {label && label !== "–" ? label : "暂无用量"}
        </Text>
      </View>
      {usage && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 18 }}>›</Text>}
    </Pressable>
  );
}

export function UsageDetails(props: PluginButtonContentProps) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const { data } = useLiveUsage(agentId);
  const children = useSubagentUsage(agentId);
  const clock = useTurnClock(agentId);
  const [selected, setSelected] = useState<string | null>(null);
  if (!agentId) return null;
  const theme = props.theme;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const entries = children.data?.entries ?? [];
  const partial = children.isError || children.data?.partial === true;
  const child = entries.find(entry => entry.id === selected);
  const summary = data && entries.length ? subagentSummary(entries, data, partial) : null;
  return (
    <ScrollView
      key={child?.id ?? "parent"}
      style={{ minWidth: 280, maxWidth: 560, maxHeight: 400 }}
      contentContainerStyle={{ gap: 10, paddingHorizontal: 12, paddingVertical: 12 }}
    >
      {child?.usage ? (
        <>
          <Pressable accessibilityRole="button" onPress={() => setSelected(null)} style={{ paddingVertical: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>‹ 返回主会话</Text>
          </Pressable>
          <Text style={muted}>{child.name}</Text>
          <Details data={child.usage} theme={theme} clock={EMPTY_CLOCK} />
        </>
      ) : (
        <>
          {data?.supported ? (
            <Details data={data} theme={theme} clock={clock} />
          ) : (
            <Text style={muted}>{data?.reason ?? "读取中…"}</Text>
          )}
          {summary && (
            <View style={{ gap: 6 }}>
              <Row label={`子代理（${entries.length}）`} value={summary.subtotal} theme={theme} />
              {summary.combined && <Row label="主会话与子代理合计" value={summary.combined} theme={theme} />}
              {entries.map(entry => (
                <SubagentRow key={entry.id} entry={entry} theme={theme} open={() => setSelected(entry.id)} />
              ))}
            </View>
          )}
          {partial && <Text style={muted}>部分子代理信息暂时无法读取</Text>}
        </>
      )}
    </ScrollView>
  );
}
