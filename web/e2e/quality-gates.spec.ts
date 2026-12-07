import { expect, test, type Page } from "@playwright/test";

const token = "header.eyJzdWIiOiI5OSJ9.signature";

async function authenticated(page: Page) {
  await page.addInitScript((accessToken) => {
    sessionStorage.setItem("fitpilot_access", accessToken);
  }, token);
}

test("过期 Access Token 自动刷新后重放原请求", async ({ page }) => {
  let refreshes = 0;
  let freshRequests = 0;
  await page.addInitScript(() => sessionStorage.setItem("fitpilot_access", "expired-token"));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/auth/refresh") {
      refreshes += 1;
      return route.fulfill({ json: { code: 0, message: "success", data: { accessToken: "fresh-token" } } });
    }
    if (path === "/api/v1/exercises") {
      if (request.headers().authorization !== "Bearer fresh-token") {
        return route.fulfill({ status: 401, json: { code: 10001, message: "expired", data: null } });
      }
      freshRequests += 1;
      return route.fulfill({ json: { code: 0, message: "success", data: {
        items: [{ id: 1, name: "杠铃卧推", primaryMuscle: "胸部", equipment: "杠铃" }],
        total: 1, page: 1, size: 60, pages: 1,
      } } });
    }
    return route.fulfill({ status: 404, json: { code: 404, message: "unmocked", data: null } });
  });

  await page.goto("/exercises");
  await expect(page.getByRole("button", { name: /杠铃卧推/ })).toBeVisible();
  expect(refreshes).toBe(1);
  expect(freshRequests).toBe(1);
});

test("手机首页筛选并预览预设，开练请求失败后沿用原操作键", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await authenticated(page);
  let started = false;
  const attempts: { key: string; body: string | null }[] = [];
  const workout = { id: 7, name: "推撑与核心", status: "IN_PROGRESS", startedAt: "2026-09-02T08:00:00Z",
    exercises: [{ id: 71, exerciseId: 1, exerciseName: "俯卧撑", sequence: 1, targetSets: 2, sets: [] }] };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, message: "success", data } });
    const notFound = (code: number) => route.fulfill({ status: 404, json: { code, message: "not found" } });
    if (path === "/api/v1/training-plans/active/current") return notFound(30001);
    if (path === "/api/v1/workouts/active/current") return started ? ok(workout) : notFound(40001);
    if (path === "/api/v1/analytics/overview") return ok({
      workoutsThisWeek: 0, trainingDurationMinutes: 0, trainingVolume: 0, personalRecords: 0,
    });
    if (path === "/api/v1/exercises") return ok({ pages: 1, items: [
      { id: 1, name: "俯卧撑", englishName: "Push Up" }, { id: 2, name: "登山跑", englishName: "Mountain Climber" },
      { id: 3, name: "转体", englishName: "Russian Twist" }, { id: 4, name: "开合跳", englishName: "Jumping Jack" },
    ] });
    if (path === "/api/v1/workouts/first-session") {
      attempts.push({ key: request.headers()["idempotency-key"], body: request.postData() });
      if (attempts.length === 1) return route.abort("connectionreset");
      started = true;
      return ok(workout);
    }
    if (path === "/api/v1/workouts") return ok({ items: [], total: 0 });
    if (path.endsWith("/previous-sets")) return ok([]);
    return notFound(404);
  });

  await page.goto("/");
  const panel = page.getByRole("region", { name: "开始第一练" });
  await panel.getByLabel("可用器械").selectOption("gym");
  await panel.getByLabel("每周可练次数").selectOption("2");
  await expect(panel.getByText(/没有符合这组条件/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "启用并开始第一练" })).toBeDisabled();
  await panel.getByLabel("可用器械").selectOption("home");
  const preview = panel.getByRole("region", { name: "首练动作" });
  await expect(preview.getByText("俯卧撑")).toBeVisible();
  await expect(preview.getByText("2 组 × 5–10 次")).toBeVisible();
  await expect(panel.getByRole("link", { name: "手动建计划" })).toHaveAttribute("href", "/plans");
  expect(attempts).toHaveLength(0);

  const start = panel.getByRole("button", { name: "启用并开始第一练" });
  await start.click();
  await expect(panel.getByRole("alert")).toContainText("暂未能确认开练结果");
  await start.click();
  await expect(page).toHaveURL(/\/workouts$/);
  await expect(page.getByRole("heading", { name: "推撑与核心" })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0].key).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(JSON.parse(attempts[1].body ?? "")).toMatchObject({
    name: "居家徒手体能",
    days: [{ dayNumber: 1, name: "推撑与核心", exercises: [
      { exerciseId: 1, sequence: 1 }, { exerciseId: 2, sequence: 2 }, { exerciseId: 3, sequence: 3 },
    ] }, { dayNumber: 2, name: "协调与核心" }],
  });
});

