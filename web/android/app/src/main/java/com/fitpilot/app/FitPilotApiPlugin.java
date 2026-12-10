package com.fitpilot.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.Cookie;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

@CapacitorPlugin(name = "FitPilotApi")
public final class FitPilotApiPlugin extends Plugin {
    private static final String LOGIN = "/api/v1/auth/login";
    private static final String REFRESH = "/api/v1/auth/refresh";
    private static final String LOGOUT = "/api/v1/auth/logout";
    private static final String REFRESH_COOKIE = "fitpilot_refresh";
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final String[] FORWARDED_HEADERS = {"authorization", "client-operation-id", "idempotency-key"};
    private final ExecutorService authRequests = Executors.newSingleThreadExecutor();
    private final ExecutorService apiRequests = Executors.newFixedThreadPool(4);
    private final OkHttpClient http = new OkHttpClient.Builder()
        .followRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(5, TimeUnit.SECONDS)
        .callTimeout(25, TimeUnit.SECONDS)
        .build();
    private AndroidSessionStore sessions;

    @Override
    public void load() {
        sessions = new AndroidSessionStore(getContext(), BuildConfig.API_ORIGIN);
    }

    @PluginMethod
    public void restoreSession(PluginCall call) {
        authRequests.execute(() -> {
            try {
                AndroidSessionStore.Session session = sessions.load();
                JSObject result = new JSObject();
                if (session != null) result.put("accessToken", session.accessToken());
                call.resolve(result);
            } catch (IOException failure) {
                call.reject("无法读取设备上的登录状态。");
            }
        });
    }

    @PluginMethod
    public void request(PluginCall call) {
        try {
            String path = call.getString("path", "");
            HttpUrl origin = HttpUrl.get(BuildConfig.API_ORIGIN);
            HttpUrl url = origin.resolve(path);
            if (!path.startsWith("/api/v1/") || url == null || !url.encodedPath().startsWith("/api/v1/")
                    || !origin.host().equals(url.host()) || origin.port() != url.port() || !origin.scheme().equals(url.scheme())) {
                call.reject("API 地址无效。");
                return;
            }
            String endpoint = url.encodedPath();
            boolean auth = LOGIN.equals(endpoint) || REFRESH.equals(endpoint) || LOGOUT.equals(endpoint);
            ExecutorService executor = auth ? authRequests : apiRequests;
            executor.execute(() -> send(call, url, endpoint));
        } catch (IllegalArgumentException failure) {
            call.reject("API 地址无效。");
        }
    }

    private void send(PluginCall call, HttpUrl url, String endpoint) {
        try {
            Request.Builder request = new Request.Builder().url(url);
            JSObject headers = call.getObject("headers", new JSObject());
            for (String name : FORWARDED_HEADERS) {
                String value = headers.getString(name);
                if (value != null) request.header(name, value);
            }
            String method = call.getString("method", "GET");
            String body = call.getString("body");
            if (body == null && ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method))) body = "";
            request.method(method, body == null ? null : RequestBody.create(body, JSON));
            if (REFRESH.equals(endpoint) || LOGOUT.equals(endpoint)) {
                AndroidSessionStore.Session session = sessions.load();
                if (LOGOUT.equals(endpoint)) sessions.clear();
                if (session != null) request.header("Cookie", REFRESH_COOKIE + "=" + session.refreshToken());
            }
            try (Response response = http.newCall(request.build()).execute()) {
                String responseBody = response.body().string();
                if (response.isSuccessful() && (LOGIN.equals(endpoint) || REFRESH.equals(endpoint))) {
                    saveSession(url, response, responseBody);
                } else if (REFRESH.equals(endpoint) && (response.code() == 401 || response.code() == 403)) {
                    sessions.clear();
                }
                call.resolve(new JSObject().put("status", response.code()).put("body", responseBody));
            }
        } catch (IOException failure) {
            call.reject("无法连接 FitPilot 服务，请检查网络后重试。");
        } catch (Exception failure) {
            call.reject("无法处理 FitPilot 请求。");
        }
    }

    private void saveSession(HttpUrl url, Response response, String body) throws Exception {
        String accessToken = new JSONObject(body).getJSONObject("data").getString("accessToken");
        Cookie refreshCookie = Cookie.parseAll(url, response.headers()).stream()
            .filter(cookie -> REFRESH_COOKIE.equals(cookie.name()) && cookie.httpOnly()
                && "/api/v1/auth".equals(cookie.path()) && cookie.matches(url)
                && cookie.expiresAt() > System.currentTimeMillis()
                && (cookie.secure() || (BuildConfig.DEBUG && !url.isHttps() && "127.0.0.1".equals(url.host()))))
            .findFirst().orElseThrow(() -> new IllegalStateException("Missing refresh cookie"));
        sessions.save(new AndroidSessionStore.Session(accessToken, refreshCookie.value()));
    }

    @Override
    protected void handleOnDestroy() {
        authRequests.shutdown();
        apiRequests.shutdownNow();
    }
}
