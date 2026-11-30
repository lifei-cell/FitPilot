import { useId, useState, type FormEvent } from "react";
import type { WorkoutHistoryFilter } from "./workoutQueries";

export function WorkoutHistoryFilters({ onApply }: { onApply: (filter: WorkoutHistoryFilter) => void }) {
  const rangeErrorId = useId();
  const [invalidRange, setInvalidRange] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const startDate = String(values.get("startDate") ?? "");
    const endDate = String(values.get("endDate") ?? "");
    if (startDate && endDate && startDate > endDate) {
      setInvalidRange(true);
      return;
    }
    onApply({ startDate, endDate, status: String(values.get("status") ?? "") });
  }

  return (
    <form className="workout-history-filters" aria-label="筛选训练历史"
      onSubmit={submit} onChange={() => setInvalidRange(false)}
      onReset={() => { setInvalidRange(false); onApply({}); }}>
      <label>
        训练状态
        <select name="status">
          <option value="">全部状态</option>
          <option value="COMPLETED">已完成</option>
          <option value="CANCELLED">已取消</option>
          <option value="IN_PROGRESS">进行中</option>
        </select>
      </label>
      <label>
        开始日期
        <input name="startDate" type="date" max="9999-12-31" aria-invalid={invalidRange}
          aria-describedby={invalidRange ? rangeErrorId : undefined} />
      </label>
      <label>
        结束日期
        <input name="endDate" type="date" max="9999-12-31" aria-invalid={invalidRange}
          aria-describedby={invalidRange ? rangeErrorId : undefined} />
      </label>
      {invalidRange && <p id={rangeErrorId} className="form-error" role="alert">开始日期不能晚于结束日期。</p>}
      <div className="action-row">
        <button type="submit" className="secondary-button">应用筛选</button>
        <button type="reset" className="secondary-button">清除筛选</button>
      </div>
    </form>
  );
}
