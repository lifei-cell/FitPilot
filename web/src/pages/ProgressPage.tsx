import { useQuery } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "../api/client";
import { PageHeader, Panel, SectionTitle } from "../components/PageParts";
import { ExerciseProgressPanel } from "../features/progress/ExerciseProgressPanel";

type WeightPoint = {
  recordedAt: string;
  weightKg: number;
  bodyFatPercentage?: number;
  muscleMassKg?: number;
};
export function ProgressPage() {
  const weight = useQuery({
    queryKey: ["weight-trend"],
    queryFn: () => api<WeightPoint[]>("/analytics/body-weight"),
  });
  return (
    <main className="page">
      <PageHeader
        eyebrow="PROGRESS, PROVEN"
        title="进度分析"
        description="把主观感受变成可复盘的趋势。"
      />
      <div className="chart-grid">
        <ExerciseProgressPanel />
        <Panel>
          <SectionTitle title="体重趋势" detail="最近记录" />
          <div className="chart-box">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={weight.data ?? []}>
                <defs>
                  <linearGradient id="weight" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#c9ff3d" stopOpacity={0.35} />
                    <stop offset="1" stopColor="#c9ff3d" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="#252b29" vertical={false} />
                <XAxis
                  dataKey="recordedAt"
                  tickFormatter={(v) => String(v).slice(5, 10)}
                  stroke="#69736e"
                />
                <YAxis stroke="#69736e" />
                <Tooltip
                  contentStyle={{
                    background: "#111515",
                    border: "1px solid #303633",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="weightKg"
                  stroke="#c9ff3d"
                  fill="url(#weight)"
                  strokeWidth={2}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </div>
    </main>
  );
}