test("手机上核对计划组数、返回训练并在完成后开始下一练", async ({ context, page }) => {
  let activeDayId: number | undefined;
  let setBody: Record<string, unknown> | undefined;
  let completionBody: Record<string, unknown> | undefined;
  let completionAttempts = 0;
  await page.setViewportSize({ width: 393, height: 851 });
  await authenticated(page);
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, message: "success", data } });
    const workout = () => ({ id: 7, name: "上肢力量", status: "IN_PROGRESS", startedAt: "2026-09-02T08:00:00Z",
      exercises: [{ id: 71, exerciseId: 101, exerciseName: "杠铃卧推", sequence: 1,
        targetSets: 4, targetRepsMin: 5, targetRepsMax: 8, targetRpe: 8,
        sets: setBody ? [{ id: 701, setNumber: 1, ...setBody, completedAt: "2026-09-02T08:10:00Z" }] : [] }] });
    if (path === "/api/v1/workouts/7") return ok(workout());
    if (path === "/api/v1/workouts/active/current") {
      if (activeDayId === 11) return ok(workout());
      if (activeDayId === 12) return ok({ ...workout(), id: 8, name: "下肢力量", exercises: [] });
      return route.fulfill({ status: 404, json: { code: 40001, message: "no active workout", data: null } });
    }
    if (path === "/api/v1/training-plans/active/current") return ok({ id: 1, name: "力量计划", daysPerWeek: 2, days: [
      { id: 11, dayNumber: 1, name: "上肢力量", exercises: [{ id: 21 }] },
      { id: 12, dayNumber: 2, name: "下肢力量", exercises: [{ id: 22 }] },
    ] });
    if (path === "/api/v1/workouts/plan-progress") return ok({ lastCompletedDayId: completionBody ? 11 : undefined });
    if (path === "/api/v1/analytics/overview") return ok({ workoutsThisWeek: 1, personalRecords: 1,
      trainingDurationMinutes: 20, trainingVolume: 400 });
    if (path === "/api/v1/workouts" && request.method() === "GET") return ok({ items: [], total: 0, page: 1, size: 10, pages: 0 });
    if (path === "/api/v1/workouts" && request.method() === "POST") {
      activeDayId = request.postDataJSON().trainingPlanDayId;
      return ok(activeDayId === 11 ? workout() : { ...workout(), id: 8, name: "下肢力量", exercises: [] });
    }
    if (path === "/api/v1/workouts/7/exercises/71/sets") {
      setBody = request.postDataJSON() as Record<string, unknown>;
      return ok({ id: 701, setNumber: 1, ...setBody });
    }
    if (path === "/api/v1/workouts/7/complete") {
      if (++completionAttempts === 1) {
        return route.fulfill({ status: 503, json: { code: 503, message: "暂时无法完成训练，请重试。" } });
      }
      completionBody = request.postDataJSON() as Record<string, unknown>;
      activeDayId = undefined;
      return ok({ workout: { ...workout(), status: "COMPLETED", durationSeconds: 1200 }, newPersonalRecords: 0 });
    }
    if (path.endsWith("/previous-sets")) return ok([]);
    if (path === "/api/v1/workouts/7/personal-record-summary") return ok({ status: "READY", count: 1 });
    return route.fulfill({ status: 404, json: { code: 404, message: "unmocked", data: null } });
  });

  await page.goto("/workouts");
  await page.getByRole("button", { name: /上肢力量/ }).click();
  await page.getByPlaceholder("重量 kg").fill("80");
  await page.getByPlaceholder("次数").fill("5");
  await page.getByPlaceholder("RPE").fill("8");
  await page.getByRole("button", { name: "记录一组" }).click();
  await expect(page.getByRole("status", { name: "杠铃卧推 记组状态" })).toContainText("80 kg × 5 次 · 已同步");
  const complete = page.getByRole("button", { name: "完成训练" });
  await page.getByPlaceholder("重量 kg").fill("82.5");
  await expect(complete).toBeDisabled();
  await page.getByRole("button", { name: "清除本组草稿" }).click();
  await expect(page.getByPlaceholder("重量 kg")).toHaveValue("80");
  await expect(page.getByText("已清除本组草稿。")).toBeVisible();
  await expect(complete).toBeEnabled();
  await complete.click();
  const review = page.getByRole("region", { name: "结束训练前核对" });
  const notes = review.getByRole("textbox", { name: "训练备注" });
  const fatigue = review.getByRole("slider", { name: "疲劳" });
  const submit = review.getByRole("button", { name: "提交并完成" });
  await expect(review).toBeFocused();
  await expect(review).toContainText("还有 3 个计划组未完成");
  await notes.fill("本次提早结束");
  await fatigue.press("ArrowRight");
  await context.setOffline(true);
  await expect(submit).toBeDisabled();
  await review.getByRole("button", { name: "继续训练" }).click();
  await expect(review).toBeHidden();
  await expect(page.getByRole("heading", { name: "上肢力量", exact: true })).toBeFocused();
  expect(completionAttempts).toBe(0);

  await context.setOffline(false);
  await complete.click();
  await expect(notes).toHaveValue("本次提早结束");
  await expect(fatigue).toHaveValue("6");
  await submit.click();
  await expect(review.getByRole("alert")).toHaveText("暂时无法完成训练，请重试。");
  await expect(notes).toHaveValue("本次提早结束");
  await submit.click();
  await expect(page.getByText("训练已记录")).toBeVisible();
  await expect(page.getByText("20 分 0 秒")).toBeVisible();
  await expect(page.getByText("计划内 1 / 4 组")).toBeVisible();
  await expect(page.getByText("1 项", { exact: true })).toBeVisible();

  expect(setBody).toMatchObject({ weightKg: 80, reps: 5, rpe: 8 });
  expect(completionBody).toEqual({ feedback: { fatigueScore: 6, painScore: 0, notes: "本次提早结束" } });

  await page.getByRole("button", { name: "回首页查看下一练" }).click();
  await expect(page.getByRole("heading", { name: "下肢力量" })).toBeVisible();
  await page.getByRole("button", { name: "开始下一练" }).click();
  await expect(page.getByRole("heading", { name: "训练执行" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "下肢力量" })).toBeVisible();
  expect(activeDayId).toBe(12);
});

