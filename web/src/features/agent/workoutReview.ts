import { useQuery } from "@tanstack/react-query";
import { useWorkoutIdFromLocation } from "../workout/workoutLocation";
import { workoutDetailQuery } from "../workout/workoutQueries";

export const workoutReviewQuestion = "请复盘这次训练，指出完成情况和下次值得关注的一点。";

export function useWorkoutReview(owner: string | null) {
  const workoutId = useWorkoutIdFromLocation();
  const canLoad = typeof workoutId === "number" && owner !== null;
  const detail = useQuery(workoutDetailQuery(owner, workoutId));
  return {
    attached: workoutId !== undefined,
    workout: !detail.isError && detail.data?.status === "COMPLETED" ? detail.data : undefined,
    loading: canLoad && detail.isPending && !detail.isPaused,
    retry: canLoad && (detail.isError || detail.isPaused) ? () => void detail.refetch() : undefined,
  };
}
