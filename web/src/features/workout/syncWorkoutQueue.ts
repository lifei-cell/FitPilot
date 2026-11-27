import { accessTokenSubject, api, ApiError } from "../../api/client";
import type { Workout, WorkoutSet } from "../../api/types";
import {
  acknowledge, operations, recordSyncConflict, saveSnapshot, snapshot, syncConflict, type SetOperation,
} from "./workoutRecoveryStore";

const running = new Map<string, { promise: Promise<void>; workoutId?: number }>();
const conflictStatuses = new Set([400, 403, 404, 409, 422]);

/** A lost HTTP acknowledgement is safe to retry: the operation ID is persisted before sending. */
async function send(owner: string, operation: SetOperation) {
  if (accessTokenSubject() !== owner) throw new Error("请登录原账户后继续同步，本机记录已保留。");
  await api<WorkoutSet>(`/workouts/${operation.workoutId}/exercises/${operation.exerciseId}/sets`, {
    method: "POST", body: JSON.stringify(operation.payload), signal: AbortSignal.timeout(15_000),
    headers: { "Client-Operation-Id": operation.id },
  });
  if (accessTokenSubject() !== owner) return;
  // Read server truth before removing the local operation, including edits made elsewhere.
  const current = await api<Workout>(`/workouts/${operation.workoutId}`, { signal: AbortSignal.timeout(15_000) });
  if (accessTokenSubject() !== owner) return;
  // A background acknowledgement must not replace another workout's active snapshot.
  if (snapshot(owner)?.id === current.id) saveSnapshot(owner, current);
  acknowledge(owner, operation);
}

export function syncWorkoutQueue(owner: string, { retryConflicts = false, workoutId }: {
  retryConflicts?: boolean;
  workoutId?: number;
} = {}): Promise<void> {
  const existing = running.get(owner);
  if (existing && !retryConflicts && existing.workoutId === workoutId) return existing.promise;
  const run = async () => {
    const blockedWorkouts = new Set<number>();
    while (navigator.onLine && accessTokenSubject() === owner) {
      const operation = operations(owner, workoutId).find(({ workoutId }) =>
        !blockedWorkouts.has(workoutId) && (retryConflicts || syncConflict(owner, workoutId) === null));
      if (!operation) return;
      try {
        await send(owner, operation);
      } catch (error) {
        if (!(error instanceof ApiError) || !conflictStatuses.has(error.status)) throw error;
        if (accessTokenSubject() !== owner) return;
        // Preserve order within the failed workout while draining other workouts.
        blockedWorkouts.add(operation.workoutId);
        recordSyncConflict(owner, operation.workoutId, error.message);
      }
    }
  };
  const withLock = async () => {
    if (navigator.locks) await navigator.locks.request(`fitpilot-workout-sync:${owner}`, run);
    else await run();
  };
  // Explicit retries and subsequent background drains each keep their own scope.
  const promise = (existing ? existing.promise.then(withLock, withLock) : withLock()).finally(() => {
    if (running.get(owner)?.promise === promise) running.delete(owner);
  });
  running.set(owner, { promise, workoutId });
  return promise;
}
