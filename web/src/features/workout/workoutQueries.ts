import { queryOptions, skipToken } from "@tanstack/react-query";
import { accessTokenSubject, api } from "../../api/client";
import type { PageResult, PlanDay, Workout, WorkoutSet, WorkoutSummary } from "../../api/types";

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

export type WorkoutHistoryFilter = { status?: string; startDate?: string; endDate?: string };

export function workoutHistoryQuery(page: number, { status, startDate, endDate }: WorkoutHistoryFilter) {
  const params = new URLSearchParams({ size: "10", page: String(page) });
  if (status) params.set("status", status);
  if (startDate) params.set("startDate", `${startDate}T00:00:00`);
  // The API uses an inclusive end and PostgreSQL stores microsecond precision.
  if (endDate) params.set("endDate", `${endDate}T23:59:59.999999`);
  const query = params.toString();
  return queryOptions({
    queryKey: ["workout-history", "list", accessTokenSubject(), query],
    queryFn: ({ signal }) => api<PageResult<WorkoutSummary>>(`/workouts?${query}`, { signal }),
  });
}

export function workoutDetailQuery(owner: string | null, workoutId: number | null | undefined) {
  return queryOptions({
    queryKey: ["workout-history", "linked-detail", owner, workoutId],
    queryFn: owner !== null && typeof workoutId === "number" ? async ({ signal }) => {
      const workout = await api<Workout>(`/workouts/${workoutId}`, { signal });
      if (accessTokenSubject() !== owner || workout.id !== workoutId) throw new Error("训练无法核对");
      return workout;
    } : skipToken,
    retry: false,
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

export function workoutConflictKey(owner: string, workoutId?: number) {
  const prefix = ["workout-conflict", owner] as const;
  return workoutId === undefined ? prefix : [...prefix, workoutId] as const;
}

export function workoutConflictQuery(owner: string, workoutId: number) {
  return queryOptions({
    queryKey: workoutConflictKey(owner, workoutId),
    queryFn: async ({ signal }) => {
      if (accessTokenSubject() !== owner) throw new Error("训练归属已变更");
      const workout = await api<Workout>(`/workouts/${workoutId}`, { signal });
      if (accessTokenSubject() !== owner || workout.id !== workoutId) throw new Error("训练归属已变更");
      return workout;
    },
    retry: false,
  });
}