test("从手机练后小结发起指定训练复盘，并可移除关联", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await authenticated(page);
  const workout = { id: 71, name: "周三上肢", status: "IN_PROGRESS", startedAt: "2026-09-02T08:00:00Z",
    exercises: [{ id: 711, exerciseId: 101, exerciseName: "杠铃卧推", sequence: 1, targetSets: 3,
      sets: [{ id: 7101, setNumber: 1, weightKg: 80, reps: 5, isWarmup: false, isFailure: false,
        completedAt: "2026-09-02T08:10:00Z" }] }] };
  const completed = { ...workout, status: "COMPLETED", completedAt: "2026-09-02T08:15:00Z", durationSeconds: 900 };
  let finished = false;
  let detailReads = 0;
  let createdSessions = 0;
  const messages: { message: string; reviewWorkoutId?: number }[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    if (path === "/api/v1/workouts/active/current" && !finished) return ok(workout);
    if (path === "/api/v1/workouts/71/complete") {
      finished = true;
      return ok({ workout: completed, newPersonalRecords: 0 });
    }
    if (path === "/api/v1/workouts/71") {
      detailReads++;
      return ok(completed);
    }
    if (path === "/api/v1/workouts/71/personal-record-summary") return ok({ status: "READY", count: 0 });
    if (path.endsWith("/previous-sets")) return ok([]);
    if (path === "/api/v1/agent/sessions" && request.method() === "POST") {
      createdSessions++;
      return ok({ id: "review-session" });
    }
    if (path === "/api/v1/workouts" || path === "/api/v1/agent/sessions"
      || path === "/api/v1/agent/plan-adjustments") return ok({ items: [] });
    if (path === "/api/v1/agent/sessions/review-session/messages") {
      const message = request.postDataJSON();
      messages.push(message);
      return ok(message.reviewWorkoutId ? { answer: "本次杠铃卧推完成 1/3 组。", selectedTools: ["get_workout_review"] }
        : { answer: "通用咨询已发送。", selectedTools: [] });
    }
    if (path === "/api/v1/agent/sessions/review-session/history") {
      return ok({ items: [{ id: 1, role: "user", content: messages[0].message, status: "COMPLETED",
        metadata: { reviewWorkoutId: 71, reviewWorkoutName: "周三上肢" } }] });
    }
    if (path === "/api/v1/agent/sessions/review-session/pending-actions") return ok([]);
    return route.fulfill({ status: 404, json: { code: 40001, message: "not found" } });
  });

  await page.goto("/workouts");
  await page.getByRole("button", { name: "完成训练" }).click();
  await page.getByRole("button", { name: "提交并完成" }).click();
  await page.getByRole("link", { name: "让 AI 教练复盘" }).click();
  await expect(page).toHaveURL(/\/coach\?workout=71$/);
  const attachment = page.getByRole("region", { name: "复盘训练" });
  await expect(attachment).toContainText("周三上肢");
  expect(detailReads).toBeGreaterThan(0);
  expect(createdSessions).toBe(0);
  expect(messages).toEqual([]);

  await attachment.getByRole("button", { name: "发送复盘问题" }).click();
  await expect(page.getByText("本次杠铃卧推完成 1/3 组。")).toBeVisible();
  expect(messages[0]).toMatchObject({ reviewWorkoutId: 71 });

  await attachment.getByRole("button", { name: "移除训练" }).click();
  await expect(attachment).toHaveCount(0);
  await page.getByRole("textbox", { name: "咨询问题" }).fill("我应该间隔几天训练？");
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(page.getByText("通用咨询已发送。")).toBeVisible();
  expect(messages[1]).toEqual({ message: "我应该间隔几天训练？" });
  expect(createdSessions).toBe(1);

  await page.reload();
  await page.getByRole("link", { name: "查看 周三上肢 的练后小结" }).click();
  await expect(page).toHaveURL(/\/workouts\/summary\?workout=71$/);
  await expect(page.getByRole("heading", { name: "练后小结" })).toBeVisible();
  await expect(page.getByText("周三上肢")).toBeVisible();
  expect(messages).toHaveLength(2);
});

