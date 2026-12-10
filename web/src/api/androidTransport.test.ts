import { beforeEach, describe, expect, it, vi } from "vitest";

const android = vi.hoisted(() => ({ request: vi.fn(), restoreSession: vi.fn() }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "android" },
  registerPlugin: () => android,
}));

import { accessToken, api, clearToken, storeToken } from "./client";
import { androidFetch, restoreAndroidSession } from "./androidTransport";

function reply(status: number, data: unknown) {
  return { status, body: JSON.stringify({ code: 0, data }) };
}

describe("Android API transport", () => {
  beforeEach(() => {
    android.request.mockReset();
    android.restoreSession.mockReset();
    clearToken();
  });

  it("restores the account's access token from native storage even without a network call", async () => {
    android.restoreSession.mockResolvedValue({ accessToken: "cached-token" });
    await expect(restoreAndroidSession()).resolves.toBe("cached-token");
    expect(android.request).not.toHaveBeenCalled();
  });

  it("refreshes and retries a queued set with the original operation ID and payload", async () => {
    const path = "/workouts/7/exercises/8/sets";
    const operationId = "1a8f9fc5-8436-4bf1-9b65-17f21e89c75c";
    const body = JSON.stringify({ weightKg: 62.5, reps: 8 });
    storeToken("initial-token");
    android.request
      .mockResolvedValueOnce(reply(401, null))
      .mockResolvedValueOnce(reply(200, { accessToken: "new-token" }))
      .mockResolvedValueOnce(reply(200, { id: 9 }));

    await expect(api(path, { method: "POST", body, headers: { "Client-Operation-Id": operationId } }))
      .resolves.toEqual({ id: 9 });
    expect(accessToken()).toBe("new-token");
    expect(android.request).toHaveBeenNthCalledWith(2, expect.objectContaining({
      path: "/api/v1/auth/refresh", method: "POST",
    }));
    expect(android.request).toHaveBeenNthCalledWith(3, {
      path: `/api/v1${path}`, method: "POST", body,
      headers: expect.objectContaining({ authorization: "Bearer new-token", "client-operation-id": operationId }),
    });
  });

  it("preserves the local account state when the refresh service is temporarily unavailable", async () => {
    storeToken("cached-token");
    android.request.mockResolvedValueOnce(reply(401, null)).mockResolvedValueOnce(reply(503, null));
    await expect(api("/workouts/active/current")).rejects.toMatchObject({ status: 401 });
    expect(accessToken()).toBe("cached-token");
  });

  it("stops waiting when an in-flight query is aborted", async () => {
    android.request.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const reading = androidFetch("/api/v1/exercises", { signal: controller.signal });
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  });
});
