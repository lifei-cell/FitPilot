import { expect, test, type Page } from "@playwright/test";

const token = "header.eyJzdWIiOiI5OSJ9.signature";
const progressPoints = [
  { date: "2026-08-10", maxWeight: 70, estimated1rm: 84 },
  { date: "2026-10-31", maxWeight: 80, estimated1rm: 100 },
  { date: "2026-11-01", maxWeight: 77.7, estimated1rm: 94.01 },
  { date: "2026-11-10", maxWeight: 72.5, estimated1rm: 87 },
  { date: "2026-11-20", maxWeight: 77.5, estimated1rm: 93 },
  { date: "2026-11-25" },
];

async function mockProgress(page: Page) {
  const requests: string[] = [];
  const catalogRequests: { keyword: string; page: string }[] = [];
  let retryNeeded = true;
  let recordsUnavailable = false;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    const missing = (code: number) => route.fulfill({ status: 404, json: { code } });
    if (path === "/api/v1/auth/login") return ok({ accessToken: token });
    if (path === "/api/v1/workouts/31") return ok({ id: 31, name: "周五训练", status: "COMPLETED", exercises: [
      { id: 310, exerciseId: 94, exerciseName: "相扑硬拉", sets: [
        { id: 3100, reps: 6, weightKg: 77.5, completedAt: "2026-11-20T08:12:00Z" },
      ] },
      { id: 311, exerciseId: 95, exerciseName: "腿举热身", sets: [
        { id: 3110, reps: 8, weightKg: 30, isWarmup: true, completedAt: "2026-11-20T08:13:00Z" },
      ] },
    ] });
    if (path === "/api/v1/workouts/31/personal-record-summary") return ok({ status: "READY", count: 0 });
    if (path.endsWith("/previous-sets") || path === "/api/v1/analytics/body-weight") return ok([]);
    if (path === "/api/v1/exercises") {
      const keyword = url.searchParams.get("keyword") ?? "";
      const catalogPage = url.searchParams.get("page") ?? "1";
      catalogRequests.push({ keyword, page: catalogPage });
      if (keyword === "硬拉") return ok({ pages: 2, items: catalogPage === "1"
        ? [{ id: 3, name: "传统硬拉" }] : [{ id: 94, name: "相扑硬拉" }] });
      if (keyword === "Sumo Deadlift") return ok({ pages: 1, items: [{ id: 94, name: "相扑硬拉" }] });
      return ok(keyword ? { items: [], pages: 0 } : { items: [{ id: 2, name: "杠铃深蹲" }], pages: 4 });
    }
    if (path === "/api/v1/exercises/94") return ok({ id: 94, name: "相扑硬拉" });
    if (path === "/api/v1/personal-records/exercises/2") return ok([]);
    if (path === "/api/v1/personal-records/exercises/94") {
      if (recordsUnavailable) return route.fulfill({ status: 503, json: { code: 503 } });
      const record = { exerciseId: 94, achievedAt: "2026-08-10T08:12:00" };
      return ok([
        { ...record, id: 1, recordType: "ESTIMATED_1RM", weightKg: 83, reps: 8, estimated1rm: 105.13, workoutId: null },
        { ...record, id: 2, recordType: "MAX_VOLUME", weightKg: 83, reps: 8 },
        { ...record, id: 3, recordType: "MAX_WEIGHT", weightKg: 90, workoutId: 31 },
        { ...record, id: 4, recordType: "FIVE_RM", weightKg: 82.5, reps: 5 },
      ]);
    }
    if (path.startsWith("/api/v1/analytics/exercises/")) {
      requests.push(path);
      if (path.endsWith("/94/progress")) {
        return retryNeeded ? route.fulfill({ status: 503, json: { code: 503 } }) : ok(progressPoints);
      }
      if (path.endsWith("/2/progress")) return ok([]);
      return missing(20001);
    }
    return missing(path.includes("/exercises/") ? 20001 : 40001);
  });
  return {
    requests, catalogRequests,
    restoreProgress: () => { retryNeeded = false; },
    setRecordsUnavailable: (value: boolean) => { recordsUnavailable = value; },
  };
}

