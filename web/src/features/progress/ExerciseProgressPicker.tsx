import { useQuery } from "@tanstack/react-query";
import { useDeferredValue, useState } from "react";
import { exerciseCatalogQuery } from "../exercise/exerciseCatalogQuery";

export const progressExercisePageSize = 30;

export function ExerciseProgressPicker({ exerciseId, exerciseName, onSelect }: {
  exerciseId: number | null | undefined;
  exerciseName?: string;
  onSelect: (exerciseId: number) => void;
}) {
  const [search, setSearch] = useState({ keyword: "", page: 1 });
  const deferred = useDeferredValue(search);
  const results = useQuery({
    ...exerciseCatalogQuery({ size: progressExercisePageSize, keyword: deferred.keyword.trim(), page: deferred.page }),
    retry: false,
  });
  const updating = search !== deferred;
  const options = updating || results.isError ? [] : results.data?.items ?? [];
  const pages = updating ? 0 : results.data?.pages ?? 0;

  return (
    <div className="exercise-progress-picker">
      <input type="search" aria-label="搜索力量趋势动作" placeholder="搜索中文或英文动作名" maxLength={80}
        value={search.keyword} onChange={(event) => setSearch({ keyword: event.target.value, page: 1 })} />
      <select aria-label="选择力量趋势动作" value={exerciseId ?? ""}
        onChange={(event) => onSelect(Number(event.target.value))}>
        {exerciseId == null && <option value="" disabled>选择动作</option>}
        {exerciseId != null && !options.some((option) => option.id === exerciseId) && (
          <option value={exerciseId}>{exerciseName ?? `动作 #${exerciseId}`}</option>
        )}
        {options.map((option) => <option value={option.id} key={option.id}>{option.name}</option>)}
      </select>
      {(updating || results.isPending) && (
        <p role="status">{results.isPaused ? "联网后加载动作。" : "正在加载动作…"}</p>
      )}
      {!updating && results.isError && (
        <p className="form-error" role="alert">动作列表加载失败。{" "}
          <button type="button" className="secondary-button" disabled={results.isFetching}
            onClick={() => void results.refetch()}>重试加载动作</button>
        </p>
      )}
      {!updating && results.isSuccess && options.length === 0 && (
        <p role="status">{search.keyword.trim() ? "没有找到匹配动作。" : "暂无可选动作。"}</p>
      )}
      {(pages > 1 || search.page > 1) && (
        <nav className="exercise-progress-pagination" aria-label="力量趋势动作分页">
          <button type="button" className="secondary-button" disabled={search.page === 1 || updating}
            onClick={() => setSearch({ ...search, page: search.page - 1 })}>上一页</button>
          <span role="status">第 {search.page} 页{pages > 0 && ` / 共 ${pages} 页`}</span>
          <button type="button" className="secondary-button" disabled={search.page >= pages || updating || results.isError}
            onClick={() => setSearch({ ...search, page: search.page + 1 })}>下一页</button>
        </nav>
      )}
    </div>
  );
}
