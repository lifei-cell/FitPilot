import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { renderWithQueryClient } from "../test/render";
import { server } from "../test/server";
import { nextPlanDay } from "../features/workout/workoutQueries";
import { DashboardPage } from "./DashboardPage";

const days = [
  { id: 12, dayNumber: 2, name: "卧推日", exercises: [] },
  { id: 11, dayNumber: 1, name: "深蹲日", exercises: [] },
];

describe("DashboardPage", () => {
  it("renders metrics, the active plan, and an in-progress workout", async () => {
    server.use(
      http.get("/api/v1/analytics/overview", () => HttpResponse.json({ code: 0, message: "success", data: {
        workoutsThisWeek: 3, trainingDurationMinutes: 180, trainingVolume: 12500, personalRecords: 2,
      } })),
      http.get("/api/v1/training-plans/active/current", () => HttpResponse.json({ code: 0, message: "success", data: {
        id: 1, name: "力量进阶", goal: "STRENGTH", daysPerWeek: 2,
        days: [
          { id: 11, dayNumber: 1, name: "深蹲日", exercises: [] },
          { id: 12, dayNumber: 2, name: "卧推日", exercises: [] },
        ],
      } })),
      http.get("/api/v1/workouts/active/current", () => HttpResponse.json({ code: 0, message: "success", data: {
        id: 7, name: "深蹲日", startedAt: "2026-09-02T08:00:00Z", exercises: [{ id: 1 }],
      } })),
    );
    renderWithQueryClient(<DashboardPage />);

    expect(await screen.findByText("训练正在进行")).toBeInTheDocument();
    expect(screen.getByText("12,500")).toBeInTheDocument();
    expect(screen.getByText("深蹲日 · 已加载 1 个动作")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /继续训练/ })).toHaveAttribute("href", "/workouts");
    const days = await screen.findByRole("list", { name: "计划训练日" });
    const items = within(days).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(/第 1 练.*深蹲日/);
    expect(items[1]).toHaveTextContent(/第 2 练.*卧推日/);
    expect(screen.queryByText("休", { exact: true })).not.toBeInTheDocument();
  });

  it("begins the recommended session from home and leaves manual selection available", async () => {
    let startedWith: unknown;
    server.use(
      http.get("/api/v1/analytics/overview", () => HttpResponse.json({ code: 0, data: {
        workoutsThisWeek: 1, trainingDurationMinutes: 30, trainingVolume: 150, personalRecords: 0,
      } })),
      http.get("/api/v1/training-plans/active/current", () => HttpResponse.json({ code: 0, data: {
        id: 1, name: "力量进阶", goal: "STRENGTH", daysPerWeek: 2, days,
      } })),
      http.get("/api/v1/workouts/active/current", () => HttpResponse.json({ code: 40001 }, { status: 404 })),
      http.get("/api/v1/workouts/plan-progress", ({ request }) => {
        expect(new URL(request.url).searchParams.get("trainingPlanId")).toBe("1");
        return HttpResponse.json({ code: 0, data: { lastCompletedDayId: 11 } });
      }),
      http.post("/api/v1/workouts", async ({ request }) => {
        startedWith = await request.json();
        return HttpResponse.json({ code: 0, data: { id: 8, name: "卧推日", exercises: [] } }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithQueryClient(<DashboardPage />);
    try {
      expect(await screen.findByRole("heading", { name: "卧推日" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "选择训练日" })).toHaveAttribute("href", "/workouts");
      await user.click(screen.getByRole("button", { name: "开始下一练" }));
      await waitFor(() => expect(location.pathname).toBe("/workouts"));
      expect(startedWith).toEqual({ trainingPlanId: 1, trainingPlanDayId: 12 });
    } finally {
      history.replaceState({}, "", "/");
    }
  });

  it.each([[undefined, 11], [99, 11], [11, 12], [12, 11]])(
    "recommends a day in plan order after completed day %s", (lastDay, expected) => {
      expect(nextPlanDay(days, lastDay)?.id).toBe(expected);
    },
  );
});
