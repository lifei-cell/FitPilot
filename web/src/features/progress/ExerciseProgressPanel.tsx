import { skipToken, useQuery } from "@tanstack/react-query";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { accessTokenSubject, api, ApiError } from "../../api/client";
import type { Exercise, PageResult } from "../../api/types";
import { navigate } from "../../components/AppShell";
import { Panel } from "../../components/PageParts";
import { usePositiveIdParam } from "../../components/usePositiveIdParam";
import { exerciseProgressHref } from "./exerciseProgressLocation";
import "./exercise-progress.css";

type ProgressPoint = { date: string; maxWeight: number; estimated1rm: number };

export function ExerciseProgressPanel() {
  const selected = usePositiveIdParam("exercise");
  const owner = accessTokenSubject();
  const catalog = useQuery({
    queryKey: ["exercise-options", owner],
    queryFn: ({ signal }) => api<PageResult<Exercise>>("/exercises?size=30", { signal }),
    retry: false,
  });
  const options = catalog.data?.items ?? [];
  const exerciseId = selected === undefined ? options[0]?.id : selected;
  const outsideCatalog = typeof exerciseId === "number" && catalog.isFetched &&
    !options.some((option) => option.id === exerciseId);
  const exercise = useQuery({
    queryKey: ["progress-exercise", owner, exerciseId],
    queryFn: outsideCatalog ? ({ signal }) => api<Exercise>(`/exercises/${exerciseId}`, { signal }) : skipToken,
    retry: false,
  });
  const progress = useQuery({
    queryKey: ["strength-progress", owner, exerciseId],
    queryFn: typeof exerciseId === "number" ? ({ signal }) =>
      api<ProgressPoint[]>(`/analytics/exercises/${exerciseId}/progress`, { signal }) : skipToken,
    retry: false,
  });
  const points = progress.data ?? [];
  const last = points.at(-1);
  const unavailable = progress.error instanceof ApiError && progress.error.status === 404 && progress.error.code === 20001;
  return (
    <Panel className="exercise-progress">
      <div className="section-title">
        <h2>力量趋势</h2>
        <select aria-label="选择力量趋势动作" value={exerciseId ?? ""}
          onChange={(event) => navigate(exerciseProgressHref(Number(event.target.value)))}>
          {exerciseId == null && <option value="" disabled>选择动作</option>}
          {exerciseId != null && !options.some((option) => option.id === exerciseId) && (
            <option value={exerciseId}>{exercise.data?.name ?? `动作 #${exerciseId}`}</option>
          )}
          {options.map((option) => <option value={option.id} key={option.id}>{option.name}</option>)}
        </select>
      </div>
      {catalog.isError && (
        <p className="form-error" role="alert">动作列表加载失败。{" "}
          <button type="button" className="secondary-button" disabled={catalog.isFetching}
            onClick={() => void catalog.refetch()}>重试加载动作</button>
        </p>
      )}
      {selected === null ? <p role="status">动作链接无效，请重新选择动作。</p>
        : exerciseId == null ? <p role="status">{catalog.isPaused ? "联网后加载动作。"
          : catalog.isPending ? "正在加载动作…" : catalog.isError ? "暂时无法选择动作。" : "暂无可选动作。"}</p>
        : unavailable ? <p role="status">该动作已不可用，请选择其他动作查看趋势。</p>
        : progress.isPaused ? <p role="status">联网后加载力量趋势。</p>
        : progress.isPending ? <p role="status">正在加载力量趋势…</p>
        : progress.isError ? (
          <p className="form-error" role="alert">力量趋势加载失败。{" "}
            <button type="button" className="secondary-button" disabled={progress.isFetching}
              onClick={() => void progress.refetch()}>重试加载趋势</button>
          </p>
        ) : last ? (
          <>
            <p className="subtle exercise-progress-reading">{last.date} · 最大重量 {last.maxWeight} kg · 预估 1RM {last.estimated1rm} kg</p>
            <StrengthChart points={points} />
          </>
        ) : <p role="status">暂无可绘制的数据，完成并记录该动作的正式组后即可查看。</p>}
    </Panel>
  );
}

function StrengthChart({ points }: { points: ProgressPoint[] }) {
  return (
    <div className="chart-box">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points}>
          <CartesianGrid stroke="#252b29" vertical={false} />
          <XAxis dataKey="date" tickFormatter={(date) => String(date).slice(5, 10)} stroke="#69736e" />
          <YAxis stroke="#69736e" />
          <Tooltip contentStyle={{ background: "#111515", border: "1px solid #303633" }} />
          <Line type="monotone" dataKey="estimated1rm" name="预估 1RM" unit=" kg"
            stroke="#c9ff3d" strokeWidth={2} dot={{ fill: "#c9ff3d" }} />
          <Line type="monotone" dataKey="maxWeight" name="最大重量" unit=" kg"
            stroke="#7b8781" strokeWidth={2} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
