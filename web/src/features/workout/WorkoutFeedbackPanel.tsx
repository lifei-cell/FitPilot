import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { accessTokenSubject, api, ApiError } from "../../api/client";
import type { WorkoutFeedback, WorkoutFeedbackInput } from "../../api/types";
import { WorkoutFeedbackForm } from "./WorkoutFeedbackForm";

export function WorkoutFeedbackPanel({ workoutId, heading: Heading }: {
  workoutId: number;
  heading: "h3" | "h4";
}) {
  const titleId = useId();
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const path = `/workouts/${workoutId}/feedback`;
  const queryKey = ["workout-history", "feedback", accessTokenSubject(), workoutId] as const;
  const feedback = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      try {
        return await api<WorkoutFeedback>(path, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === 40001) return null;
        throw error;
      }
    },
    retry: false,
  });
  const save = useMutation({
    mutationFn: (value: WorkoutFeedbackInput) =>
      api<WorkoutFeedback>(path, { method: "PUT", body: JSON.stringify(value) }),
    networkMode: "always",
    onSuccess: async (value) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, value);
      setEditing(false);
    },
  });

  return (
    <section className="workout-completion-feedback" aria-labelledby={titleId}>
      <Heading id={titleId}>训练后反馈</Heading>
      {editing ? (
        <>
          <WorkoutFeedbackForm mode="edit" initialFeedback={feedback.data ?? undefined} busy={save.isPending}
            onSubmit={(value) => save.mutate(value)} onSkip={() => { save.reset(); setEditing(false); }} />
          {save.isError && <p className="form-error" role="alert">反馈未保存，可以重试。</p>}
        </>
      ) : feedback.isPending ? (
        <p role="status">{feedback.isPaused ? "联网后加载反馈。" : "正在加载反馈…"}</p>
      ) : feedback.isError ? (
        <>
          <p className="form-error" role="alert">训练后反馈加载失败。</p>
          <button type="button" className="secondary-button" disabled={feedback.isFetching}
            onClick={() => void feedback.refetch()}>重试加载反馈</button>
        </>
      ) : (
        <>
          {feedback.data ? (
            <>
              <dl><div><dt>疲劳</dt><dd>{feedback.data.fatigueScore}/10</dd></div>
                <div><dt>疼痛</dt><dd>{feedback.data.painScore}/10</dd></div></dl>
              {feedback.data.notes && <p className="workout-feedback-notes">{feedback.data.notes}</p>}
            </>
          ) : <p>这次训练还没有反馈。</p>}
          <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
            {feedback.data ? "编辑反馈" : "补填反馈"}
          </button>
          {save.isSuccess && <p role="status">反馈已保存。</p>}
        </>
      )}
    </section>
  );
}
