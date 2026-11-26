import { queryOptions, skipToken } from "@tanstack/react-query";
import { api } from "../../api/client";
import type { PlanDay, Workout, WorkoutSet } from "../../api/types";

export function startWorkout(trainingPlanId: number, trainingPlanDayId: number) {
  return api<Workout>("/workouts", {
    method: "POST",
    body: JSON.stringify({ trainingPlanId, trainingPlanDayId }),
  });
}

export function startFirstWorkout({ body, key }: { body: string; key: string }) {
  return api<Workout>("/workouts/first-session", {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body,
  });
}

export function workoutPlanProgressQuery(planId: number | undefined) {
  return queryOptions({
    queryKey: ["workout-history", "plan-progress", planId],
    queryFn: planId === undefined ? skipToken : ({ signal }) =>
      api<{ lastCompletedDayId?: number }>(`/workouts/plan-progress?trainingPlanId=${planId}`, { signal }),
    retry: false,
  });
}

export function nextPlanDay(days: PlanDay[], lastCompletedDayId: number | undefined) {
  const ordered = [...days].sort((a, b) => a.dayNumber - b.dayNumber);
  const lastIndex = ordered.findIndex((day) => day.id === lastCompletedDayId);
  return ordered[lastIndex + 1] ?? ordered[0];
}

export function previousSetsQuery(workoutId: number, workoutExerciseId: number) {
  return queryOptions({
    queryKey: ["previous-sets", workoutId, workoutExerciseId],
    queryFn: ({ signal }) =>
      api<WorkoutSet[]>(`/workouts/${workoutId}/exercises/${workoutExerciseId}/previous-sets`, { signal }),
    retry: false,
    staleTime: Infinity,
  });
}