test("从更早一页重新打开练后小结、补填反馈并复盘", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await authenticated(page);
  const older = { id: 31, name: "上月力量训练", status: "COMPLETED", startedAt: "2026-09-02T08:00:00Z",
    durationSeconds: 1500, exercises: [{ id: 312, exerciseName: "深蹲快照", targetSets: 3, sets: [
      { id: 101, setNumber: 1, weightKg: 62.5, reps: 8, completedAt: "2026-09-02T08:05:00Z" },
      { id: 102, setNumber: 2, weightKg: 65, reps: 2, isWarmup: true, completedAt: "2026-09-02T08:07:00Z" },
    ] }] };
  const cancelled = { ...older, id: 48, name: "已取消的训练", status: "CANCELLED", exercises: [] };
  const historyPages: string[] = [];
  let feedback: { fatigueScore: number; painScore: number; notes?: string } | undefined;
  let saveAttempts = 0;
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } });
    if (url.pathname === "/api/v1/workouts") {
      const pageNumber = url.searchParams.get("page");
      expect(url.searchParams.get("size")).toBe("10");
      historyPages.push(pageNumber!);
      return ok({ items: [pageNumber === "2" ? older : cancelled], total: 11, page: Number(pageNumber), size: 10, pages: 2 });
    }
    if (url.pathname === "/api/v1/workouts/31") return ok(older);
    if (url.pathname === "/api/v1/workouts/31/personal-record-summary") return ok({ status: "READY", count: 2 });
    if (url.pathname === "/api/v1/workouts/31/feedback") {
      if (request.method() === "PUT") {
        saveAttempts += 1;
        if (saveAttempts === 1) return route.fulfill({ status: 503, json: { code: 503 } });
        feedback = request.postDataJSON() as typeof feedback;
      }
      return feedback ? ok({ ...feedback, workoutId: 31, updatedAt: "2026-11-30T08:00:00" })
        : route.fulfill({ status: 404, json: { code: 40001 } });
    }
    if (url.pathname === "/api/v1/workouts/31/exercises/312/previous-sets") {
      return ok([{ id: 100, setNumber: 1, weightKg: 60, reps: 8, completedAt: "2026-08-28T08:05:00Z" }]);
    }
    if (url.pathname === "/api/v1/workouts/48") return ok(cancelled);
    if (request.method() === "GET" && ["/api/v1/agent/sessions", "/api/v1/agent/plan-adjustments"].includes(url.pathname)) {
      return ok({ items: [] });
    }
    const code = url.pathname.includes("training-plans") ? 30001 : 40001;
    return route.fulfill({ status: 404, json: { code, message: "not found" } });
  });

  await page.goto("/workouts");
  const pagination = page.getByRole("navigation", { name: "训练历史分页" });
  const list = page.getByRole("list", { name: "训练历史" });
  await expect(pagination.getByRole("button", { name: "上一页" })).toBeDisabled();
  await list.getByRole("button", { name: /查看 已取消的训练/ }).click();
  await expect(list.getByText("本次训练没有记录动作。")).toBeVisible();
  await expect(list.getByRole("link", { name: "让 AI 教练复盘" })).toHaveCount(0);
  await expect(list.getByRole("button", { name: /小结/ })).toHaveCount(0);

  await pagination.getByRole("button", { name: "下一页" }).click();
  await expect(pagination).toContainText("第 2 页 / 共 2 页");
  await expect(pagination.getByRole("button", { name: "下一页" })).toBeDisabled();
  await pagination.getByRole("button", { name: "上一页" }).click();
  await expect(list.getByRole("button", { name: /查看 已取消的训练/ })).toHaveAttribute("aria-expanded", "false");
  await pagination.getByRole("button", { name: "下一页" }).click();
  expect(historyPages).toEqual(expect.arrayContaining(["1", "2"]));
  await list.getByRole("button", { name: /查看 上月力量训练/ }).click();
  await expect(list.getByText("62.5 kg × 8 次")).toBeVisible();
  await expect(list.getByRole("link", { name: "让 AI 教练复盘" })).toHaveAttribute("href", "/coach?workout=31");

  await page.reload();
  await pagination.getByRole("button", { name: "下一页" }).click();
  const summaryButton = list.getByRole("button", { name: /小结 上月力量训练/ });
  await summaryButton.click();
  await expect(summaryButton).toHaveAttribute("aria-expanded", "true");
  await expect(list.getByRole("heading", { name: "练后小结" })).toBeFocused();
  await expect(list.getByText("25 分 0 秒")).toBeVisible();
  await expect(list.getByText("计划内 1 / 3 组")).toBeVisible();
  await expect(list.getByText("本次 62.5 kg × 8 次")).toBeVisible();
  await expect(list.getByText("上次 60 kg × 8 次")).toBeVisible();
  await expect(list.getByText("2 项")).toBeVisible();
  await expect(list.getByRole("button", { name: "回首页查看下一练" })).toHaveCount(0);
  const feedbackPanel = list.getByRole("region", { name: "训练后反馈" });
  await feedbackPanel.getByRole("button", { name: "补填反馈" }).click();
  await feedbackPanel.getByRole("slider", { name: "疲劳" }).fill("8");
  await feedbackPanel.getByRole("slider", { name: "疼痛" }).fill("2");
  const notes = feedbackPanel.getByRole("textbox", { name: "训练备注" });
  await notes.fill("左膝轻微紧张");
  const save = feedbackPanel.getByRole("button", { name: "保存反馈" });
  await save.click();
  await expect(feedbackPanel.getByRole("alert")).toContainText("反馈未保存");
  await expect(notes).toHaveValue("左膝轻微紧张");
  await save.click();
  await expect(feedbackPanel.getByText("反馈已保存。")).toBeVisible();
  expect(feedback).toEqual({ fatigueScore: 8, painScore: 2, notes: "左膝轻微紧张" });

  await page.reload();
  await pagination.getByRole("button", { name: "下一页" }).click();
  await summaryButton.click();
  await expect(feedbackPanel.getByText("左膝轻微紧张")).toBeVisible();
  await feedbackPanel.getByRole("button", { name: "编辑反馈" }).click();
  await expect(feedbackPanel.getByRole("slider", { name: "疲劳" })).toHaveValue("8");
  await expect(feedbackPanel.getByRole("slider", { name: "疼痛" })).toHaveValue("2");
  await expect(notes).toHaveValue("左膝轻微紧张");
  await notes.fill("");
  await save.click();
  await expect(feedbackPanel.getByText("反馈已保存。")).toBeVisible();
  expect(feedback).toEqual({ fatigueScore: 8, painScore: 2 });

  await summaryButton.click();
  await expect(summaryButton).toHaveAttribute("aria-expanded", "false");
  await expect(list.getByRole("heading", { name: "练后小结" })).toHaveCount(0);
  await summaryButton.click();
  await list.getByRole("link", { name: "让 AI 教练复盘" }).click();
  await expect(page).toHaveURL(/\/coach\?workout=31$/);
  const attachment = page.getByRole("region", { name: "复盘训练" });
  await expect(attachment).toContainText("上月力量训练");
  const historyRequests = historyPages.length;
  await attachment.getByRole("link", { name: "查看练后小结" }).click();
  await expect(page).toHaveURL(/\/workouts\/summary\?workout=31$/);
  const summaryHeading = page.getByRole("heading", { name: "练后小结", level: 2 });
  await expect(summaryHeading).toBeFocused();
  await expect(page.getByText("上月力量训练")).toBeVisible();
  await page.reload();
  await expect(summaryHeading).toBeVisible();
  await expect(page.getByText("本次 62.5 kg × 8 次")).toBeVisible();
  await expect(page.getByRole("region", { name: "训练后反馈" }).getByRole("button", { name: "编辑反馈" })).toBeVisible();
  await page.goBack();
  await expect(attachment).toContainText("上月力量训练");
  await page.goForward();
  await expect(summaryHeading).toBeFocused();
  expect(historyPages).toHaveLength(historyRequests);
});

