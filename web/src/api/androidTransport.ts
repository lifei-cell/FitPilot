import { Capacitor, registerPlugin } from "@capacitor/core";

interface AndroidApi {
  restoreSession(): Promise<{ accessToken?: string }>;
  request(options: {
    path: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; body: string }>;
}

const bridge = registerPlugin<AndroidApi>("FitPilotApi");

export const isAndroidApp = Capacitor.getPlatform() === "android";

export async function restoreAndroidSession() {
  return (await bridge.restoreSession()).accessToken;
}

export async function androidFetch(path: string, init: RequestInit) {
  const { signal, body } = init;
  signal?.throwIfAborted();
  if (body != null && typeof body !== "string") throw new TypeError("Expected a JSON request body");
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
  const request = bridge.request({ path, method: init.method ?? "GET", headers, body: body ?? undefined });
  const result = await new Promise<Awaited<typeof request>>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    request.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
  });
  return new Response(result.body || null, { status: result.status });
}
