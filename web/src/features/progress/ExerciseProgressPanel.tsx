import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { accessTokenSubject, api, ApiError } from "../../api/client";
import type { Exercise } from "../../api/types";
import { navigate } from "../../components/AppShell";
import { Panel } from "../../components/PageParts";
import { usePositiveIdParam } from "../../components/usePositiveIdParam";
import { exerciseCatalogQuery } from "../exercise/exerciseCatalogQuery";
import { ExercisePersonalRecords } from "./ExercisePersonalRecords";
import { ExerciseProgressPicker, progressExercisePageSize } from "./ExerciseProgressPicker";
import { ExerciseStrengthTrend, type StrengthProgressPoint, type StrengthTrendRange } from "./ExerciseStrengthTrend";
import { exerciseProgressHref } from "./exerciseProgressLocation";
import "./exercise-progress.css";

export function ExerciseProgressPanel() {
  const selected = usePositiveIdParam("exercise");
  const [range, setRange] = useState<StrengthTrendRange>("all");
  const owner = accessTokenSubject();
  const catalog = useQuery({
    ...exerciseCatalogQuery({ size: progressExercisePageSize }),
    retry: false,
  });
  const firstPage = catalog.data?.items ?? [];
  const exerciseId = selected === undefined ? firstPage[0]?.id : selected;
  const catalogExercise = firstPage.find((option) => option.id === exerciseId);
  const outsideCatalog = typeof exerciseId === "number" && catalog.isFetched && !catalogExercise;
  const exercise = useQuery({
    queryKey: ["progress-exercise", owner, exerciseId],
    queryFn: outsideCatalog ? ({ signal }) => api<Exercise>(`/exercises/${exerciseId}`, { signal }) : skipToken,
    retry: false,
  });
  const progress = useQuery({
    queryKey: ["strength-progress", owner, exerciseId],
    queryFn: typeof exerciseId === "number" ? ({ signal }) =>
      api<StrengthProgressPoint[]>(`/analytics/exercises/${exerciseId}/progress`, { signal }) : skipToken,
    retry: false,
  });
  const unavailable = progress.error instanceof ApiError && progress.error.status === 404 && progress.error.code === 20001;
  return (
    <Panel className="exercise-progress">
      <div className="section-title">
        <h2>力量趋势</h2>
      </div>
      <ExerciseProgressPicker exerciseId={exerciseId} exerciseName={catalogExercise?.name ?? exercise.data?.name}
        onSelect={(id) => navigate(exerciseProgressHref(id))} />
      {selected === null ? <p role="status">动作链接无效，请重新选择动作。</p>
        : exerciseId == null ? null
        : unavailable ? <p role="status">该动作已不可用，请选择其他动作查看趋势。</p>
        : progress.isPaused ? <p role="status">联网后加载力量趋势。</p>
        : progress.isPending ? <p role="status">正在加载力量趋势…</p>
        : progress.isError ? (
          <p className="form-error" role="alert">力量趋势加载失败。{" "}
            <button type="button" className="secondary-button" disabled={progress.isFetching}
              onClick={() => void progress.refetch()}>重试加载趋势</button>
          </p>
        ) : <ExerciseStrengthTrend records={progress.data} range={range} onRangeChange={setRange} />}
      {typeof exerciseId === "number" && !unavailable && (
        <ExercisePersonalRecords owner={owner} exerciseId={exerciseId} />
      )}
    </Panel>
  );
}
