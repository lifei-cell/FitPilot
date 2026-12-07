import { describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../../test/server";
import { storeToken } from "../../api/client";
import type { Workout } from "../../api/types";
import {
  enqueue, operations, readDraft, readRestTimer, recordSyncConflict, saveDraft, saveRestTimer, saveSnapshot,
  snapshot, syncConflict, withPending,
} from "./workoutRecoveryStore";
import { syncWorkoutQueue } from "./syncWorkoutQueue";

const workout: Workout = { id: 7, name: "卧推", status: "IN_PROGRESS", startedAt: "2026-09-12T08:00:00Z",
  exercises: [{ id: 71, exerciseId: 1, exerciseName: "卧推", sequence: 1, sets: [] }] };
const payload = { weightKg: 60, reps: 10, isWarmup: false, isFailure: false };
function login() { storeToken("header.eyJzdWIiOiI5OSJ9.signature"); }

describe("workout recovery", () => {
  it("restores drafts and immutable queued sets within the original account only", () => {
    saveSnapshot("99", workout);
    const id = crypto.randomUUID();
    saveDraft("99", 7, 71, { id, weight: "62.5", reps: "", rpe: "" });
    expect(readDraft("99", 7, 71)?.weight).toBe("62.5");
    expect(snapshot("other")).toBeNull();
    expect(readDraft("other", 7, 71)).toBeNull();
    enqueue("99", 7, 71, id, payload, "卧推");
    enqueue("99", 7, 71, id, payload);
    expect(operations("99")).toHaveLength(1);
    expect(operations("99")[0].exerciseName).toBe("卧推");
    expect(readDraft("99", 7, 71)).toBeNull();
    expect(withPending(snapshot("99")!, operations("99")).exercises[0].sets[0].localOperationId).toBe(id);
    const confirmed = { ...workout, exercises: [{ ...workout.exercises[0],
      sets: [{ ...payload, id: 701, setNumber: 1, clientOperationId: id }] }] };
    expect(withPending(confirmed, operations("99")).exercises[0].sets).toHaveLength(1);
    expect(() => enqueue("99", 7, 71, id, { ...payload, reps: 8 })).toThrow(/核对/);
  });

  it("does not claim local success when storage is full", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try { expect(() => enqueue("99", 7, 71, crypto.randomUUID(), payload)).toThrow(/保存失败/); }
    finally { write.mockRestore(); }
    expect(operations("99")).toHaveLength(0);
  });

  it("restores the original timer for the same account and clears it on dismissal", () => {
    const rest = { workoutId: 7, exerciseId: 71, durationSeconds: 90, endsAt: Date.parse("2026-09-12T08:01:30Z") };
    saveRestTimer("99", rest);
    expect(readRestTimer("99")).toEqual(rest);
    expect(readRestTimer("100")).toBeNull();
    saveRestTimer("99", null);
    expect(readRestTimer("99")).toBeNull();
  });

  it("ignores unreadable timer data and keeps storage failures out of set recording", () => {
    const read = vi.spyOn(Storage.prototype, "getItem").mockReturnValue("invalid JSON");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      expect(readRestTimer("99")).toBeNull();
      expect(() => saveRestTimer("99", { workoutId: 7, exerciseId: 71, durationSeconds: 90, endsAt: 90000 })).not.toThrow();
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it("replays a lost acknowledgement with the same operation id and reconciles server truth", async () => {
    login();
    saveSnapshot("99", workout);
    const id = crypto.randomUUID();
    enqueue("99", 7, 71, id, payload);
    const ids: string[] = [];
    server.use(
      http.post("/api/v1/workouts/7/exercises/71/sets", ({ request }) => {
        ids.push(request.headers.get("Client-Operation-Id")!);
        return ids.length === 1 ? HttpResponse.error() : HttpResponse.json({ code: 0, data: { id: 701 } });
      }),
      http.get("/api/v1/workouts/7", () => HttpResponse.json({ code: 0, data: { ...workout,
        exercises: [{ ...workout.exercises[0], sets: [{ ...payload, id: 701, setNumber: 1 }] }],
      } })),
    );
    await expect(syncWorkoutQueue("99")).rejects.toThrow();
    expect(operations("99")).toHaveLength(1);
    await syncWorkoutQueue("99");
    expect(ids).toEqual([id, id]);
    expect(operations("99")).toHaveLength(0);
    expect(snapshot("99")?.exercises[0].sets).toHaveLength(1);
  });

  it("keeps conflicting records and never sends them under another account", async () => {
    login();
    enqueue("99", 7, 71, crypto.randomUUID(), payload);
    let requests = 0;
    server.use(http.post("/api/v1/workouts/7/exercises/71/sets", () => {
      requests++;
      return HttpResponse.json({ code: 30003, message: "训练已结束" }, { status: 409 });
    }));
    await syncWorkoutQueue("99");
    expect(syncConflict("99", 7)).toBe("训练已结束");
    expect(operations("99")).toHaveLength(1);
    storeToken("header.eyJzdWIiOiIxMDAifQ.signature");
    await syncWorkoutQueue("99");
    expect(requests).toBe(1);
  });

  it("preserves order within a blocked workout and drains other workouts", async () => {
    login();
    saveSnapshot("99", workout);
    const activeId = "00000000-0000-4000-8000-000000000003";
    const oldIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    for (const id of oldIds) enqueue("99", 6, 61, id, payload);
    enqueue("99", 7, 71, activeId, payload);

    const sent: string[] = [];
    let conflict = true;
    server.use(
      http.post("/api/v1/workouts/:id/exercises/:exercise/sets", ({ params, request }) => {
        sent.push(request.headers.get("Client-Operation-Id")!);
        if (params.id === "6" && conflict) {
          return HttpResponse.json({ code: 40002, message: "训练已结束" }, { status: 409 });
        }
        return HttpResponse.json({ code: 0, data: { id: 701 } });
      }),
      http.get("/api/v1/workouts/:id", ({ params }) =>
        HttpResponse.json({ code: 0, data: { ...workout, id: Number(params.id) } })),
    );

    await syncWorkoutQueue("99");
    expect(sent).toEqual([oldIds[0], activeId]);
    expect(operations("99").map(({ id }) => id)).toEqual(oldIds);
    expect(syncConflict("99", 6)).toBe("训练已结束");
    expect(syncConflict("100", 6)).toBeNull();

    await syncWorkoutQueue("99");
    expect(sent).toHaveLength(2);
    await syncWorkoutQueue("99", { retryConflicts: true });
    expect(sent).toEqual([oldIds[0], activeId, oldIds[0]]);
    expect(operations("99")).toHaveLength(2);

    conflict = false;
    await syncWorkoutQueue("99", { retryConflicts: true });
    expect(sent.slice(-2)).toEqual(oldIds);
    expect(operations("99")).toEqual([]);
    expect(syncConflict("99", 6)).toBeNull();
    expect(snapshot("99")?.id).toBe(7);
  });

  it("runs a scoped retry after an in-flight background sync and leaves other paused workouts alone", async () => {
    login();
    const selected = crypto.randomUUID();
    const untouched = crypto.randomUUID();
    const active = crypto.randomUUID();
    const newlyQueued = crypto.randomUUID();
    enqueue("99", 5, 51, untouched, payload);
    enqueue("99", 6, 61, selected, payload);
    enqueue("99", 7, 71, active, payload);
    recordSyncConflict("99", 5, "同步暂停");
    recordSyncConflict("99", 6, "同步暂停");
    let markStarted!: () => void;
    let release!: () => void;
    let markRetryStarted!: () => void;
    let releaseRetry!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const responseReady = new Promise<void>((resolve) => { release = resolve; });
    const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
    const retryResponseReady = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const sent: string[] = [];
    server.use(
      http.post("/api/v1/workouts/:id/exercises/:exercise/sets", async ({ params, request }) => {
        sent.push(request.headers.get("Client-Operation-Id")!);
        if (params.id === "7") {
          markStarted();
          await responseReady;
        }
        if (params.id === "6") {
          markRetryStarted();
          await retryResponseReady;
        }
        return HttpResponse.json({ code: 0, data: { id: 701 } });
      }),
      http.get("/api/v1/workouts/:id", ({ params }) =>
        HttpResponse.json({ code: 0, data: { ...workout, id: Number(params.id) } })),
    );

    const background = syncWorkoutQueue("99");
    await started;
    const retry = syncWorkoutQueue("99", { retryConflicts: true, workoutId: 6 });
    release();
    await retryStarted;
    enqueue("99", 8, 81, newlyQueued, payload);
    const drain = syncWorkoutQueue("99");
    releaseRetry();
    await Promise.all([background, retry, drain]);

    expect(sent).toEqual([active, selected, newlyQueued]);
    expect(operations("99").map(({ id }) => id)).toEqual([untouched]);
    expect(syncConflict("99", 6)).toBeNull();
    expect(syncConflict("99", 5)).toBe("同步暂停");
  });
});
