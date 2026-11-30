import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "../../api/client";
import { AppLink } from "../../components/AppShell";
import { workoutSummaryHref } from "../workout/workoutLocation";

type PersonalRecord = {
  id: number;
  recordType: string;
  weightKg?: number | null;
  estimated1rm?: number | null;
  reps?: number | null;
  workoutId?: number | null;
  achievedAt: string;
};

const recordTypes = [
  ["MAX_WEIGHT", "最大重量"],
  ["ESTIMATED_1RM", "预估 1RM"],
  ["MAX_VOLUME", "单组最大训练量"],
  ["THREE_RM", "3 次最大重量"],
  ["FIVE_RM", "5 次最大重量"],
  ["EIGHT_RM", "8 次最大重量"],
  ["TEN_RM", "10 次最大重量"],
] as const;

const scoreFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

function recordScore({ recordType, estimated1rm, weightKg, reps }: PersonalRecord) {
  if (recordType === "MAX_VOLUME") {
    return weightKg == null || reps == null ? "—" : `${scoreFormat.format(weightKg * reps)} kg × 次`;
  }
  const weight = recordType === "ESTIMATED_1RM" ? estimated1rm : weightKg;
  return weight == null ? "—" : `${scoreFormat.format(weight)} kg`;
}

export function ExercisePersonalRecords({ owner, exerciseId }: { owner: string | null; exerciseId: number }) {
  const query = useQuery({
    queryKey: ["personal-records", owner, exerciseId],
    queryFn: ({ signal }) => api<PersonalRecord[]>(`/personal-records/exercises/${exerciseId}`, { signal }),
    retry: false,
    staleTime: 0,
  });
  if (query.error instanceof ApiError && query.error.status === 404 && query.error.code === 20001) return null;

  const records = recordTypes.flatMap(([type, label]) => {
    const record = query.data?.find((item) => item.recordType === type);
    return record ? [{ label, record }] : [];
  });

  return (
    <section className="exercise-personal-records" aria-labelledby="exercise-personal-records-heading">
      <h3 id="exercise-personal-records-heading">个人纪录</h3>
      {query.isPaused && !query.data ? <p role="status">联网后加载个人纪录。</p>
        : query.isPending ? <p role="status">正在加载个人纪录…</p>
        : query.isError ? (
          <p className="form-error" role="alert">个人纪录加载失败。{" "}
            <button className="secondary-button" type="button" disabled={query.isFetching}
              onClick={() => void query.refetch()}>重试加载纪录</button>
          </p>
        ) : records.length === 0 ? <p role="status">该动作暂无个人纪录。</p>
        : (
          <ul>
            {records.map(({ label, record }) => (
              <li key={record.id}>
                <h4>{label}</h4>
                <strong>{recordScore(record)}</strong>
                <time dateTime={record.achievedAt}>{record.achievedAt.slice(0, 10)}</time>
                {typeof record.workoutId === "number" && Number.isSafeInteger(record.workoutId) && record.workoutId > 0 && (
                  <AppLink href={workoutSummaryHref(record.workoutId)} aria-label={`查看来源训练（${label}）`}>
                    查看来源训练
                  </AppLink>
                )}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
