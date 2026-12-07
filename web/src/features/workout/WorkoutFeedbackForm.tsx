import { useState, type FormEvent } from "react";
import type { WorkoutFeedbackInput } from "../../api/types";

type Props = {
  busy: boolean;
  mode?: "complete" | "edit";
  initialFeedback?: WorkoutFeedbackInput;
  review?: {
    remainingSets: number;
    submitting: boolean;
    error?: string;
    onContinue(): void;
  };
  onSubmit(feedback: WorkoutFeedbackInput): void;
  onSkip(): void;
};

export function WorkoutFeedbackForm({ busy, mode = "complete", initialFeedback, review, onSubmit, onSkip }: Props) {
  const [fatigue, setFatigue] = useState(initialFeedback?.fatigueScore ?? 5);
  const [pain, setPain] = useState(initialFeedback?.painScore ?? 0);
  const completesWorkout = mode === "complete";
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    onSubmit({ fatigueScore: fatigue, painScore: pain, notes: String(data.get("notes")).trim() || undefined });
  }
  return (
    <form className="workout-feedback" onSubmit={submit}>
      {completesWorkout && <div>
        <strong>训练后反馈</strong>
        <small>用于生成可解释的计划调整建议，可跳过。</small>
        {review && review.remainingSets > 0 && (
          <p>还有 {review.remainingSets} 个计划组未完成。现在结束会保存已记录的组。</p>
        )}
        {review?.error && <p className="form-error" role="alert">{review.error}</p>}
      </div>}
      <label>疲劳 {fatigue}/10<input aria-label="疲劳" type="range" min="1" max="10" value={fatigue}
        disabled={busy} onChange={(e) => setFatigue(Number(e.target.value))} /></label>
      <label>疼痛 {pain}/10<input aria-label="疼痛" type="range" min="0" max="10" value={pain}
        disabled={busy} onChange={(e) => setPain(Number(e.target.value))} /></label>
      <textarea name="notes" aria-label="训练备注" maxLength={1000} disabled={busy}
        defaultValue={initialFeedback?.notes ?? ""} placeholder="可选：记录不适位置、恢复状态或其他感受" />
      <div className="action-row">
        {review && <button type="button" className="secondary-button" disabled={review.submitting}
          onClick={review.onContinue}>继续训练</button>}
        <button type="button" className="secondary-button" disabled={busy} onClick={onSkip}>
          {completesWorkout ? "跳过并完成" : "取消修改"}
        </button>
        <button className="primary-button compact" disabled={busy}>
          {completesWorkout ? "提交并完成" : busy ? "保存中…" : "保存反馈"}
        </button>
      </div>
    </form>
  );
}
