import { useQuery } from "@tanstack/react-query";
import { accessTokenSubject, ApiError } from "../api/client";
import { AppLink } from "../components/AppShell";
import { Panel } from "../components/PageParts";
import { WorkoutCompletionPanel } from "../features/workout/WorkoutCompletionPanel";
import { useWorkoutIdFromLocation } from "../features/workout/workoutLocation";
import { workoutDetailQuery } from "../features/workout/workoutQueries";

export function WorkoutSummaryPage() {
  const workoutId = useWorkoutIdFromLocation();
  const owner = accessTokenSubject();
  const detail = useQuery(workoutDetailQuery(owner, workoutId));
  const error = detail.error;
  const unavailable = typeof workoutId !== "number" || !owner ||
    (error instanceof ApiError && (error.status === 404 || error.status === 403)) ||
    (detail.data && detail.data.status !== "COMPLETED");

  return (
    <main className="page">
      <header className="page-header">
        <h1>训练记录</h1>
        <AppLink className="secondary-button" href="/workouts">返回训练页</AppLink>
      </header>
      {unavailable ? <Panel><p role="status">这次训练没有可查看的练后小结。</p></Panel>
        : detail.isPaused ? <Panel><p role="status">联网后加载练后小结。</p></Panel>
        : detail.isPending ? <Panel><p role="status">正在加载练后小结…</p></Panel>
        : detail.isError ? (
          <Panel>
            <p className="form-error" role="alert">练后小结加载失败。</p>
            <button type="button" className="secondary-button" disabled={detail.isFetching}
              onClick={() => void detail.refetch()}>重试加载小结</button>
          </Panel>
        ) : <WorkoutCompletionPanel key={detail.data.id} workout={detail.data} standalone />}
    </main>
  );
}
