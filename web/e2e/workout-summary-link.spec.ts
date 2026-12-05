import { expect, test } from "@playwright/test";

test.use({ timezoneId: "Asia/Shanghai" });

test("练后小结直达链接登录后仍打开同一场训练", async ({ page }) => {
  let detailReads = 0;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/auth/login") {
      return route.fulfill({ json: { code: 0, data: { accessToken: "header.eyJzdWIiOiI5OSJ9.signature" } } });
    }
    if (path === "/api/v1/workouts/31") {
      detailReads++;
      return route.fulfill({ json: { code: 0, data: { id: 31, name: "周一力量训练", status: "COMPLETED", exercises: [] } } });
    }
    if (path.endsWith("/personal-record-summary")) {
      return route.fulfill({ json: { code: 0, data: { status: "READY", count: 0 } } });
    }
    return route.fulfill({ status: 404, json: { code: 40001 } });
  });

  await page.goto("/workouts/summary?workout=31");
  await page.getByLabel("用户名").fill("athlete");
  expect(detailReads).toBe(0);
  await page.getByLabel("密码").fill("demo-password");
  await page.getByRole("button", { name: "进入训练台" }).click();
  await expect(page.getByRole("heading", { name: "练后小结" })).toBeVisible();
  await expect(page.getByText("周一力量训练")).toBeVisible();
  await expect(page).toHaveURL(/\/workouts\/summary\?workout=31$/);
  expect(detailReads).toBeGreaterThan(0);
});

test("异常场次链接不会显示练后小结，读取失败可以重试", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature"));
  const requests: string[] = [];
  let temporarilyUnavailable = true;
  await page.route("**/api/v1/workouts/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    if (path === "/api/v1/workouts/42") {
      return route.fulfill({ json: { code: 0, data: { id: 42, status: "CANCELLED", exercises: [] } } });
    }
    if (path === "/api/v1/workouts/43" && temporarilyUnavailable) {
      return route.fulfill({ status: 503, json: { code: 503 } });
    }
    return route.fulfill({ status: 404, json: { code: 40001 } });
  });

  const unavailable = page.getByText("这次训练没有可查看的练后小结。");
  await page.goto("/workouts/summary?workout=0");
  await expect(unavailable).toBeVisible();
  expect(requests).toEqual([]);

  await page.goto("/workouts/summary?workout=42");
  await expect(unavailable).toBeVisible();
  await page.goto("/workouts/summary?workout=43");
  await expect(page.getByRole("alert")).toHaveText("练后小结加载失败。");
  const retry = page.getByRole("button", { name: "重试加载小结" });
  temporarilyUnavailable = false;
  const beforeRetry = requests.length;
  await retry.click();
  await expect(unavailable).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("link", { name: "返回训练页" })).toHaveAttribute("href", "/workouts");
  expect(requests.slice(beforeRetry)).toContain("/api/v1/workouts/43");
  expect([...new Set(requests)]).toEqual(["/api/v1/workouts/42", "/api/v1/workouts/43"]);
});

test("复制练后小结只包含正式组，剪贴板不可用时可手动复制", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature"));
  await page.route("**/api/v1/workouts/31**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/personal-record-summary")) {
      return route.fulfill({ json: { code: 0, data: { status: "READY", count: 0 } } });
    }
    if (path !== "/api/v1/workouts/31") return route.fulfill({ status: 404 });

    const completedAt = "2026-12-05T12:30:00Z";
    return route.fulfill({ json: { code: 0, data: {
      id: 31, name: "周六力量训练", status: "COMPLETED", startedAt: "2026-12-05T12:00:00Z",
      durationSeconds: 1800, exercises: [{
        id: 11, exerciseId: 7, exerciseName: "深蹲", notes: "仅自己看的动作备注",
        sets: [
          { id: 1, setNumber: 1, weightKg: 20, reps: 10, completedAt, isWarmup: true },
          { id: 2, setNumber: 2, weightKg: 60, reps: 8, completedAt },
          { id: 3, setNumber: 3, weightKg: 65, reps: 6, completedAt },
          { id: 4, setNumber: 4, weightKg: 70, reps: 5 },
        ],
      }],
    } } });
  });

  await page.goto("/workouts/summary?workout=31");
  const copy = page.getByRole("button", { name: "复制练后小结" });
  await copy.click();
  await expect(page.getByText("已复制练后小结。")).toBeVisible();
  const summary = await page.evaluate(() => navigator.clipboard.readText());
  expect(summary).toBe([
    "周六力量训练", "2026/12/5", "训练用时 30 分 0 秒", "已完成正式组 2 组",
    "", "深蹲", "第 2 组 · 60 kg × 8 次", "第 3 组 · 65 kg × 6 次",
  ].join("\n"));

  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: () => Promise.reject(new DOMException("Clipboard denied", "NotAllowedError")),
    });
  });
  await copy.click();
  const fallback = page.getByRole("textbox", { name: "无法自动复制，请手动复制以下小结。" });
  await expect(fallback).toHaveValue(summary);
  await expect(fallback).toHaveJSProperty("readOnly", true);
});