test("手机从练后小结打开不在首批目录的动作趋势，并可重试和切换", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await page.addInitScript((accessToken) => sessionStorage.setItem("fitpilot_access", accessToken), token);
  const { requests, restoreProgress } = await mockProgress(page);
  await page.goto("/workouts/summary?workout=31");
  await expect(page.getByRole("link", { name: "查看腿举热身的趋势" })).toHaveCount(0);
  await page.getByRole("link", { name: "查看相扑硬拉的趋势" }).click();
  await expect(page).toHaveURL(/\/progress\?exercise=94$/);
  const picker = page.getByRole("combobox", { name: "选择力量趋势动作" });
  await expect(picker.locator("option:checked")).toHaveText("相扑硬拉");
  await expect(page.getByRole("alert")).toContainText("力量趋势加载失败");
  expect([...new Set(requests)]).toEqual(["/api/v1/analytics/exercises/94/progress"]);
  restoreProgress();
  await page.getByRole("button", { name: "重试加载趋势" }).click();
  const reading = page.getByText("2026-11-20 · 最大重量 77.5 kg · 预估 1RM 93 kg");
  await expect(reading).toBeVisible();
  await page.reload();
  await expect(reading).toBeVisible();
  await picker.selectOption("2");
  await expect(page).toHaveURL(/\/progress\?exercise=2$/);
  await expect(page.getByText(/暂无可绘制的数据/)).toBeVisible();
  await page.goBack();
  await expect(picker).toHaveValue("94");
  await expect(reading).toBeVisible();
});

test.describe("力量趋势时间范围", () => {
  test.use({ timezoneId: "Asia/Shanghai" });

  test("只比较范围内首尾训练日，并区分单条记录和无记录", async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 851 });
    await page.clock.setFixedTime(new Date("2026-11-29T16:30:00Z"));
    await page.addInitScript((accessToken) => sessionStorage.setItem("fitpilot_access", accessToken), token);
    const { requests, restoreProgress } = await mockProgress(page);
    restoreProgress();
    await page.goto("/progress?exercise=94");
    const ranges = page.getByRole("group", { name: "力量趋势时间范围" });
    const all = ranges.getByRole("button", { name: "全部" });
    const month = ranges.getByRole("button", { name: "近 30 天" });
    const quarter = ranges.getByRole("button", { name: "近 90 天" });
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("2026-08-10 至 2026-11-20 · 最大重量变化 +7.5 kg · 预估 1RM 变化 +9 kg")).toBeVisible();
    const initialRequests = requests.length;

    await month.click();
    await expect(month).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("2026-11-01 至 2026-11-20 · 最大重量变化 -0.2 kg · 预估 1RM 变化 -1.01 kg")).toBeVisible();
    await quarter.click();
    await expect(page.getByText("2026-10-31 至 2026-11-20 · 最大重量变化 -2.5 kg · 预估 1RM 变化 -7 kg")).toBeVisible();
    expect(requests).toHaveLength(initialRequests);

    await page.clock.setFixedTime(new Date("2026-12-19T04:00:00Z"));
    await month.click();
    await expect(page.getByText(/只有一个训练日/)).toBeVisible();
    await expect(page.getByText(/最大重量变化/)).toHaveCount(0);

    await quarter.click();
    await page.clock.setFixedTime(new Date("2026-12-20T04:00:00Z"));
    await month.click();
    await expect(page.getByRole("status").filter({ hasText: "此范围有训练记录，暂无负重数据" })).toBeVisible();
    await quarter.click();
    await page.clock.setFixedTime(new Date("2026-12-25T04:00:00Z"));
    await month.click();
    await expect(page.getByRole("status").filter({ hasText: "此范围暂无训练记录" })).toBeVisible();
    await expect(page.getByText(/最大重量 77\.5 kg/)).toHaveCount(0);
    await all.click();
    await expect(page.getByText(/最大重量变化 \+7\.5 kg/)).toBeVisible();
  });
});

test("登录后保留趋势地址，已下架和无效链接可以切换到可用动作", async ({ page }) => {
  const { requests } = await mockProgress(page);
  await page.goto("/progress?exercise=99");
  await page.getByLabel("用户名").fill("athlete");
  await page.getByLabel("密码").fill("demo-password");
  expect(requests).toEqual([]);
  await page.getByRole("button", { name: "进入训练台" }).click();
  await expect(page).toHaveURL(/\/progress\?exercise=99$/);
  await expect(page.getByText(/该动作已不可用/)).toBeVisible();
  const beforeInvalid = requests.length;
  await page.goto("/progress?exercise=0");
  await expect(page.getByText(/动作链接无效/)).toBeVisible();
  expect(requests).toHaveLength(beforeInvalid);
  await page.getByRole("combobox", { name: "选择力量趋势动作" }).selectOption("2");
  await expect(page.getByText(/暂无可绘制的数据/)).toBeVisible();
  await page.goto("/progress");
  await expect(page.getByRole("combobox", { name: "选择力量趋势动作" })).toHaveValue("2");
  await expect(page.getByText(/暂无可绘制的数据/)).toBeVisible();
});