test("Agent 确认令牌过期后禁止重放", async ({ page }) => {
  await authenticated(page);
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, message: "success", data } });
    if (path === "/api/v1/agent/sessions" && request.method() === "GET") return ok({ items: [], total: 0, page: 1, size: 100, pages: 0 });
    if (path === "/api/v1/agent/plan-adjustments") return ok({ items: [], total: 0, page: 1, size: 5, pages: 0 });
    if (path === "/api/v1/agent/sessions" && request.method() === "POST") return ok({ id: "session-1" });
    if (path === "/api/v1/agent/sessions/session-1/messages") return ok({
      answer: "已生成调整草案。", selectedTools: ["adjust_training_plan"], degraded: false,
      confirmationRequired: true, pendingAction: {
        id: "pending-1", toolName: "adjust_training_plan", confirmationToken: "expired-secret",
        expiresAt: "2099-01-01T00:00:00Z", guardrailWarnings: [], preview: {
          name: "调整计划", goal: "STRENGTH", durationWeeks: 6,
          days: [{ dayNumber: 1, name: "恢复训练", exercises: [] }],
        },
      },
    });
    if (path === "/api/v1/exercises") return ok({ items: [], total: 0, page: 1, size: 100, pages: 0 });
    if (path === "/api/v1/agent/pending-actions/pending-1/confirm") {
      return route.fulfill({ status: 403, json: { code: 80003, message: "confirmation expired", data: null } });
    }
    return route.fulfill({ status: 404, json: { code: 404, message: "unmocked", data: null } });
  });

  await page.goto("/coach");
  await page.getByPlaceholder(/根据最近训练量/).fill("调整训练计划");
  await page.getByPlaceholder(/根据最近训练量/).press("Enter");
  await page.getByRole("button", { name: "确认并保存草稿" }).click();
  await expect(page.getByText("确认令牌已过期，请重新签发或生成计划。")).toBeVisible();
  await expect(page.getByRole("button", { name: "确认并保存草稿" })).toBeDisabled();
});

