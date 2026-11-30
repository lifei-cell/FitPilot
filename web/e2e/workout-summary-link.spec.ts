import { expect, test } from "@playwright/test";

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
