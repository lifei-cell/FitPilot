import { usePositiveIdParam } from "../../components/usePositiveIdParam";

export const workoutSummaryPath = "/workouts/summary";

export function workoutSummaryHref(workoutId: number) {
  return `${workoutSummaryPath}?workout=${workoutId}`;
}

export function useWorkoutIdFromLocation() {
  return usePositiveIdParam("workout");
}
