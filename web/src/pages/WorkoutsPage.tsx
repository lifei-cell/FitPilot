import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleStop, Play } from "lucide-react";
import { api } from "../api/client";
import type {
  Workout,
  WorkoutCompletion,
  WorkoutExercise,
  WorkoutSetInput,
  WorkoutFeedbackInput,
} from "../api/types";
import {
  Empty,
  PageHeader,
  Panel,
  SectionTitle,
  Status,
} from "../components/PageParts";
import { useWorkoutRecovery } from "../features/workout/useWorkoutRecovery";
import { exportRecovery, readRestTimer, saveRestTimer, type WorkoutRest } from "../features/workout/workoutRecoveryStore";
import { QuickSetForm } from "../features/workout/QuickSetForm";
import { WorkoutCancelDialog } from "../features/workout/WorkoutCancelDialog";
import { WorkoutExerciseAdder } from "../features/workout/WorkoutExerciseAdder";
import { WorkoutExerciseGuide } from "../features/workout/WorkoutExerciseGuide";
import { WorkoutHistoryPanel } from "../features/workout/WorkoutHistoryPanel";
import { WorkoutSyncConflictCard } from "../features/workout/WorkoutSyncConflictCard";
import {
  WorkoutProgressSummary,
  workoutExerciseHeadingId,
} from "../features/workout/WorkoutProgressSummary";
import { WorkoutRestTimer } from "../features/workout/WorkoutRestTimer";
import { workoutProgress } from "../features/workout/workoutProgress";
import { WorkoutSetEditor } from "../features/workout/WorkoutSetEditor";
import { WorkoutFeedbackForm } from "../features/workout/WorkoutFeedbackForm";
import { WorkoutCompletionPanel } from "../features/workout/WorkoutCompletionPanel";
import { startWorkout } from "../features/workout/workoutQueries";
import { activePlanQuery } from "../features/plan/activePlanQuery";

const DEFAULT_REST_SECONDS = 90;

