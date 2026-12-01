import { useMutation } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { api, ApiError } from "../../api/client";
import type { Exercise, Workout } from "../../api/types";
import { ExerciseSearchPicker } from "../exercise/ExerciseSearchPicker";
import { locateWorkoutExercise } from "./WorkoutProgressSummary";
import "./workout-exercise-adder.css";

type Props = {
  workout: Workout;
  online: boolean;
  reloadWorkout(): Promise<Workout | undefined>;
};

const unavailableWorkoutCodes = [40001, 40002, 40004];

export function WorkoutExerciseAdder({ workout, online, reloadWorkout }: Props) {
  const [expanded, setExpanded] = useState(false);
  const pickerId = useId();
  const add = useMutation({
    mutationFn: async (exercise: Exercise) => {
      const id = await api<number>(`/workouts/${workout.id}/exercises/by-catalog/${exercise.id}`, { method: "PUT" });
      const updated = await reloadWorkout();
      const added = updated?.id === workout.id && updated.exercises.find((item) => item.id === id);
      if (!added) throw new Error("当前训练未能更新，请重试。");
      return added;
    },
    onSuccess: () => setExpanded(false),
    onError: (error) => {
      if (error instanceof ApiError && unavailableWorkoutCodes.includes(error.code ?? 0)) {
        void reloadWorkout().catch(() => undefined);
      }
    },
  });
  const addedExercise = add.data;
  const unavailable = add.error instanceof ApiError && add.error.code === 20001;
  const ended = add.error instanceof ApiError && unavailableWorkoutCodes.includes(add.error.code ?? 0);
  const retryExercise = add.isError && !unavailable && !ended ? add.variables : undefined;

  return (
    <section className="workout-exercise-adder" aria-label="临时添加训练动作">
      <div className="workout-exercise-adder-actions">
        <button type="button" className="secondary-button"
          disabled={add.isPending || (!online && !expanded)} aria-expanded={expanded} aria-controls={pickerId}
          onClick={() => {
            add.reset();
            setExpanded(!expanded);
          }}>
          <Plus size={16} aria-hidden="true" />
          {expanded ? "收起动作搜索" : "添加动作"}
        </button>
        {addedExercise && (
          <button type="button" className="secondary-button"
            onClick={() => locateWorkoutExercise(addedExercise.id)}>
            去记组：{addedExercise.exerciseName}
          </button>
        )}
      </div>
      {!online && <p role="status">联网后可添加动作。</p>}
      {add.isPending && <p role="status">正在添加动作…</p>}
      {addedExercise && <p role="status">已添加 {addedExercise.exerciseName}。</p>}
      {add.isError && (
        <div>
          <p className="form-error" role="alert">
            {unavailable ? "这个动作已不可用，请选择其他动作。"
              : ended ? "这场训练已结束或不可用。" : "添加结果暂时无法确认，可以安全重试。"}
          </p>
          {retryExercise && <button type="button" className="secondary-button" disabled={!online}
            onClick={() => add.mutate(retryExercise)}>重试添加</button>}
        </div>
      )}
      <div id={pickerId} hidden={!expanded}>
        {expanded && <ExerciseSearchPicker selectedIds={workout.exercises.map((item) => item.exerciseId)}
          disabled={!online || add.isPending} onSelect={(exercise) => add.mutate(exercise)} />}
      </div>
    </section>
  );
}