test("在力量趋势按中英文搜索和翻页，选中动作后才切换图表", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await page.addInitScript((accessToken) => sessionStorage.setItem("fitpilot_access", accessToken), token);
  const { requests, catalogRequests, restoreProgress } = await mockProgress(page);
  restoreProgress();
  await page.goto("/progress");
  const picker = page.getByRole("combobox", { name: "选择力量趋势动作" });
  const search = page.getByRole("searchbox", { name: "搜索力量趋势动作" });
  const pagination = page.getByRole("navigation", { name: "力量趋势动作分页" });
  await expect(picker).toHaveValue("2");
  await expect(page.getByText(/暂无可绘制的数据/)).toBeVisible();
  await search.fill("硬拉");
  await expect(picker.locator('option[value="3"]')).toHaveText("传统硬拉");
  await expect(pagination).toContainText("第 1 页 / 共 2 页");
  await pagination.getByRole("button", { name: "下一页" }).click();
  await expect(picker.locator('option[value="94"]')).toHaveText("相扑硬拉");
  expect(catalogRequests).toContainEqual({ keyword: "硬拉", page: "2" });
  await expect(picker).toHaveValue("2");
  expect([...new Set(requests)]).toEqual(["/api/v1/analytics/exercises/2/progress"]);

  await search.fill("Sumo Deadlift");
  await expect(pagination).toHaveCount(0);
  await picker.selectOption("94");
  expect(catalogRequests).toContainEqual({ keyword: "Sumo Deadlift", page: "1" });
  await expect(page).toHaveURL(/\/progress\?exercise=94$/);
  const reading = page.getByText(/最大重量 77\.5 kg/);
  await expect(reading).toBeVisible();

  await search.fill("没有这个动作");
  await expect(page.getByText("没有找到匹配动作。")).toBeVisible();
  await expect(picker).toHaveValue("94");
  await expect(reading).toBeVisible();
  await search.clear();
  await expect(pagination).toContainText("第 1 页 / 共 4 页");
});

test("个人纪录可独立重试并从历史最佳打开来源训练小结", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await page.addInitScript((accessToken) => sessionStorage.setItem("fitpilot_access", accessToken), token);
  const { restoreProgress, setRecordsUnavailable } = await mockProgress(page);
  restoreProgress();
  setRecordsUnavailable(true);
  await page.goto("/progress?exercise=94");
  const records = page.getByRole("region", { name: "个人纪录" });
  await expect(records.getByRole("alert")).toContainText("个人纪录加载失败");
  await expect(page.getByText(/最大重量变化/)).toBeVisible();

  setRecordsUnavailable(false);
  await records.getByRole("button", { name: "重试加载纪录" }).click();
  await expect(records.getByText("90 kg", { exact: true })).toBeVisible();
  await expect(records.getByText("105.13 kg", { exact: true })).toBeVisible();
  await expect(records.getByText("664 kg × 次", { exact: true })).toBeVisible();
  await expect(records.getByText("82.5 kg", { exact: true })).toBeVisible();
  await expect(records.getByRole("link")).toHaveCount(1);

  await page.getByRole("button", { name: "近 30 天" }).click();
  const sourceLink = records.getByRole("link", { name: "查看来源训练（最大重量）" });
  await expect(sourceLink).toBeVisible();
  await sourceLink.click();
  await expect(page).toHaveURL(/\/workouts\/summary\?workout=31$/);
  await expect(page.getByRole("heading", { name: "练后小结" })).toBeVisible();
  await expect(page.getByText("周五训练", { exact: true })).toBeVisible();

  await page.goBack();
  await expect(sourceLink).toBeVisible();
  await page.getByRole("combobox", { name: "选择力量趋势动作" }).selectOption("2");
  await expect(records.getByText("该动作暂无个人纪录。")).toBeVisible();
  await expect(sourceLink).toHaveCount(0);
});
