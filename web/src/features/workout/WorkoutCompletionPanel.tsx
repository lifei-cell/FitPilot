import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../../api/client";
import type { Workout, WorkoutExercise, WorkoutPersonalRecordSummary, WorkoutSet } from "../../api/types";
import { AppLink, navigate } from "../../components/AppShell";
import { Panel } from "../../components/PageParts";
import { WorkoutReviewLink } from "../agent/WorkoutReviewLink";
import { exerciseProgressHref } from "../progress/exerciseProgressLocation";
import { WorkoutFeedbackPanel } from "./WorkoutFeedbackPanel";
import { isCompletedWorkingSet, workoutProgress } from "./workoutProgress";
import { previousSetsQuery } from "./workoutQueries";
import "./workout-completion.css";

export function WorkoutCompletionPanel({ workout, onChooseDay, standalone = false }: {
  workout: Workout;
  onChooseDay?: () => void;
  standalone?: boolean;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const copyTextId = useId();
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const Heading = onChooseDay || standalone ? "h2" : "h3";
  const DetailHeading = onChooseDay || standalone ? "h3" : "h4";
  const { items, plannedSets, completedPlannedSets } = workoutProgress(workout.exercises);
  const completedSets = items.reduce((total, item) => total + item.completed, 0);
  const comparisons = workout.exercises.flatMap((exercise) => {
    const current = heaviestSet(exercise.sets);
    return current ? [{ exercise, current }] : [];
  });

  useEffect(() => { title.current?.focus(); }, []);

  async function copySummary() {
    setCopyStatus("copying");
    try {
      await navigator.clipboard.writeText(formatShareText(workout, completedSets));
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
    }
  }

  return (
    <Panel className="workout-completion">
      <header>
        <Heading ref={title} tabIndex={-1}>{onChooseDay ? "训练已记录" : "练后小结"}</Heading>
        <p>{workout.name}</p>
      </header>
      <dl className="workout-completion-metrics">
        <div><dt>训练用时</dt><dd>{formatDuration(workout.durationSeconds)}</dd></div>
        <div>
          <dt>已完成正式组</dt><dd>{completedSets} 组</dd>
          {plannedSets > 0 && <dd className="workout-completion-note">计划内 {completedPlannedSets} / {plannedSets} 组</dd>}
        </div>
        <PersonalRecordResult workoutId={workout.id} />
      </dl>
      {comparisons.length > 0 && (
        <section aria-label="同动作对比">
          <DetailHeading>最重正式组对比</DetailHeading>
          <ul className="workout-completion-exercises">
            {comparisons.map(({ exercise, current }) => (
              <ExerciseComparison key={exercise.id} workoutId={workout.id} exercise={exercise} current={current} />
            ))}
          </ul>
        </section>
      )}
      <WorkoutFeedbackPanel workoutId={workout.id} heading={DetailHeading} />
      <div className="action-row workout-completion-actions">
        {onChooseDay && <>
          <button className="primary-button compact" onClick={() => navigate("/")}>回首页查看下一练</button>
          <button className="secondary-button" onClick={onChooseDay}>选择训练日</button>
        </>}
        <WorkoutReviewLink workoutId={workout.id} />
        <button type="button" className="secondary-button" disabled={copyStatus === "copying"}
          onClick={() => void copySummary()}>复制练后小结</button>
      </div>
      {copyStatus === "copied" && <span role="status">已复制练后小结。</span>}
      {copyStatus === "manual" && (
        <div className="workout-completion-copy">
          <label htmlFor={copyTextId}>无法自动复制，请手动复制以下小结。</label>
          <textarea id={copyTextId} readOnly rows={5} value={formatShareText(workout, completedSets)}
            onFocus={(event) => event.currentTarget.select()} />
        </div>
      )}
    </Panel>
  );
}

function formatShareText(workout: Workout, completedSets: number) {
  const lines = [workout.name];
  const date = new Date(workout.startedAt);
  if (Number.isFinite(date.getTime())) lines.push(date.toLocaleDateString("zh-CN"));
  if (workout.durationSeconds != null) lines.push(`训练用时 ${formatDuration(workout.durationSeconds)}`);
  lines.push(`已完成正式组 ${completedSets} 组`);

  for (const exercise of workout.exercises) {
    const sets = exercise.sets.filter(isCompletedWorkingSet);
    if (!sets.length) continue;
    lines.push("", exercise.exerciseName);
    for (const set of sets) {
      const record = Number.isFinite(set.weightKg) ? formatSet(set) : `重量未记录 × ${set.reps} 次`;
      lines.push(`第 ${set.setNumber} 组 · ${record}`);
    }
  }
  return lines.join("\n");
}

function PersonalRecordResult({ workoutId }: { workoutId: number }) {
  const result = useQuery({
    queryKey: ["workout-history", "personal-record-summary", workoutId],
    queryFn: ({ signal }) => api<WorkoutPersonalRecordSummary>(`/workouts/${workoutId}/personal-record-summary`, { signal }),
    retry: false,
    refetchInterval: ({ state }) => state.data?.status === "PENDING" && state.dataUpdateCount < 6 ? 2_000 : false,
  });
  const status = result.data?.status;
  return (
    <div>
      <dt>新个人纪录</dt>
      <dd>
        {result.data?.status === "READY" ? `${result.data.count} 项` : (
          <span role="status">{result.isError || status === "UNAVAILABLE" ? "暂不可用" : "统计中"}</span>
        )}
      </dd>
      {(status === "PENDING" || result.isError) && (
        <dd><button type="button" className="secondary-button" disabled={result.isFetching}
          onClick={() => void result.refetch()}>刷新纪录</button></dd>
      )}
    </div>
  );
}

function ExerciseComparison({ workoutId, exercise, current }: { workoutId: number; exercise: WorkoutExercise; current: WorkoutSet }) {
  const previous = useQuery(previousSetsQuery(workoutId, exercise.id));
  const last = heaviestSet(previous.data ?? []);
  return (
    <li>
      <strong>{exercise.exerciseName}</strong>
      <span>本次 {formatSet(current)}</span>
      <span>{last ? `上次 ${formatSet(last)}` : previous.isError ? "暂时无法加载上次记录"
        : previous.isPending ? "正在加载上次记录…" : "暂无上次正式组"}</span>
      {Number.isSafeInteger(exercise.exerciseId) && exercise.exerciseId > 0 && (
        <AppLink className="secondary-button" href={exerciseProgressHref(exercise.exerciseId)}
          aria-label={`查看${exercise.exerciseName}的趋势`}>查看趋势</AppLink>
      )}
    </li>
  );
}

function heaviestSet(sets: WorkoutSet[]) {
  let heaviest: WorkoutSet | undefined;
  for (const set of sets) {
    if (!isCompletedWorkingSet(set) || !Number.isFinite(set.weightKg) || set.weightKg < 0) continue;
    if (!heaviest || set.weightKg > heaviest.weightKg ||
        (set.weightKg === heaviest.weightKg && set.reps > heaviest.reps)) heaviest = set;
  }
  return heaviest;
}

function formatSet(set: WorkoutSet) {
  return `${set.weightKg} kg × ${set.reps} 次`;
}

function formatDuration(seconds: number | undefined) {
  if (seconds == null) return "—";
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}