export function WorkoutsPage() {
  const client = useQueryClient();
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState<{ workoutId: number; open: boolean } | null>(null);
  const workoutTitle = useRef<HTMLHeadingElement>(null);
  const feedbackSection = useRef<HTMLElement>(null);
  const [cancelWorkoutId, setCancelWorkoutId] = useState<number | null>(null);
  const [openGuideId, setOpenGuideId] = useState<number | null>(null);
  const [completedWorkout, setCompletedWorkout] = useState<Workout | null>(null);
  const recovery = useWorkoutRecovery();
  const { active, owner } = recovery;
  const [rest, setRest] = useState(() => owner ? readRestTimer(owner) : null);
  const workout = recovery.isClosed || active.data?.id === completedWorkout?.id ? undefined : active.data;
  const feedbackOpen = feedback?.workoutId === workout?.id && feedback?.open === true;
  useEffect(() => {
    if (feedbackOpen) feedbackSection.current?.focus();
  }, [feedbackOpen]);
  const { items, plannedSets, completedPlannedSets, nextExercise } =
    workoutProgress(workout?.exercises ?? []);
  const plan = useQuery({
    ...activePlanQuery,
    enabled: !active.data || recovery.isClosed,
  });
  function updateRest(next: WorkoutRest | null) {
    setRest(next);
    if (owner) saveRestTimer(owner, next);
  }

  function startRest(workoutId: number, exerciseId: number, durationSeconds: number) {
    updateRest({ workoutId, exerciseId, durationSeconds, endsAt: Date.now() + durationSeconds * 1000 });
  }

  function restControl(workoutId: number, exercise: WorkoutExercise) {
    const duration = exercise.restSeconds || DEFAULT_REST_SECONDS;
    const start = () => startRest(workoutId, exercise.id, duration);
    if (rest?.workoutId === workoutId && rest.exerciseId === exercise.id) {
      return <WorkoutRestTimer durationSeconds={rest.durationSeconds} endsAt={rest.endsAt}
        onExtend={(seconds) => {
          const now = Date.now();
          const endsAt = Math.max(now, rest.endsAt) + seconds * 1000;
          updateRest({ ...rest, durationSeconds: Math.ceil((endsAt - now) / 1000), endsAt });
        }}
        onReset={start} onDismiss={() => updateRest(null)} />;
    }
    return exercise.sets.length > 0 && (
      <button type="button" className="secondary-button quick-set-rest-start" onClick={start}>
        开始休息 · {duration} 秒
      </button>
    );
  }

  const refresh = () => {
    setError("");
    void client.invalidateQueries({ queryKey: ["active-workout"] });
    void client.invalidateQueries({ queryKey: ["workout-history"] });
    void client.invalidateQueries({ queryKey: ["overview"] });
  };
  const start = useMutation({
    mutationFn: (dayId: number) => startWorkout(plan.data!.id, dayId),
    onSuccess: refresh,
    onError: (e) => setError(e.message),
  });
  const finish = useMutation({
    mutationFn: ({
      id,
      action,
      feedback,
    }: {
      id: number;
      action: "complete" | "cancel";
      feedback?: WorkoutFeedbackInput;
    }) => api<WorkoutCompletion | Workout>(`/workouts/${id}/${action}`, {
      method: "POST", body: feedback ? JSON.stringify({ feedback }) : undefined,
    }),
    networkMode: "always",
    onSuccess: (result, variables) => {
      recovery.finished(variables.id);
      setFeedback(null);
      setCancelWorkoutId(null);
      updateRest(null);
      setCompletedWorkout("workout" in result ? result.workout : null);
      refresh();
    },
  });
  const canFinish = !recording && !finish.isPending && recovery.canFinish;
  const updateSet = useMutation({
    mutationFn: ({
      workoutId,
      setId,
      payload,
    }: {
      workoutId: number;
      setId: number;
      payload: WorkoutSetInput;
    }) =>
      api(`/workouts/${workoutId}/sets/${setId}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      }),
    onSuccess: refresh,
    onError: (e) => setError(e.message),
  });
  const deleteSet = useMutation({
    mutationFn: ({ workoutId, setId }: { workoutId: number; setId: number }) =>
      api(`/workouts/${workoutId}/sets/${setId}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => setError(e.message),
  });
  return (
    <main className="page">
      <PageHeader
        eyebrow="LIVE WORKOUT"
        title="训练执行"
        description="专注当前一组，系统负责保存上下文。"
      />
      {(active.data || recovery.otherPendingCount > 0) && <Panel>
        {active.data && <p role="status" aria-label="训练同步状态">{recovery.pendingCount ? `已保存到本机 · ${recovery.pendingCount} 组待同步`
          : recovery.online ? "训练记录已同步；填写中的内容自动保存到本机" : "离线模式 · 可继续记录，联网后自动同步"}</p>}
        {recovery.otherPendingCount > 0 && <p>其他训练有 {recovery.otherPendingCount} 组待同步。</p>}
        {owner && recovery.conflicts.map((conflict) => (
          <WorkoutSyncConflictCard key={`${owner}:${conflict.workoutId}`} conflict={conflict} owner={owner}
            cached={recovery.cached} online={recovery.online} syncing={recovery.syncing}
            onRetry={(workoutId) => void recovery.sync(true, workoutId)} />
        ))}
        {recovery.syncing && <p>正在同步…</p>}
        {recovery.isClosed && <p>这次训练已在服务器结束，本机待同步记录仍保留，请核对。</p>}
        {recovery.pendingCount > 0 && !recovery.isClosed && <p>当前训练的组同步成功后，即可完成或取消训练。</p>}
        {recovery.hasDraft && <p>还有填写中的一组，请先记录或清除本组草稿，再结束训练。</p>}
        <button className="secondary-button" disabled={!recovery.online || recovery.syncing}
          onClick={() => void recovery.sync()}>重试同步</button>
        {owner && <button className="secondary-button" onClick={() => exportRecovery(owner)}>导出本机记录</button>}
      </Panel>}
      {recovery.error && <p role="alert" className="form-error">{recovery.error}</p>}
      {error && <p className="form-error error-banner">{error}</p>}
      {workout ? (
        <Panel className="workout-live">
          <div className="live-head">
            <div>
              <Status value="IN_PROGRESS" />
              <h2 ref={workoutTitle} tabIndex={-1}>{workout.name}</h2>
              <p>
                开始于{" "}
                {new Date(workout.startedAt).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </div>
            <div className="action-row">
              <button
                className="secondary-button danger"
                disabled={!canFinish}
                onClick={() => {
                  finish.reset();
                  setCancelWorkoutId(workout.id);
                }}
              >
                <CircleStop size={16} />
                取消训练
              </button>
              <button
                className="primary-button compact"
                disabled={!canFinish}
                onClick={() => setFeedback({ workoutId: workout.id, open: true })}
              >
                <CheckCircle2 size={17} />
                完成训练
              </button>
            </div>
          </div>
          {cancelWorkoutId === workout.id && (
            <WorkoutCancelDialog workoutName={workout.name} busy={finish.isPending}
              canConfirm={canFinish} failed={finish.isError && finish.variables?.action === "cancel"}
              onDismiss={() => setCancelWorkoutId(null)}
              onConfirm={() => { if (canFinish) finish.mutate({ id: workout.id, action: "cancel" }); }} />
          )}
          <WorkoutProgressSummary
            plannedSets={plannedSets}
            completedPlannedSets={completedPlannedSets}
            nextExercise={nextExercise}
          />
          {feedback?.workoutId === workout.id && (
            <section key={`feedback-${workout.id}`} ref={feedbackSection} tabIndex={-1} hidden={!feedbackOpen}
              className="workout-finish-review" aria-label="结束训练前核对">
              <WorkoutFeedbackForm busy={!canFinish || !feedbackOpen}
                review={{
                  remainingSets: plannedSets - completedPlannedSets,
                  submitting: finish.isPending,
                  error: finish.variables?.action === "complete" ? finish.error?.message : undefined,
                  onContinue: () => {
                    finish.reset();
                    setFeedback({ workoutId: workout.id, open: false });
                    workoutTitle.current?.focus();
                  },
                }}
                onSubmit={(values) => finish.mutate({ id: workout.id, action: "complete", feedback: values })}
                onSkip={() => finish.mutate({ id: workout.id, action: "complete" })} />
            </section>
          )}
          {!feedbackOpen && <WorkoutExerciseAdder key={workout.id} workout={workout} online={recovery.online}
            reloadWorkout={async () => (await active.refetch({ throwOnError: true })).data} />}
          <div className="exercise-stack">
            {items.map(({ exercise, completed, target }, index) => (
              <article className="exercise-live" key={exercise.id}>
                <div className="exercise-index" aria-hidden="true">
                  {String(index + 1).padStart(2, "0")}
                </div>
                <div className="exercise-main">
                  <div className="workout-exercise-heading">
                    <h3 id={workoutExerciseHeadingId(exercise.id)} tabIndex={-1}>
                      {exercise.exerciseName}
                    </h3>
                    <span>正式组 {completed}{target > 0 ? ` / ${target}` : ""} 组</span>
                  </div>
                  {target > 0 && <p>
                    目标 {exercise.targetSets ?? "—"} 组 ×{" "}
                    {exercise.targetRepsMin ?? "—"}–
                    {exercise.targetRepsMax ?? "—"} 次 · RPE{" "}
                    {exercise.targetRpe ?? "—"}
                  </p>}
                  <QuickSetForm workoutId={workout.id} exercise={exercise}
                    busy={recording || finish.isPending || updateSet.isPending || deleteSet.isPending}
                    restTimer={restControl(workout.id, exercise)}
                    onSave={async (payload, idempotencyKey) => {
                      setRecording(true);
                      try {
                        await recovery.saveSet(workout.id, exercise.id, payload, idempotencyKey);
                        const duration = exercise.restSeconds ?? 0;
                        if (duration > 0) startRest(workout.id, exercise.id, duration);
                        else updateRest(null);
                      } finally { setRecording(false); }
                    }} />
                  <WorkoutExerciseGuide
                    exercise={exercise}
                    expanded={openGuideId === exercise.id}
                    onToggle={() =>
                      setOpenGuideId((id) => id === exercise.id ? null : exercise.id)
                    }
                  />
                  <div className="workout-set-list">
                    {exercise.sets.map((set) => set.localOperationId ? (
                      <div className="workout-set-line" key={set.localOperationId}>
                        第 {set.setNumber} 组 · {set.isWarmup && "热身 · "}{set.weightKg} kg × {set.reps} 次 · 已保存到本机，待同步
                      </div>
                    ) : (
                      <WorkoutSetEditor
                        key={set.id}
                        set={set}
                        busy={
                          !recovery.canFinish || recording || (updateSet.isPending &&
                            updateSet.variables?.setId === set.id) ||
                          (deleteSet.isPending &&
                            deleteSet.variables?.setId === set.id)
                        }
                        onSave={(payload) =>
                          updateSet.mutate({
                            workoutId: workout.id,
                            setId: set.id,
                            payload,
                          })
                        }
                        onDelete={() =>
                          deleteSet.mutate({
                            workoutId: workout.id,
                            setId: set.id,
                          })
                        }
                      />
                    ))}
                  </div>
                </div>
              </article>
            ))}
          </div>
        </Panel>
      ) : completedWorkout ? (
        <WorkoutCompletionPanel key={completedWorkout.id} workout={completedWorkout}
          onChooseDay={() => setCompletedWorkout(null)} />
      ) : (
        <Panel>
          <SectionTitle title="选择训练日" detail={plan.data?.name} />
          {plan.isError ? (
            <div role="alert">
              <p className="form-error">暂时无法加载训练计划。</p>
              <button
                className="secondary-button"
                disabled={!recovery.online || plan.isFetching}
                onClick={() => void plan.refetch()}
              >
                重试加载
              </button>
            </div>
          ) : plan.isPending ? (
            <p role="status">
              {recovery.online ? "正在加载训练计划…" : "联网后可加载训练计划。"}
            </p>
          ) : plan.data?.days.length ? (
            <div className="day-grid">
              {plan.data.days.map((day) => (
                <button
                  className="day-card"
                  disabled={!recovery.online || start.isPending}
                  key={day.id}
                  onClick={() => start.mutate(day.id)}
                >
                  <span>DAY {day.dayNumber}</span>
                  <strong>{day.name}</strong>
                  <small>{day.exercises.length} 个动作</small>
                  <Play size={20} />
                </button>
              ))}
            </div>
          ) : (
            <>
              <Empty title="没有可执行计划" text="先创建并激活一份训练计划。" />
              <a className="secondary-button" href="/plans">去训练计划</a>
            </>
          )}
        </Panel>
      )}
      <WorkoutHistoryPanel />
    </main>
  );
}
