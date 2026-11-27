import { useQuery } from "@tanstack/react-query";
import type { Workout } from "../../api/types";
import { exportRecovery, type WorkoutSyncConflict } from "./workoutRecoveryStore";
import { workoutConflictQuery } from "./workoutQueries";
import "./workout-sync-conflict.css";

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

function WorkoutTime({ value, fallback }: { value?: string; fallback: string }) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? <time dateTime={value}>{dateFormat.format(date)}</time> : fallback;
}

export function WorkoutSyncConflictCard({ conflict, owner, cached, online, syncing, onRetry }: {
  conflict: WorkoutSyncConflict;
  owner: string;
  cached: Workout | null;
  online: boolean;
  syncing: boolean;
  onRetry: (workoutId: number) => void;
}) {
  const { workoutId, message, pending } = conflict;
  const detail = useQuery({ ...workoutConflictQuery(owner, workoutId), enabled: online });
  const remote = detail.isError ? undefined : detail.data;
  const local = cached?.id === workoutId ? cached : undefined;
  const closed = remote?.status === "COMPLETED" || remote?.status === "CANCELLED";
  const headingId = `workout-conflict-${workoutId}`;

  return (
    <section className="workout-sync-conflict" aria-labelledby={headingId}>
      <div role="alert">
        <h3 id={headingId}>训练 #{workoutId} 同步暂停</h3>
        {!closed && <p className="form-error">{message}</p>}
      </div>
      {closed ? (
        <p>服务器{remote.status === "COMPLETED" ? "已完成" : "已取消"} · 结束时间{" "}
          <WorkoutTime value={remote.completedAt} fallback="未提供" />
        </p>
      ) : remote?.status === "IN_PROGRESS" ? <p>服务器上的训练仍在进行。</p>
        : <p>{!online ? "联网后可核对服务器状态。" : detail.isPending ? "正在核对服务器状态…" : "暂时无法核对服务器状态。"}</p>}
      <p>本机保留 {pending.length} 组，重试会重新核对这些记录。</p>
      <ul aria-label="本机保留的组">
        {pending.map(({ id, exerciseId, exerciseName, payload, createdAt }) => {
          const serverExercise = remote?.exercises.find((exercise) => exercise.id === exerciseId);
          const localExercise = local?.exercises.find((exercise) => exercise.id === exerciseId);
          const confirmed = serverExercise?.sets.some((set) => set.clientOperationId === id);
          const name = exerciseName || serverExercise?.exerciseName || localExercise?.exerciseName || `动作 #${exerciseId}`;
          return (
            <li key={id}>
              <strong>{name} · {payload.weightKg} kg × {payload.reps} 次</strong>
              <span>
                <WorkoutTime value={createdAt} fallback="本机时间不可用" />
                {payload.rpe != null && ` · RPE ${payload.rpe}`}
                {payload.rir != null && ` · RIR ${payload.rir}`}
                {payload.isWarmup && " · 热身"}
                {payload.isFailure && " · 力竭"}
              </span>
              <span>{confirmed ? "已找到对应的服务器记录" : "等待同步确认"}</span>
            </li>
          );
        })}
      </ul>
      <div className="workout-sync-conflict-actions">
        <button type="button" className="secondary-button" disabled={!online || syncing}
          onClick={() => onRetry(workoutId)}>重试此训练</button>
        <button type="button" className="secondary-button"
          onClick={() => exportRecovery(owner, workoutId)}>导出此训练</button>
      </div>
    </section>
  );
}
