import { useSyncExternalStore } from "react";

export const workoutSummaryPath = "/workouts/summary";

export function workoutSummaryHref(workoutId: number) {
  return `${workoutSummaryPath}?workout=${workoutId}`;
}

function subscribeLocation(update: () => void) {
  addEventListener("popstate", update);
  return () => removeEventListener("popstate", update);
}

function selectedWorkoutId() {
  const raw = new URLSearchParams(location.search).get("workout");
  if (raw === null) return undefined;
  const id = Number(raw);
  return /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(id) ? id : null;
}

export function useWorkoutIdFromLocation() {
  return useSyncExternalStore(subscribeLocation, selectedWorkoutId);
}
