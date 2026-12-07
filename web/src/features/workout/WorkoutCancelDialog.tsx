import { useId, useLayoutEffect, useRef } from "react";
import "./workout-cancel-dialog.css";

type Props = {
  workoutName: string;
  busy: boolean;
  canConfirm: boolean;
  failed: boolean;
  onDismiss(): void;
  onConfirm(): void;
};

export function WorkoutCancelDialog({ workoutName, busy, canConfirm, failed, onDismiss, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} className="workout-cancel-dialog" role="alertdialog"
      aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}>
      <h2 id={titleId}>取消本次训练？</h2>
      <p id={descriptionId}>「{workoutName}」将结束。已记录的组仍可在训练历史中查看。</p>
      {failed && <p className="form-error" role="alert">暂时无法取消训练，请重试。</p>}
      {!busy && !canConfirm && <p role="status">请返回训练页，检查网络、待同步记录或草稿。</p>}
      <div className="workout-cancel-actions">
        <button type="button" className="primary-button compact" disabled={busy} onClick={onDismiss}>继续训练</button>
        <button type="button" className="secondary-button danger" disabled={!canConfirm}
          onClick={onConfirm}>{busy ? "正在取消…" : "确认取消训练"}</button>
      </div>
    </dialog>
  );
}
