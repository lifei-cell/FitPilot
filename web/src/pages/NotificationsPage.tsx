import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, CheckCheck, Trophy } from "lucide-react";
import { accessTokenSubject, api } from "../api/client";
import { AppLink } from "../components/AppShell";
import { Empty, PageHeader, Panel } from "../components/PageParts";
import { workoutSummaryHref } from "../features/workout/workoutLocation";
import "../features/notification/notification-list.css";

type Notification = {
  id: number;
  type: string;
  title: string;
  message: string;
  read: boolean;
  createdAt: string;
  workoutId?: number | null;
};

export function NotificationsPage() {
  const client = useQueryClient();
  const queryKey = ["notifications", accessTokenSubject()];
  const items = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<Notification[]>("/notifications", { signal }),
    retry: false,
  });
  const read = useMutation({
    mutationFn: (id?: number) => api(id === undefined ? "/notifications/read-all" : `/notifications/${id}/read`,
      { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey }),
  });
  return (
    <main className="page">
      <PageHeader
        eyebrow="STAY INFORMED"
        title="通知"
        description="个人纪录与训练关键事件集中在这里。"
        action={
          <button type="button" className="secondary-button" disabled={read.isPending || !items.data?.length}
            onClick={() => read.mutate(undefined)}>
            <CheckCheck size={17} />
            全部已读
          </button>
        }
      />
      <Panel>
        {read.isError && <p role="alert" className="form-error">标记已读失败，请重试。</p>}
        {items.isPaused && !items.data ? <p role="status">联网后加载通知。</p>
          : items.isPending ? <p role="status">正在加载通知…</p>
          : items.isError && !items.data ? (
            <div>
              <p role="alert" className="form-error">通知加载失败。</p>
              <button type="button" className="secondary-button" onClick={() => void items.refetch()}>
                重试加载通知
              </button>
            </div>
          ) : items.data?.length ? (
          <ul className="notification-list">
            {items.data.map((item) => (
              <li key={item.id}>
                <span className="notification-icon" aria-hidden="true">
                  {item.type === "PERSONAL_RECORD" ? <Trophy /> : <Bell />}
                </span>
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.message}</p>
                  <time dateTime={item.createdAt}>
                    {new Date(item.createdAt).toLocaleString("zh-CN")}
                  </time>
                  <div className="notification-actions">
                    {item.type === "PERSONAL_RECORD" && typeof item.workoutId === "number" &&
                      Number.isSafeInteger(item.workoutId) && item.workoutId > 0 && (
                      <AppLink className="secondary-button" href={workoutSummaryHref(item.workoutId)}>
                        查看来源训练
                      </AppLink>
                    )}
                    {!item.read && (
                      <button type="button" className="secondary-button" disabled={read.isPending}
                        onClick={() => read.mutate(item.id)}>标记已读</button>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <Empty
            title="暂无通知"
            text="刷新个人纪录时，我们会第一时间告诉你。"
          />
        )}
      </Panel>
    </main>
  );
}
