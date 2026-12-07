import { expect, test } from "@playwright/test";

test("在手机训练中搜索加练动作，响应丢失后重试并开始记组", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.addInitScript(() => sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature"));
  const createdAt = "2026-12-01T08:00:00Z";
  const addedSets: Record<string, unknown>[] = [];
  let addAttempts = 0;
  const planned = { id: 71, exerciseId: 1, exerciseName: "卧推", sequence: 1, targetSets: 3, sets: [] };
  const extra = { id: 72, exerciseId: 42, exerciseName: "站姿提踵", sequence: 2, sets: addedSets };
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    if (path === "/api/v1/workouts/active/current" || path === "/api/v1/workouts/7") {
      return ok({ id: 7, name: "今天的训练", status: "IN_PROGRESS", startedAt: createdAt,
        exercises: addAttempts > 0 ? [planned, extra] : [planned] });
    }
    if (path === "/api/v1/exercises") return ok({ items: url.searchParams.get("keyword") === "提踵"
      ? [{ id: 42, name: "站姿提踵" }] : [{ id: 1, name: "卧推" }] });
    if (path === "/api/v1/workouts/7/exercises/by-catalog/42" && route.request().method() === "PUT") {
      addAttempts++;
      return addAttempts === 1 ? route.abort("failed") : ok(72);
    }
    if (path === "/api/v1/workouts/7/exercises/72/sets" && route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      const set = { ...body, id: 721, setNumber: 1, completedAt: createdAt };
      addedSets.push(set);
      return ok(set);
    }
    if (path.endsWith("/previous-sets")) return ok([]);
    if (path === "/api/v1/workouts") return ok({ items: [], total: 0 });
    return route.fulfill({ status: 404, json: { code: 40001 } });
  });

  await page.goto("/workouts");
  const adder = page.getByRole("region", { name: "临时添加训练动作" });
  await adder.getByRole("button", { name: "添加动作", exact: true }).click();
  await expect(adder.getByRole("button", { name: /卧推.*已添加/ })).toBeDisabled();
  await adder.getByRole("textbox", { name: "搜索动作名称" }).fill("提踵");
  await adder.getByRole("button", { name: /站姿提踵/ }).click();
  await expect(adder.getByRole("alert")).toContainText("可以安全重试");
  await adder.getByRole("button", { name: "重试添加" }).click();
  await adder.getByRole("button", { name: "去记组：站姿提踵" }).click();
  await expect(page.getByRole("heading", { name: "站姿提踵" })).toBeFocused();
  const entry = page.getByRole("region", { name: "站姿提踵 快速记组" });
  await entry.getByLabel("重量 kg").fill("25");
  await entry.getByLabel("次数", { exact: true }).fill("12");
  await entry.getByRole("button", { name: "记录一组" }).click();
  await expect.poll(() => addedSets.length).toBe(1);
  await expect(page.getByRole("progressbar", { name: "计划组数进度" })).toHaveAttribute("value", "0");

  const timer = entry.getByRole("timer", { name: "组间休息剩余时间" });
  await expect(timer).toHaveCount(0);
  await page.clock.setFixedTime(new Date(createdAt));
  const startRest = entry.getByRole("button", { name: "开始休息 · 90 秒" });
  expect((await startRest.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await startRest.click();
  await expect(timer).toHaveText("01:30");
  await page.clock.setFixedTime(new Date(Date.parse(createdAt) + 25_000));
  await page.reload();
  await expect(page.getByRole("heading", { name: "站姿提踵" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "编辑第 1 组" })).toBeVisible();
  await expect(page.getByText("25 kg", { exact: true })).toBeVisible();
  await expect(timer).toHaveText("01:05");
  await entry.getByRole("button", { name: "跳过休息" }).click();
  await expect(startRest).toBeVisible();
  expect(addedSets).toHaveLength(1);
  expect(addAttempts).toBe(2);
});
