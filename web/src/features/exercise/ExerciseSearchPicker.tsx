import { useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { useDeferredValue, useState } from "react";
import type { Exercise } from "../../api/types";
import { exerciseCatalogQuery } from "./exerciseCatalogQuery";
import "./exercise-search-picker.css";

type Props = {
  selectedIds: number[];
  disabled?: boolean;
  onSelect(exercise: Exercise): void;
};

export function ExerciseSearchPicker({ selectedIds, disabled, onSelect }: Props) {
  const [keyword, setKeyword] = useState("");
  const deferredKeyword = useDeferredValue(keyword.trim());
  const results = useQuery({
    ...exerciseCatalogQuery({ size: 20, keyword: deferredKeyword }),
    staleTime: 5 * 60_000,
  });
  const waitingForSearch = deferredKeyword !== keyword.trim();

  return (
    <div className="exercise-picker">
      <label className="exercise-picker-search">
        <Search size={15} aria-hidden="true" />
        <input
          aria-label="搜索动作名称"
          value={keyword}
          maxLength={80}
          placeholder="搜索动作名称，例如：深蹲"
          onChange={(event) => setKeyword(event.target.value)}
        />
      </label>
      <div className="exercise-picker-results">
        {results.isPaused && !results.data ? <p role="status">联网后可搜索动作。</p>
          : (waitingForSearch || results.isPending) && <p role="status">正在加载动作…</p>}
        {!waitingForSearch && results.error && (
          <>
            <p className="form-error" role="alert">动作加载失败。</p>
            <button type="button" disabled={disabled || results.isFetching}
              onClick={() => void results.refetch()}>重试加载动作</button>
          </>
        )}
        {!waitingForSearch && results.data?.items.map((exercise) => {
          const selected = selectedIds.includes(exercise.id);
          return (
            <button
              type="button"
              key={exercise.id}
              disabled={selected || disabled}
              onClick={() => onSelect(exercise)}
            >
              <span>
                <strong>{exercise.name}</strong>
                <small>
                  {exercise.primaryMuscle ?? "综合"} · {exercise.equipment ?? "不限器械"}
                </small>
              </span>
              {selected ? "已添加" : <Plus size={15} aria-hidden="true" />}
            </button>
          );
        })}
        {!waitingForSearch && results.data && results.data.items.length === 0 && (
          <p>没有找到匹配动作。</p>
        )}
      </div>
    </div>
  );
}
