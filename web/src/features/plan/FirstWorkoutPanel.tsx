import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import type { Workout } from "../../api/types";
import { startFirstWorkout } from "../workout/workoutQueries";
import { toPlanCreateInput } from "./planBuilderModel";
import { hasPresetExercises, planPresetCatalogQuery, planPresets, presetToDraft } from "./planPresets";
import "./first-workout-panel.css";

const frequencies = [...new Set(planPresets.map(({ days }) => days.length))].sort((a, b) => a - b);

export function FirstWorkoutPanel({ disabled, onStarted, onStartError }: {
  disabled: boolean;
  onStarted(workout: Workout): void;
  onStartError(): void;
}) {
  const headingId = useId();
  const [equipment, setEquipment] = useState("");
  const [frequency, setFrequency] = useState("");
  const [selectedName, setSelectedName] = useState("");
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const catalog = useQuery(planPresetCatalogQuery);
  const start = useMutation({
    mutationFn: startFirstWorkout,
    networkMode: "always",
    onSuccess: onStarted,
    onError: onStartError,
  });
  const exercises = catalog.data;
  const choices = planPresets.filter((preset) => (!equipment || preset.equipmentGroup === equipment)
    && (!frequency || preset.days.length === Number(frequency)));
  const available = exercises ? choices.filter((preset) => hasPresetExercises(preset, exercises)) : [];
  const selected = available.find((preset) => preset.name === selectedName) ?? available[0];
  const firstDay = selected?.days[0];

  function confirmStart() {
    if (!selected || !exercises || disabled || start.isPending || catalog.isError) return;
    const body = JSON.stringify(toPlanCreateInput(presetToDraft(selected, exercises)));
    if (attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() };
    start.mutate(attempt.current);
  }

  return (
    <section className="panel content-panel first-workout-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>开始第一练</h2>
      <div className="first-workout-filters">
        <label>可用器械
          <select value={equipment} disabled={start.isPending} onChange={(event) => {
            setEquipment(event.target.value);
            start.reset();
          }}>
            <option value="">不限</option>
            <option value="home">无需器械</option>
            <option value="gym">健身房器械</option>
          </select>
        </label>
        <label>每周可练次数
          <select value={frequency} disabled={start.isPending} onChange={(event) => {
            setFrequency(event.target.value);
            start.reset();
          }}>
            <option value="">不限</option>
            {frequencies.map((count) => <option key={count} value={count}>{count} 次</option>)}
          </select>
        </label>
      </div>
      {catalog.isPending && choices.length > 0 && <p role="status">
        {catalog.isPaused ? "联网后加载预设动作。" : "正在加载预设动作…"}
      </p>}
      {catalog.isError && <p role="alert">
        暂时无法加载预设动作。 <button type="button" className="secondary-button" disabled={catalog.isFetching}
          onClick={() => void catalog.refetch()}>重试加载动作</button>
      </p>}
      {choices.length === 0 ? <p>没有符合这组条件的预设，可以调整筛选或手动建计划。</p> : (
        <div className="first-workout-options" aria-label="可选预设" role="group">
          {choices.map((preset) => (
            <button key={preset.name} type="button" className="first-workout-option"
              aria-pressed={selected === preset} disabled={start.isPending || !available.includes(preset) || catalog.isError}
              onClick={() => { setSelectedName(preset.name); start.reset(); }}>
              <strong>{preset.name}</strong>
              <span>{preset.equipment} · 每周 {preset.days.length} 练 · {preset.durationWeeks} 周</span>
              {exercises && !available.includes(preset) && <span>预设动作暂不可用</span>}
            </button>
          ))}
        </div>
      )}
      {firstDay && exercises && !catalog.isError && (
        <section className="first-workout-preview" aria-label="首练动作">
          <h3>首练 · {firstDay.name}</h3>
          <ul>
            {firstDay.exercises.map((move) => (
              <li key={move.englishName}>
                <strong>{exercises.get(move.englishName)?.name ?? move.englishName}</strong>
                <span>{move.targetSets} 组 × {move.targetRepsMin}–{move.targetRepsMax} 次</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {start.isError && <p className="form-error" role="alert">
        {start.error instanceof ApiError && start.error.code === 50003
          ? "正在处理中，稍后可再次确认。"
          : "暂未能确认开练结果。若仍未显示正在训练，可重试。"}
      </p>}
      <div className="first-workout-actions">
        <button type="button" className="primary-button" onClick={confirmStart}
          disabled={!firstDay || disabled || start.isPending || catalog.isError}>
          {start.isPending ? "正在开练…" : "启用并开始第一练"}
        </button>
        <a className="secondary-button" href="/plans">手动建计划</a>
      </div>
    </section>
  );
}
