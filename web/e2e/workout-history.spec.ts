import { expect, test } from "@playwright/test";

test("手机上按日期和状态筛选全部训练历史", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await page.addInitScript(() => {
    sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature");
  });
  const completed = { id: 31, name: "上肢力量", status: "COMPLETED", startedAt: "2026-09-02T23:59:59.99",
    durationSeconds: 1200, exercises: [] };
  const cancelled = { ...completed, id: 48, name: "已取消的训练", startedAt: "2026-09-03T08:00:00",
    status: "CANCELLED" };
  const historyRequests: Array<Record<string, string>> = [];
  await page.route("**/api/v1/**", (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    if (pathname === "/api/v1/workouts") {
      const query = Object.fromEntries(searchParams);
      historyRequests.push(query);
      const pageNumber = Number(query.page);
      const items = query.status === "CANCELLED" ? []
        : query.status === "COMPLETED"
          ? [pageNumber === 1 ? completed : { ...completed, id: 30, name: "同日较早的训练" }]
          : [pageNumber === 1 ? cancelled : completed];
      return ok({ items, page: pageNumber, size: 10, total: items.length ? 11 : 0, pages: items.length ? 2 : 0 });
    }
    if (pathname === "/api/v1/workouts/31") return ok(completed);
    if (pathname === "/api/v1/workouts/31/personal-record-summary") return ok({ status: "READY", count: 0 });
    return route.fulfill({
      status: 404, json: { code: pathname.includes("training-plans") ? 30001 : 40001 },
    });
  });

  await page.goto("/workouts");
  const filters = page.getByRole("form", { name: "筛选训练历史" });
  const status = filters.getByLabel("训练状态");
  const startDate = filters.getByLabel("开始日期");
  const endDate = filters.getByLabel("结束日期");
  const apply = filters.getByRole("button", { name: "应用筛选" });
  const pagination = page.getByRole("navigation", { name: "训练历史分页" });
  const list = page.getByRole("list", { name: "训练历史" });
  await pagination.getByRole("button", { name: "下一页" }).click();
  await list.getByRole("button", { name: /查看小结 上肢力量/ }).click();
  const summary = list.getByRole("heading", { name: "练后小结" });
  await expect(summary).toBeVisible();

  await status.selectOption("COMPLETED");
  await startDate.fill("2026-09-03");
  await endDate.fill("2026-09-02");
  await apply.click();
  await expect(filters.getByRole("alert")).toContainText("开始日期不能晚于结束日期");
  expect(historyRequests.every((query) => !query.status && !query.startDate && !query.endDate)).toBe(true);
  await expect(summary).toBeVisible();

  await startDate.fill("2026-09-02");
  await apply.click();
  await expect(pagination).toContainText("第 1 页");
  await expect(list.getByRole("button", { name: /查看小结 上肢力量/ })).toBeVisible();
  await expect(summary).toHaveCount(0);
  const dayQuery = { page: "1", size: "10", status: "COMPLETED",
    startDate: "2026-09-02T00:00:00", endDate: "2026-09-02T23:59:59.999999" };
  expect(historyRequests.at(-1)).toEqual(dayQuery);

  await pagination.getByRole("button", { name: "下一页" }).click();
  await expect(list.getByText("同日较早的训练")).toBeVisible();
  expect(historyRequests.at(-1)).toEqual({ ...dayQuery, page: "2" });

  await status.selectOption("CANCELLED");
  await apply.click();
  await expect(page.getByText("没有符合条件的训练")).toBeVisible();
  await expect(pagination).toHaveCount(0);
  await filters.getByRole("button", { name: "清除筛选" }).click();
  await expect(status).toHaveValue("");
  await expect(startDate).toHaveValue("");
  await expect(endDate).toHaveValue("");
  await expect(list.getByText("已取消的训练")).toBeVisible();
  await expect(pagination).toContainText("第 1 页");
});
