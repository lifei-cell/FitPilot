import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

type Weight = number | null | undefined;
export type StrengthProgressPoint = { date: string; maxWeight?: Weight; estimated1rm?: Weight };
export type StrengthTrendRange = 30 | 90 | "all";

const ranges = [
  { value: 30, label: "近 30 天" },
  { value: 90, label: "近 90 天" },
  { value: "all", label: "全部" },
] as const;
const signedKg = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
  useGrouping: false,
});

function calendarDate(today: Date, daysAgo: number) {
  return new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo)).toISOString().slice(0, 10);
}

function formatWeight(weight: Weight) {
  return weight == null ? "—" : `${weight} kg`;
}

function formatChange(first: Weight, last: Weight) {
  return first == null || last == null ? "暂无数据" : `${signedKg.format(last - first)} kg`;
}

export function ExerciseStrengthTrend({ records, range, onRangeChange }: {
  records: StrengthProgressPoint[];
  range: StrengthTrendRange;
  onRangeChange: (range: StrengthTrendRange) => void;
}) {
  if (!records.length) return <p role="status">暂无可绘制的数据，完成并记录该动作的正式组后即可查看。</p>;

  const today = new Date();
  const end = calendarDate(today, 0);
  const start = range === "all" ? undefined : calendarDate(today, range - 1);
  const inRange = start ? records.filter(({ date }) => date >= start && date <= end) : records;
  const points = inRange.filter(({ maxWeight, estimated1rm }) => maxWeight != null || estimated1rm != null);
  // The analytics endpoint returns one point per training day, ordered by date.
  const first = points[0];
  const last = points.at(-1);

  return (
    <>
      <div className="exercise-progress-ranges" role="group" aria-label="力量趋势时间范围">
        {ranges.map(({ value, label }) => (
          <button key={value} type="button" className="secondary-button" aria-pressed={range === value}
            onClick={() => onRangeChange(value)}>{label}</button>
        ))}
      </div>
      {last ? (
        <>
          <p className="subtle exercise-progress-reading">{last.date} · 最大重量 {formatWeight(last.maxWeight)} · 预估 1RM {formatWeight(last.estimated1rm)}</p>
          {first.date !== last.date ? (
            <p className="exercise-progress-reading">
              {first.date} 至 {last.date} · 最大重量变化 {formatChange(first.maxWeight, last.maxWeight)} · 预估 1RM 变化 {formatChange(first.estimated1rm, last.estimated1rm)}
            </p>
          ) : <p className="subtle exercise-progress-reading">此范围只有一个训练日有重量数据，暂时无法比较变化。</p>}
          <StrengthChart points={points} />
        </>
      ) : <p role="status">{inRange.length ? "此范围有训练记录，暂无负重数据。" : "此范围暂无训练记录，可切换到更长的范围。"}</p>}
    </>
  );
}

function StrengthChart({ points }: { points: StrengthProgressPoint[] }) {
  return (
    <div className="chart-box">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points}>
          <CartesianGrid stroke="#252b29" vertical={false} />
          <XAxis dataKey="date" tickFormatter={(date) => String(date).slice(5, 10)} stroke="#69736e" />
          <YAxis stroke="#69736e" />
          <Tooltip contentStyle={{ background: "#111515", border: "1px solid #303633" }} />
          <Legend />
          <Line type="monotone" dataKey="estimated1rm" name="预估 1RM" unit=" kg"
            stroke="#c9ff3d" strokeWidth={2} dot={{ fill: "#c9ff3d" }} />
          <Line type="monotone" dataKey="maxWeight" name="最大重量" unit=" kg"
            stroke="#7b8781" strokeWidth={2} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
