import { skipToken, useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { accessTokenSubject, api } from "../../api/client";
import type { Workout } from "../../api/types";

export const workoutReviewQuestion = "请复盘这次训练，指出完成情况和下次值得关注的一点。";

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

export function useWorkoutReview(owner: string | null) {
  const workoutId = useSyncExternalStore(subscribeLocation, selectedWorkoutId);
  const canLoad = typeof workoutId === "number" && owner !== null;
  const detail = useQuery({
    queryKey: ["workout-history", "coach-review", owner, workoutId],
    queryFn: canLoad ? async ({ signal }) => {
      const workout = await api<Workout>(`/workouts/${workoutId}`, { signal });
      if (accessTokenSubject() !== owner || workout.id !== workoutId) throw new Error("训练无法核对");
      return workout;
    } : skipToken,
    retry: false,
  });
  return {
    attached: workoutId !== undefined,
    workout: !detail.isError && detail.data?.status === "COMPLETED" ? detail.data : undefined,
    loading: canLoad && detail.isPending && !detail.isPaused,
    retry: canLoad && (detail.isError || detail.isPaused) ? () => void detail.refetch() : undefined,
  };
}
