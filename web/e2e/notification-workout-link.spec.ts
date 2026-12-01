import { expect, test } from "@playwright/test";

test("手机从创纪录通知打开来源训练，并能独立标记已读", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.addInitScript(() => sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature"));
  let read = false;
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    if (path === "/api/v1/notifications") {
      const shared = { type: "PERSONAL_RECORD", createdAt: "2026-11-20T08:12:00Z" };
      return ok([
        { ...shared, id: 1, title: "卧推新纪录", message: "卧推 80 kg", read, workoutId: 31 },
        { ...shared, id: 2, title: "历史纪录", message: "此前的卧推纪录", read: true },
      ]);
    }
    if (path === "/api/v1/notifications/1/read" && route.request().method() === "POST") {
      read = true;
      return ok(null);
    }
    if (path === "/api/v1/workouts/31") {
      return ok({ id: 31, name: "周五卧推训练", status: "COMPLETED", exercises: [] });
    }
    if (path === "/api/v1/workouts/31/personal-record-summary") return ok({ status: "READY", count: 1 });
    return route.fulfill({ status: 404, json: { code: 40001 } });
  });

  await page.goto("/workouts/summary?workout=31");
  await page.getByRole("link", { name: "通知" }).click();
  const source = page.getByRole("link", { name: "查看来源训练" });
  await expect(source).toHaveCount(1);
  await expect(source).toHaveAttribute("href", "/workouts/summary?workout=31");
  await source.click();
  await expect(page).toHaveURL(/\/workouts\/summary\?workout=31$/);
  await expect(page.getByText("周五卧推训练", { exact: true })).toBeVisible();
  expect(read).toBe(false);

  await page.getByRole("link", { name: "通知" }).click();
  await page.getByRole("button", { name: "标记已读" }).click();
  await expect(page.getByRole("button", { name: "标记已读" })).toHaveCount(0);
  await expect(source).toBeVisible();
  expect(read).toBe(true);
});
