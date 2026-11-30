import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/client";
import type { Workout } from "../../api/types";
import { Empty, Panel, SectionTitle, Status } from "../../components/PageParts";
import { WorkoutReviewLink } from "../agent/WorkoutReviewLink";
import { WorkoutCompletionPanel } from "./WorkoutCompletionPanel";
import { WorkoutHistoryFilters } from "./WorkoutHistoryFilters";
import { workoutHistoryQuery, type WorkoutHistoryFilter } from "./workoutQueries";
import "./workout-history-panel.css";

type HistoryView = "detail" | "summary";

export function WorkoutHistoryPanel() {
  const [selection, setSelection] = useState<{ workoutId: number; view: HistoryView } | null>(null);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<WorkoutHistoryFilter>({});
  const history = useQuery(workoutHistoryQuery(page, filter));
  const filtered = Boolean(filter.status || filter.startDate || filter.endDate);
  const totalPages = history.data?.pages ?? 0;

  function changePage(next: number) {
    setSelection(null);
    setPage(next);
  }

  function applyFilter(next: WorkoutHistoryFilter) {
    setFilter(next);
    changePage(1);
  }

  function toggle(workoutId: number, view: HistoryView) {
    setSelection((current) => current?.workoutId === workoutId && current.view === view
      ? null : { workoutId, view });
  }

  return (
    <Panel>
      <SectionTitle title="训练历史" />
      <WorkoutHistoryFilters onApply={applyFilter} />
      {history.isPending ? <p role="status">{history.isPaused ? "联网后加载训练记录。" : "正在加载训练记录…"}</p>
        : history.isError && !history.data ? (
          <>
            <p className="form-error" role="alert">训练记录加载失败。</p>
            <button type="button" className="secondary-button" disabled={history.isFetching}
              onClick={() => void history.refetch()}>重试加载记录</button>
          </>
        ) : history.data?.items.length ? (
          <ul className="workout-history-list" aria-label="训练历史">
            {history.data.items.map((item) => {
              const canSummarize = item.status === "COMPLETED";
              const canExpand = canSummarize || item.status === "CANCELLED";
              const view = selection?.workoutId === item.id ? selection.view : null;
              const detailId = `workout-history-detail-${item.id}`;
              const date = new Date(item.startedAt).toLocaleDateString("zh-CN");
              return (
                <li key={item.id}>
                  <div className="workout-history-summary">
                    <div className="workout-history-name"><strong>{item.name}</strong><small>{date}</small></div>
                    <Status value={item.status} />
                    <span>{item.durationSeconds == null ? "—" : `${Math.round(item.durationSeconds / 60)} 分钟`}</span>
                    {canExpand && (
                      <div className="workout-history-actions">
                        <button type="button" className="secondary-button" aria-expanded={view === "detail"}
                          aria-controls={detailId} aria-label={`${view === "detail" ? "收起" : "查看"} ${item.name}（${date}）详情`}
                          onClick={() => toggle(item.id, "detail")}>
                          {view === "detail" ? "收起详情" : "查看详情"}
                        </button>
                        {canSummarize && (
                          <button type="button" className="secondary-button" aria-expanded={view === "summary"}
                            aria-controls={detailId} aria-label={`${view === "summary" ? "收起小结" : "查看小结"} ${item.name}（${date}）`}
                            onClick={() => toggle(item.id, "summary")}>
                            {view === "summary" ? "收起小结" : "查看小结"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {canExpand && <div id={detailId} className="workout-history-content" hidden={!view}>
                    {view && <WorkoutHistoryDetail workoutId={item.id} view={view} />}
                  </div>}
                </li>
              );
            })}
          </ul>
        ) : page > 1 ? <p>本页暂无训练记录。</p>
          : filtered ? <Empty title="没有符合条件的训练" text="可以调整日期或状态，也可以清除筛选。" />
          : <Empty title="暂无训练记录" text="开始训练后，记录会出现在这里。" />}
      {(totalPages > 1 || page > 1) && (
        <nav className="workout-history-pagination" aria-label="训练历史分页">
          <button type="button" className="secondary-button" disabled={page <= 1}
            onClick={() => changePage(page - 1)}>上一页</button>
          <span role="status">第 {page} 页{totalPages > 0 && ` / 共 ${totalPages} 页`}</span>
          <button type="button" className="secondary-button" disabled={page >= totalPages}
            onClick={() => changePage(page + 1)}>下一页</button>
        </nav>
      )}
    </Panel>
  );
}

function WorkoutHistoryDetail({ workoutId, view }: { workoutId: number; view: HistoryView }) {
  const detail = useQuery({
    queryKey: ["workout-history", "detail", workoutId],
    queryFn: ({ signal }) => api<Workout>(`/workouts/${workoutId}`, { signal }),
    retry: false,
  });

  if (detail.isPending) return <p role="status">{detail.isPaused ? "联网后加载训练详情。" : "正在加载训练详情…"}</p>;
  if (detail.isError) return (
    <>
      <p className="form-error" role="alert">训练详情加载失败。</p>
      <button type="button" className="secondary-button" disabled={detail.isFetching}
        onClick={() => void detail.refetch()}>重试加载详情</button>
    </>
  );
  if (view === "summary") {
    return detail.data.status === "COMPLETED" ? <WorkoutCompletionPanel workout={detail.data} />
      : <p role="status">这次训练没有练后小结。</p>;
  }
  return (
    <div className="workout-history-exercises">
      {!detail.data.exercises.length && <p>本次训练没有记录动作。</p>}
      {detail.data.exercises.map((exercise) => (
        <section key={exercise.id}>
          <h3>{exercise.exerciseName}</h3>
          {exercise.sets.length ? (
            <ul>
              {exercise.sets.map((set) => (
                <li key={set.id}>
                  <span>第 {set.setNumber} 组</span>
                  <strong>{set.weightKg == null ? "重量未记录" : `${set.weightKg} kg`} × {set.reps} 次</strong>
                  {set.rpe != null && <span>RPE {set.rpe}</span>}
                  {set.rir != null && <span>RIR {set.rir}</span>}
                  {set.isWarmup && <span>热身</span>}
                  {set.isFailure && <span>力竭</span>}
                </li>
              ))}
            </ul>
          ) : <p>此动作没有组记录。</p>}
        </section>
      ))}
      {detail.data.status === "COMPLETED" && <div className="action-row"><WorkoutReviewLink workoutId={workoutId} /></div>}
    </div>
  );
}
