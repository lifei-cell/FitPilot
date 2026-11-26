import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CalendarDays,
  Clock3,
  Dumbbell,
  Trophy,
} from "lucide-react";
import { accessTokenSubject, api, ApiError } from "../api/client";
import type { Workout } from "../api/types";
import { navigate } from "../components/AppShell";
import { activePlanQuery } from "../features/plan/activePlanQuery";
import { FirstWorkoutPanel } from "../features/plan/FirstWorkoutPanel";
import { nextPlanDay, startWorkout, workoutPlanProgressQuery } from "../features/workout/workoutQueries";

type Overview = {
  workoutsThisWeek: number;
  trainingDurationMinutes: number;
  trainingVolume: number;
  personalRecords: number;
};
export function DashboardPage() {
  const client = useQueryClient();
  const owner = accessTokenSubject();
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => api<Overview>("/analytics/overview"),
  });
  const plan = useQuery(activePlanQuery);
  const workout = useQuery({
    queryKey: ["active-workout", "dashboard"],
    queryFn: async ({ signal }) => {
      try {
        return await api<Workout>("/workouts/active/current", { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === 40001) return null;
        throw error;
      }
    },
    retry: false,
  });
  const noActiveWorkout = workout.data === null;
  const activePlan = plan.data;
  const showFirstWorkout = noActiveWorkout && activePlan === null;
  const progress = useQuery(workoutPlanProgressQuery(noActiveWorkout ? activePlan?.id : undefined));
  const recommendation = progress.data && activePlan && nextPlanDay(activePlan.days, progress.data.lastCompletedDayId);
  const start = useMutation({
    mutationFn: ({ planId, dayId }: { planId: number; dayId: number }) => startWorkout(planId, dayId),
    networkMode: "always",
    onSuccess: showStartedWorkout,
    onError: refreshWorkoutEntry,
  });
  const currentWorkout = workout.data;
  const data = overview.data ?? {
    workoutsThisWeek: 0,
    trainingDurationMinutes: 0,
    trainingVolume: 0,
    personalRecords: 0,
  };

  function showStartedWorkout(started: Workout) {
    if (accessTokenSubject() !== owner) return;
    client.setQueryData(["active-workout"], started);
    client.setQueryData(["active-workout", "dashboard"], started);
    void client.invalidateQueries({ queryKey: ["workout-history"] });
    if (location.pathname === "/") navigate("/workouts");
  }

  function refreshWorkoutEntry() {
    void client.invalidateQueries({ queryKey: ["active-workout"] });
    void client.invalidateQueries({ queryKey: activePlanQuery.queryKey });
  }
  return (
    <main className="page dashboard">
      <header className="page-header">
        <div>
          <p className="eyebrow">YOUR TRAINING COMMAND CENTER</p>
          <h1>今天，继续向上。</h1>
          <p className="subtle">用完成的每一组，积累下一次突破。</p>
        </div>
        {!showFirstWorkout && <span className="date-chip">
          <CalendarDays size={16} />
          本周训练概览
        </span>}
      </header>
      {showFirstWorkout && <FirstWorkoutPanel disabled={workout.isFetching || plan.isFetching}
        onStarted={(started) => {
          if (accessTokenSubject() !== owner) return;
          void client.invalidateQueries({ queryKey: ["plans"] });
          void client.invalidateQueries({ queryKey: activePlanQuery.queryKey });
          showStartedWorkout(started);
        }}
        onStartError={refreshWorkoutEntry} />}
      {!showFirstWorkout && <section className="metric-grid">
        <Metric
          icon={<Dumbbell />}
          label="本周训练"
          value={String(data.workoutsThisWeek)}
          unit="次"
        />
        <Metric
          icon={<Clock3 />}
          label="训练时长"
          value={String(data.trainingDurationMinutes)}
          unit="分钟"
        />
        <Metric
          icon={<ArrowUpRight />}
          label="总训练量"
          value={Number(data.trainingVolume).toLocaleString()}
          unit="kg"
        />
        <Metric
          icon={<Trophy />}
          label="新个人纪录"
          value={String(data.personalRecords)}
          unit="项"
          accent
        />
      </section>}
      {!showFirstWorkout && <section className="dashboard-grid">
        <article className="hero-card">
          <p className="eyebrow">NEXT SESSION</p>
          <h2>
            {currentWorkout ? "训练正在进行" : recommendation?.name ?? plan.data?.name ?? "训练计划"}
          </h2>
          <p>
            {currentWorkout
              ? `${currentWorkout.name} · 已加载 ${currentWorkout.exercises.length} 个动作`
              : recommendation
                ? `第 ${recommendation.dayNumber} 练 · ${recommendation.exercises.length} 个动作`
              : plan.data
                ? `每周 ${plan.data.daysPerWeek} 练 · ${plan.data.goal}`
                : "从训练预设开始，或自定义计划。"}
          </p>
          <div className="action-row dashboard-workout-actions">
            {recommendation && activePlan && (
              <button type="button" className="primary-button inline"
                disabled={start.isPending || workout.isFetching || plan.isFetching || plan.isError}
                onClick={() => start.mutate({ planId: activePlan.id, dayId: recommendation.id })}>
                {start.isPending ? "正在开练…" : "开始下一练"}<ArrowUpRight size={18} />
              </button>
            )}
            <a className={recommendation ? "secondary-button" : "primary-button inline"}
              href={currentWorkout || plan.data ? "/workouts" : "/plans"}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                navigate(currentWorkout || plan.data ? "/workouts" : "/plans");
              }}>
              {currentWorkout ? "继续训练" : plan.data ? "选择训练日" : "查看计划"}
            </a>
          </div>
          {start.isError && !currentWorkout && <p role="alert">未能开始训练，请联网后重试或手动选择训练日。</p>}
          <div className="hero-number">
            {plan.data?.daysPerWeek ?? "—"}
            <small>DAYS / WEEK</small>
          </div>
        </article>
        <article className="panel">
          <div className="panel-title">
            <div>
              <p className="eyebrow">ACTIVE PLAN</p>
              <h3>{plan.data?.name ?? "当前训练计划"}</h3>
            </div>
            <CalendarDays />
          </div>
          {plan.isPending && <p role="status">正在加载训练计划…</p>}
          {plan.isError && (
            <div role="alert">
              <p className="form-error">暂时无法加载训练计划。</p>
              <button
                className="secondary-button"
                disabled={plan.isFetching}
                onClick={() => void plan.refetch()}
              >
                重试加载
              </button>
            </div>
          )}
          {plan.data === null && !plan.isError && <p>暂无激活计划</p>}
          {plan.data && (
            <ol className="dashboard-plan-days" aria-label="计划训练日">
              {plan.data.days.map((day) => (
                <li key={day.id}>
                  <span>第 {day.dayNumber} 练</span>
                  <strong>{day.name}</strong>
                </li>
              ))}
            </ol>
          )}
        </article>
      </section>}
    </main>
  );
}

function Metric({
  icon,
  label,
  value,
  unit,
  accent = false,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  unit: string;
  accent?: boolean;
}) {
  return (
    <article className={`metric-card ${accent ? "accent" : ""}`}>
      <span className="metric-icon">{icon}</span>
      <p>{label}</p>
      <strong>
        {value}
        <small>{unit}</small>
      </strong>
    </article>
  );
}
