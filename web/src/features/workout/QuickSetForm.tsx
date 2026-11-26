import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { accessTokenSubject } from "../../api/client";
import type { WorkoutExercise, WorkoutSetInput } from "../../api/types";

import { readDraft, saveDraft, clearDraft, type SetDraft } from "./workoutRecoveryStore";
import { previousSetsQuery } from "./workoutQueries";
import "./quick-set-form.css";

const WEIGHT_INCREMENT_KG = 2.5;

type Props = {
  workoutId: number;
  exercise: WorkoutExercise;
  busy: boolean;
  restTimer?: ReactNode;
  onSave(payload: WorkoutSetInput, idempotencyKey: string): Promise<unknown>;
};

/** Suggestions are editable drafts. Only an explicit submit records a completed set. */
export function QuickSetForm({ workoutId, exercise, busy, restTimer, onSave }: Props) {
  const weightInputId = useId();
  const owner = accessTokenSubject();
  const [restoreError] = useState(() => {
    try { if (owner) readDraft(owner, workoutId, exercise.id); return ""; }
    catch (failure) { return (failure as Error).message; }
  });
  const previous = useQuery(previousSetsQuery(workoutId, exercise.id));
  const working = exercise.sets.filter((set) => !set.isWarmup);
  const source = previous.data?.[working.length];
  // Beyond the previous session's length, repeat the most recent current working set.
  const fallback = working.at(-1);
  const suggested = source ?? fallback;
  const [draft, setDraft] = useState<SetDraft | null>(() => {
    try { return owner ? readDraft(owner, workoutId, exercise.id) : null; } catch { return null; }
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  const attempt = useRef({ body: "", key: "" });
  const values = draft ?? { weight: suggested?.weightKg == null ? "" : String(suggested.weightKg),
    reps: suggested?.reps == null ? "" : String(suggested.reps), rpe: "" };
  const disabled = saving || busy;
  const weight = Number(values.weight);
  const reference = source
    ? `沿用上次第 ${working.length + 1} 个正式组：${source.weightKg} kg × ${source.reps} 次（待确认）`
    : fallback ? null
    : previous.isPending ? "正在查找上次记录，可直接手动填写。"
    : previous.isError ? "上次记录加载失败，可手动填写。" : "暂无上次正式组记录，请填写第一组。";

  function edit(next: { weight: string; reps: string; rpe: string }) {
    const updated = { ...next, id: crypto.randomUUID() };
    setDraft(updated);
    try {
      if (owner) saveDraft(owner, workoutId, exercise.id, updated);
      setError("");
    } catch (failure) { setError((failure as Error).message); }
  }

  function adjustWeight(delta: number) {
    const nextWeight = Number(Math.max(0, weight + delta).toFixed(2));
    edit({ ...values, weight: String(nextWeight) });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || busy) return;
    locked.current = true;
    setSaving(true);
    setError("");
    const payload: WorkoutSetInput = { weightKg: Number(values.weight), reps: Number(values.reps),
      isWarmup: false, isFailure: false };
    if (values.rpe !== "") payload.rpe = Number(values.rpe);
    try {
      const body = JSON.stringify(payload);
      if (attempt.current.body !== body) attempt.current = { body, key: draft?.id ?? crypto.randomUUID() };
      if (owner) saveDraft(owner, workoutId, exercise.id, { ...values, id: attempt.current.key });
      await onSave(payload, attempt.current.key);
      if (owner) clearDraft(owner, workoutId, exercise.id, attempt.current.key);
      attempt.current = { body: "", key: "" };
      setDraft(null);
    } catch (failure) {
      setDraft({ ...values, id: attempt.current.key || draft?.id || crypto.randomUUID() });
      setError(failure instanceof Error ? failure.message : "保存失败，请重试");
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }

  return (
    <section className="quick-set" aria-label={`${exercise.exerciseName} 快速记组`}>
      {reference && <p className="quick-set-reference">{reference}</p>}
      <form className="quick-set-form" onSubmit={submit}>
        <div className="quick-set-weight">
          <div className="quick-set-weight-heading">
            <label htmlFor={weightInputId}>重量 kg</label>
            {fallback?.weightKg != null && (
              <button type="button" className="secondary-button" disabled={disabled}
                onClick={() => edit({ ...values, weight: String(fallback.weightKg), reps: String(fallback.reps) })}>
                沿用上组
              </button>
            )}
          </div>
          <div className="quick-set-weight-controls">
            <button type="button" className="secondary-button" aria-label={`减重 ${WEIGHT_INCREMENT_KG} kg`}
              disabled={disabled || !Number.isFinite(weight) || weight <= 0}
              onClick={() => adjustWeight(-WEIGHT_INCREMENT_KG)}>−{WEIGHT_INCREMENT_KG}</button>
            <input id={weightInputId} name="weight" type="number" inputMode="decimal" step=".01" min="0" placeholder="重量 kg" required
              value={values.weight} disabled={disabled} onChange={(e) => edit({ ...values, weight: e.target.value })} />
            <button type="button" className="secondary-button" aria-label={`加重 ${WEIGHT_INCREMENT_KG} kg`}
              disabled={disabled || !Number.isFinite(weight)} onClick={() => adjustWeight(WEIGHT_INCREMENT_KG)}>+{WEIGHT_INCREMENT_KG}</button>
          </div>
        </div>
        <label>次数
          <input name="reps" type="number" inputMode="numeric" min="1" step="1" placeholder="次数" required
            value={values.reps} disabled={disabled} onChange={(e) => edit({ ...values, reps: e.target.value })} />
        </label>
        <label>RPE <small>可选</small>
          <input aria-label="RPE" name="rpe" type="number" inputMode="decimal" min="1" max="10" step=".5" placeholder="RPE"
            value={values.rpe} disabled={disabled} onChange={(e) => edit({ ...values, rpe: e.target.value })} />
        </label>
        <button type="submit" className="primary-button quick-set-submit" disabled={disabled}>
          {saving ? "保存中…" : suggested ? "完成一组" : "记录一组"}
        </button>
      </form>
      {owner && draft && !error && <small className="quick-set-reference">填写内容已保存到本机</small>}
      <p role="status" aria-label={`${exercise.exerciseName} 记组状态`} className="quick-set-status">
        {fallback && `第 ${fallback.setNumber} 组 · ${fallback.weightKg ?? "—"} kg × ${fallback.reps} 次 · ${fallback.localOperationId ? "已存本机，待同步" : "已同步"}`}
      </p>
      {(error || restoreError) && <p role="alert" className="form-error">{error || restoreError}</p>}
      {restTimer}
    </section>
  );
}