test("计划并发冲突保留编辑内容并提示刷新", async ({ page }) => {
  await authenticated(page);
  const plan = { id: 42, name: "基础力量", goal: "STRENGTH", durationWeeks: 8, daysPerWeek: 1,
    status: "DRAFT", version: 3, days: [{ id: 11, dayNumber: 1, name: "上肢", exercises: [{
      id: 21, exerciseId: 1, exerciseName: "杠铃卧推", sequence: 1,
      targetSets: 4, targetRepsMin: 5, targetRepsMax: 8, targetRpe: 8, restSeconds: 120,
    }] }] };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, message: "success", data } });
    if (path === "/api/v1/training-plans" && request.method() === "GET") return ok({ items: [plan], total: 1, page: 1, size: 50, pages: 1 });
    if (path === "/api/v1/training-plans/42" && request.method() === "GET") return ok(plan);
    if (path === "/api/v1/exercises") return ok({ items: [], total: 0, page: 1, size: 20, pages: 0 });
    if (path === "/api/v1/training-plans/42" && request.method() === "PUT") {
      expect((request.postDataJSON() as { version: number }).version).toBe(3);
      return route.fulfill({ status: 409, json: {
        code: 30006, message: "计划已被其他设备修改，请刷新后重试", data: null,
      } });
    }
    return route.fulfill({ status: 404, json: { code: 404, message: "unmocked", data: null } });
  });

  await page.goto("/plans");
  await page.getByRole("button", { name: "查看" }).click();
  await page.getByRole("button", { name: "修改计划" }).click();
  await page.getByRole("textbox", { name: "计划名称" }).fill("未覆盖的并发编辑");
  await page.getByRole("button", { name: "保存修改" }).click();

  await expect(page.getByText("计划已被其他设备修改，请刷新后重试")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "计划名称" })).toHaveValue("未覆盖的并发编辑");
});
