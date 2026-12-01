package com.fitpilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fitpilot.plan.application.TrainingPlanService;
import com.fitpilot.plan.dto.TrainingPlanDtos;
import com.fitpilot.infrastructure.performance.DistributedLockService;
import com.fitpilot.infrastructure.performance.RedisTokenBucketRateLimiter;
import com.fitpilot.infrastructure.performance.TwoLevelCache;
import com.fitpilot.evaluation.application.EvaluationService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.http.HttpMethod;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.utility.DockerImageName;

import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
@Testcontainers(disabledWithoutDocker = true)
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class FitPilotApiIT {
    private static final AtomicInteger AUTH_CLIENT_IDS = new AtomicInteger();

    @Container
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>(
            DockerImageName.parse("pgvector/pgvector:pg17").asCompatibleSubstituteFor("postgres"));
    @Container
    static final GenericContainer<?> REDIS = new GenericContainer<>("redis:7.4-alpine").withExposedPorts(6379);

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("security.jwt.secret", () -> "integration-test-secret-key-with-32-bytes-minimum");
        registry.add("spring.data.redis.host", REDIS::getHost);
        registry.add("spring.data.redis.port", () -> REDIS.getMappedPort(6379));
        registry.add("fitpilot.events.enabled", () -> "false");
        registry.add("fitpilot.rag.enabled", () -> "false");
        registry.add("fitpilot.operations.token", () -> "test-operations-token");
    }

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired TrainingPlanService trainingPlanService;
    @Autowired JdbcTemplate jdbc;
    @Autowired TwoLevelCache cache;
    @Autowired RedisTokenBucketRateLimiter rateLimiter;
    @Autowired DistributedLockService locks;
    @Autowired StringRedisTemplate redis;
    @Autowired EvaluationService evaluationService;
    @Autowired @Qualifier("requestMappingHandlerMapping") RequestMappingHandlerMapping handlerMappings;
    private String authClientIp;

    @BeforeEach
    void assignAuthClientIp() {
        authClientIp = "2001:db8::" + Integer.toHexString(AUTH_CLIENT_IDS.incrementAndGet());
    }

    @Test
    void everyOperationsRouteIsDeniedBeforeControllerInvocationWithoutToken() throws Exception {
        for (var mapping : handlerMappings.getHandlerMethods().keySet()) {
            for (String pattern : mapping.getPatternValues()) {
                if (!pattern.startsWith("/api/v1/operations/")) continue;
                var methods = mapping.getMethodsCondition().getMethods();
                if (methods.isEmpty()) methods = java.util.Set.of(RequestMethod.GET);
                for (RequestMethod method : methods) {
                    String path = pattern.replaceAll("\\{[^}]+}", "0");
                    mvc.perform(request(HttpMethod.valueOf(method.name()), path)
                                    .contentType("application/json").content("{}"))
                            .andExpect(status().isForbidden())
                            .andExpect(jsonPath("$.code").value(1002));
                }
            }
        }
    }

    @Test
    void exposesPrometheusMetricsWithoutSensitiveRequestContent() throws Exception {
        mvc.perform(get("/actuator/prometheus"))
                .andExpect(status().isOk())
                .andExpect(content().string(org.hamcrest.Matchers.containsString("fitpilot_outbox_pending")))
                .andExpect(content().string(org.hamcrest.Matchers.not(
                        org.hamcrest.Matchers.containsString("password123"))));
    }

    @Test
    void completeUserPlanWorkoutPrAndAnalyticsFlow() throws Exception {
        register("flow_user");
        mvc.perform(authRequest("register").contentType("application/json")
                        .content(json.writeValueAsBytes(Map.of("username", "flow_user", "email", "other@example.com", "password", "password123"))))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(10002));
        String token = login("flow_user");

        mvc.perform(get("/api/v1/users/me").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.username").value("flow_user"));
        mvc.perform(get("/api/v1/exercises").param("size", "100"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.total").value(50));

        JsonNode plan = call(post("/api/v1/training-plans").header("Authorization", bearer(token))
                .contentType("application/json").content("""
                    {"name":"Upper A","goal":"STRENGTH","durationWeeks":8,"days":[
                      {"dayNumber":1,"name":"Upper A","exercises":[
                        {"exerciseId":1,"sequence":1,"targetSets":4,"targetRepsMin":5,"targetRepsMax":8,"targetRpe":8,"restSeconds":180},
                        {"exerciseId":2,"sequence":2,"targetSets":3,"targetRepsMin":8,"targetRepsMax":12,"targetRpe":7.5,"restSeconds":120}
                      ]},
                      {"dayNumber":2,"name":"Lower A","exercises":[
                        {"exerciseId":3,"sequence":1,"targetSets":4,"targetRepsMin":4,"targetRepsMax":6,"targetRpe":8,"restSeconds":180}
                      ]}
                    ]}
                    """), 201);
        assertThat(plan.path("data").path("days")).hasSize(2);
        assertThat(plan.path("data").path("days").get(0).path("exercises")).hasSize(2);
        long planId = plan.path("data").path("id").asLong();
        long dayId = plan.path("data").path("days").get(0).path("id").asLong();
        call(post("/api/v1/training-plans/{id}/activate", planId).header("Authorization", bearer(token)), 200);

        byte[] workoutBody = json.writeValueAsBytes(Map.of("trainingPlanId", planId, "trainingPlanDayId", dayId));
        String idempotencyKey = UUID.randomUUID().toString();
        var firstWorkout = mvc.perform(post("/api/v1/workouts").header("Authorization", bearer(token))
                        .header("Idempotency-Key", idempotencyKey).contentType("application/json").content(workoutBody))
                .andExpect(status().isCreated()).andReturn();
        var replayedWorkout = mvc.perform(post("/api/v1/workouts").header("Authorization", bearer(token))
                        .header("Idempotency-Key", idempotencyKey).contentType("application/json").content(workoutBody))
                .andExpect(status().isCreated()).andExpect(header().string("Idempotency-Replayed", "true")).andReturn();
        assertThat(replayedWorkout.getResponse().getContentAsByteArray())
                .isEqualTo(firstWorkout.getResponse().getContentAsByteArray());

        redis.getConnectionFactory().getConnection().serverCommands().flushDb();
        var databaseReplayedWorkout = mvc.perform(post("/api/v1/workouts").header("Authorization", bearer(token))
                        .header("Idempotency-Key", idempotencyKey).contentType("application/json").content(workoutBody))
                .andExpect(status().isCreated()).andReturn();
        assertThat(databaseReplayedWorkout.getResponse().getContentAsByteArray())
                .isEqualTo(firstWorkout.getResponse().getContentAsByteArray());

        redis.getConnectionFactory().getConnection().serverCommands().flushDb();
        mvc.perform(post("/api/v1/workouts").header("Authorization", bearer(token))
                        .header("Idempotency-Key", idempotencyKey).contentType("application/json")
                        .content(json.writeValueAsBytes(Map.of("trainingPlanId", planId,
                                "trainingPlanDayId", dayId, "name", "different request"))))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(50004));
        JsonNode workout = json.readTree(firstWorkout.getResponse().getContentAsByteArray());
        long workoutId = workout.path("data").path("id").asLong();
        long workoutExerciseId = workout.path("data").path("exercises").get(0).path("id").asLong();
        String addFromCatalog = "/api/v1/workouts/{workoutId}/exercises/by-catalog/{exerciseId}";
        long addedExercise = call(put(addFromCatalog, workoutId, 3L).header("Authorization", bearer(token)), 200)
                .path("data").asLong();
        assertThat(addedExercise).isPositive().isNotEqualTo(workoutExerciseId);
        mvc.perform(put(addFromCatalog, workoutId, 3L).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data").value(addedExercise));
        mvc.perform(put(addFromCatalog, workoutId, Long.MAX_VALUE).header("Authorization", bearer(token)))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value(20001));
        mvc.perform(get("/api/v1/workouts/plan-progress").param("trainingPlanId", Long.toString(planId))
                        .header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.lastCompletedDayId").doesNotExist());
        JsonNode createdSet = call(post("/api/v1/workouts/{workoutId}/exercises/{exerciseId}/sets", workoutId, workoutExerciseId)
                .header("Authorization", bearer(token)).contentType("application/json")
                .content("{\"weightKg\":80,\"reps\":5,\"rpe\":8,\"isWarmup\":false}"), 201);
        long setId = createdSet.path("data").path("id").asLong();
        JsonNode updatedSet = call(put("/api/v1/workouts/{workoutId}/sets/{setId}", workoutId, setId)
                .header("Authorization", bearer(token)).contentType("application/json")
                .content("{\"weightKg\":82.5,\"reps\":5,\"rpe\":8.5,\"rir\":1.5,\"isWarmup\":false,\"isFailure\":false}"), 200);
        assertThat(updatedSet.path("data").path("weightKg").decimalValue()).isEqualByComparingTo("82.5");
        call(delete("/api/v1/workouts/{workoutId}/sets/{setId}", workoutId, setId)
                .header("Authorization", bearer(token)), 200);
        call(post("/api/v1/workouts/{workoutId}/exercises/{exerciseId}/sets", workoutId, workoutExerciseId)
                .header("Authorization", bearer(token)).contentType("application/json")
                .content("{\"weightKg\":80,\"reps\":5,\"rpe\":8,\"isWarmup\":false,\"isFailure\":false}"), 201);

        JsonNode completed = call(post("/api/v1/workouts/{id}/complete", workoutId)
                .header("Authorization", bearer(token)), 200);
        assertThat(completed.path("data").path("workout").path("status").asText()).isEqualTo("COMPLETED");
        var completedExercises = completed.path("data").path("workout").path("exercises");
        assertThat(completedExercises).hasSize(3);
        assertThat(completedExercises.get(2).path("id").asLong()).isEqualTo(addedExercise);
        mvc.perform(put(addFromCatalog, workoutId, 3L).header("Authorization", bearer(token)))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(40002));
        assertThat(completed.path("data").path("newPersonalRecords").asInt()).isZero();
        mvc.perform(get("/api/v1/workouts/plan-progress").param("trainingPlanId", Long.toString(planId))
                        .header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.lastCompletedDayId").value(dayId));
        mvc.perform(get("/api/v1/workouts/{id}/personal-record-summary", workoutId).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.status").value("PENDING"))
                .andExpect(jsonPath("$.data.count").doesNotExist());
        JsonNode repeated = call(post("/api/v1/workouts/{id}/complete", workoutId)
                .header("Authorization", bearer(token)), 200);
        assertThat(repeated.path("data").path("newPersonalRecords").asInt()).isZero();
        mvc.perform(get("/api/v1/workouts/{id}/feedback", workoutId).header("Authorization", bearer(token)))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value(40001));
        JsonNode feedback = call(put("/api/v1/workouts/{id}/feedback", workoutId)
                .header("Authorization", bearer(token)).contentType("application/json")
                .content("{\"fatigueScore\":7,\"painScore\":2,\"notes\":\"左膝轻微紧张\"}"), 200);
        assertThat(feedback.path("data").path("fatigueScore").asInt()).isEqualTo(7);
        mvc.perform(get("/api/v1/workouts/{id}/feedback", workoutId).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.notes").value("左膝轻微紧张"));
        call(put("/api/v1/workouts/{id}/feedback", workoutId)
                .header("Authorization", bearer(token)).contentType("application/json")
                .content("{\"fatigueScore\":6,\"painScore\":0}"), 200);
        mvc.perform(get("/api/v1/workouts/{id}/feedback", workoutId).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.fatigueScore").value(6))
                .andExpect(jsonPath("$.data.painScore").value(0)).andExpect(jsonPath("$.data.notes").doesNotExist());

        mvc.perform(get("/api/v1/personal-records").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.length()").value(0));
        mvc.perform(get("/api/v1/analytics/overview").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.trainingVolume").value(0));
        mvc.perform(get("/api/v1/leaderboards/exercises/1").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.length()").value(0));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM outbox_event WHERE event_type='WorkoutCompletedEvent' "
                        + "AND status='PENDING' AND aggregate_id=?", Long.class, String.valueOf(workoutId)))
                .isEqualTo(1L);

        mvc.perform(get("/api/v1/exercises/1")).andExpect(status().isOk());
        mvc.perform(get("/api/v1/exercises/1")).andExpect(status().isOk());
        mvc.perform(get("/api/v1/performance/cache-stats").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.hits").isNumber());

        register("other_user");
        String otherToken = login("other_user");
        mvc.perform(put(addFromCatalog, workoutId, 3L).header("Authorization", bearer(otherToken)))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value(40001));
        mvc.perform(get("/api/v1/workouts/{id}", workoutId).header("Authorization", bearer(otherToken)))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/v1/workouts/{id}/personal-record-summary", workoutId).header("Authorization", bearer(otherToken)))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/v1/workouts/plan-progress").param("trainingPlanId", Long.toString(planId))
                        .header("Authorization", bearer(otherToken)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.lastCompletedDayId").doesNotExist());
        mvc.perform(put("/api/v1/workouts/{id}/feedback", workoutId).header("Authorization", bearer(otherToken))
                .contentType("application/json").content("{\"fatigueScore\":3,\"painScore\":0}"))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/v1/workouts/{id}/feedback", workoutId).header("Authorization", bearer(otherToken)))
                .andExpect(status().isNotFound());
    }

    @Test
    void firstSessionActivatesAndStartsAtomicallyWithDurableReplay() throws Exception {
        register("first_session_user");
        String token = login("first_session_user");
        String request = """
                {"name":"Starter Plan","goal":"GENERAL_FITNESS","durationWeeks":4,"days":[
                  {"dayNumber":2,"name":"Second Day","exercises":[
                    {"exerciseId":2,"sequence":1,"targetSets":2,"targetRepsMin":8,"targetRepsMax":10}]},
                  {"dayNumber":1,"name":"First Day","exercises":[
                    {"exerciseId":1,"sequence":1,"targetSets":3,"targetRepsMin":5,"targetRepsMax":8}]}]}
                """;
        String key = UUID.randomUUID().toString();
        var started = call(post("/api/v1/workouts/first-session").header("Authorization", bearer(token))
                .header("Idempotency-Key", key).contentType("application/json").content(request), 201).path("data");
        long workoutId = started.path("id").asLong();
        long planId = started.path("trainingPlanId").asLong();
        assertThat(started.path("status").asText()).isEqualTo("IN_PROGRESS");
        assertThat(started.path("name").asText()).isEqualTo("First Day");
        assertThat(started.path("exercises").get(0).path("targetSets").asInt()).isEqualTo(3);
        var plan = call(get("/api/v1/training-plans/active/current").header("Authorization", bearer(token)), 200).path("data");
        assertThat(plan.path("id").asLong()).isEqualTo(planId);
        assertThat(started.path("trainingPlanDayId").asLong()).isEqualTo(plan.path("days").get(0).path("id").asLong());

        redis.getConnectionFactory().getConnection().serverCommands().flushDb();
        var replay = call(post("/api/v1/workouts/first-session").header("Authorization", bearer(token))
                .header("Idempotency-Key", key).contentType("application/json").content(request), 201).path("data");
        assertThat(replay).isEqualTo(started);
        mvc.perform(post("/api/v1/workouts/first-session").header("Authorization", bearer(token))
                        .header("Idempotency-Key", key).contentType("application/json")
                        .content(request.replace("Starter Plan", "Different Plan")))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(50004));

        call(post("/api/v1/workouts/{id}/cancel", workoutId).header("Authorization", bearer(token)), 200);
        var eventsBefore = jdbc.queryForObject("SELECT COUNT(*) FROM outbox_event", Long.class);
        mvc.perform(post("/api/v1/workouts/first-session").header("Authorization", bearer(token))
                        .header("Idempotency-Key", UUID.randomUUID().toString()).contentType("application/json").content(request))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(30002));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM outbox_event", Long.class)).isEqualTo(eventsBefore);
        mvc.perform(get("/api/v1/training-plans").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.total").value(1))
                .andExpect(jsonPath("$.data.items[0].id").value(planId));
        mvc.perform(get("/api/v1/workouts").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.total").value(1));
    }

    @Test
    void webContractsSupportRefreshPlanEditingSingleWorkoutAndNotifications() throws Exception {
        JsonNode user = register("web_contract_user");
        long userId = user.path("data").path("id").asLong();
        var login = mvc.perform(authRequest("login").contentType("application/json")
                        .content(json.writeValueAsBytes(Map.of("username", "web_contract_user", "password", "password123"))))
                .andExpect(status().isOk()).andExpect(cookie().httpOnly("fitpilot_refresh", true)).andReturn();
        var refreshCookie = login.getResponse().getCookie("fitpilot_refresh");
        assertThat(refreshCookie).isNotNull();
        String token = json.readTree(login.getResponse().getContentAsByteArray()).path("data").path("accessToken").asText();
        var refreshed = mvc.perform(authRequest("refresh").cookie(refreshCookie))
                .andExpect(status().isOk()).andExpect(cookie().httpOnly("fitpilot_refresh", true)).andReturn();
        assertThat(json.readTree(refreshed.getResponse().getContentAsByteArray()).path("data").path("accessToken").asText())
                .isNotBlank();

        JsonNode plan = call(post("/api/v1/training-plans").header("Authorization", bearer(token))
                .contentType("application/json").content("""
                    {"name":"Web Draft","goal":"STRENGTH","durationWeeks":8,"days":[
                      {"dayNumber":1,"name":"Lower","exercises":[
                        {"exerciseId":1,"sequence":1,"targetSets":3,"targetRepsMin":4,"targetRepsMax":6,"targetRpe":8,"restSeconds":180}
                      ]}
                    ]}
                    """), 201);
        long planId = plan.path("data").path("id").asLong();
        JsonNode updated = call(put("/api/v1/training-plans/{id}", planId).header("Authorization", bearer(token))
                .contentType("application/json").content("""
                    {"version":1,"name":"Web Strength","goal":"STRENGTH","durationWeeks":10,"days":[
                      {"dayNumber":1,"name":"Lower A","exercises":[
                        {"exerciseId":1,"sequence":1,"targetSets":4,"targetRepsMin":4,"targetRepsMax":6,"targetRpe":8.5,"restSeconds":180}
                      ]}
                    ]}
                    """), 200);
        assertThat(updated.path("data").path("version").asInt()).isEqualTo(2);
        assertThat(updated.path("data").path("days").get(0).path("exercises").get(0).path("exerciseName").asText()).isEqualTo("杠铃卧推");
        long dayId = updated.path("data").path("days").get(0).path("id").asLong();
        mvc.perform(put("/api/v1/training-plans/{id}", planId).header("Authorization", bearer(token))
                        .contentType("application/json").content("""
                            {"version":1,"name":"Stale","goal":"STRENGTH","durationWeeks":8,"days":[
                              {"dayNumber":1,"name":"Lower","exercises":[{"exerciseId":1,"sequence":1,"targetSets":3,"targetRepsMin":4,"targetRepsMax":6}]}
                            ]}
                            """))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(50001));
        call(post("/api/v1/training-plans/{id}/activate", planId).header("Authorization", bearer(token)), 200);

        byte[] workoutBody = json.writeValueAsBytes(Map.of("trainingPlanId", planId, "trainingPlanDayId", dayId));
        JsonNode workout = call(post("/api/v1/workouts").header("Authorization", bearer(token))
                .header("Idempotency-Key", UUID.randomUUID().toString()).contentType("application/json").content(workoutBody), 201);
        mvc.perform(post("/api/v1/workouts").header("Authorization", bearer(token))
                        .header("Idempotency-Key", UUID.randomUUID().toString()).contentType("application/json").content(workoutBody))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value(40005));
        mvc.perform(get("/api/v1/workouts/active/current").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.id").value(workout.path("data").path("id").asLong()));

        jdbc.update("""
                INSERT INTO personal_record(user_id, exercise_id, record_type, weight_kg, reps, estimated_1rm, achieved_at, created_at)
                VALUES (?, 50, 'ESTIMATED_1RM', 100, 5, 116.67, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                """, userId);
        mvc.perform(get("/api/v1/leaderboards/exercises/50").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data[0].username").value("web_contract_user"));

        jdbc.update("INSERT INTO user_notification(user_id, source_event_id, type, title, message) VALUES (?, ?, 'TEST', '测试通知', '前端契约')",
                userId, UUID.randomUUID());
        mvc.perform(get("/api/v1/notifications/unread-count").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.count").value(1));
        mvc.perform(post("/api/v1/notifications/read-all").header("Authorization", bearer(token)))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/notifications/unread-count").header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.count").value(0));

        mvc.perform(authRequest("logout").cookie(refreshed.getResponse().getCookie("fitpilot_refresh")))
                .andExpect(status().isOk()).andExpect(cookie().maxAge("fitpilot_refresh", 0));
    }

    @Test
    void performancePrimitivesAreAtomicAndBlockPenetration() throws Exception {
        String scope = UUID.randomUUID().toString();
        assertThat(rateLimiter.consume(scope, 2, 1).allowed()).isTrue();
        assertThat(rateLimiter.consume(scope, 2, 1).allowed()).isTrue();
        assertThat(rateLimiter.consume(scope, 2, 1).allowed()).isFalse();

        String lockKey = "fitpilot:test:lock:" + scope;
        var first = locks.tryLock(lockKey, Duration.ofSeconds(5));
        assertThat(first).isPresent();
        assertThat(locks.tryLock(lockKey, Duration.ofSeconds(5))).isEmpty();
        first.orElseThrow().close();
        var reacquired = locks.tryLock(lockKey, Duration.ofSeconds(5));
        assertThat(reacquired).isPresent();
        reacquired.orElseThrow().close();

        AtomicInteger loads = new AtomicInteger();
        String cacheId = UUID.randomUUID().toString();
        assertThat(cache.get("missing-test", cacheId, String.class,
                () -> { loads.incrementAndGet(); return Optional.empty(); })).isEmpty();
        assertThat(cache.get("missing-test", cacheId, String.class,
                () -> { loads.incrementAndGet(); return Optional.empty(); })).isEmpty();
        assertThat(loads).hasValue(1);

        AtomicInteger concurrentLoads = new AtomicInteger();
        String hotId = UUID.randomUUID().toString();
        var executor = Executors.newFixedThreadPool(12);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<Optional<String>>> futures = java.util.stream.IntStream.range(0, 24)
                .mapToObj(index -> executor.submit(() -> {
                    start.await();
                    return cache.get("single-flight-test", hotId, String.class, () -> {
                        concurrentLoads.incrementAndGet();
                        LockSupport.parkNanos(Duration.ofMillis(30).toNanos());
                        return Optional.of("hot-value");
                    });
                })).toList();
        start.countDown();
        for (Future<Optional<String>> future : futures) {
            assertThat(future.get(2, TimeUnit.SECONDS)).contains("hot-value");
        }
        executor.shutdownNow();
        assertThat(concurrentLoads).hasValue(1);
    }

    @Test
    void rollsBackWholePlanWhenExerciseInsertFails() throws Exception {
        JsonNode user = register("rollback_user");
        long userId = user.path("data").path("id").asLong();
        String overlongNotes = "x".repeat(300);
        var exercise = new TrainingPlanDtos.ExerciseRequest(1L, 1, 3, 5, 8,
                new BigDecimal("8"), 120, overlongNotes);
        var request = new TrainingPlanDtos.CreateRequest("rollback", null, "STRENGTH", 8,
                List.of(new TrainingPlanDtos.DayRequest(1, "day", null, List.of(exercise))));

        assertThatThrownBy(() -> trainingPlanService.create(userId, request))
                .isInstanceOf(DataIntegrityViolationException.class);
        Long count = jdbc.queryForObject("SELECT COUNT(*) FROM training_plan WHERE user_id=?", Long.class, userId);
        assertThat(count).isZero();
    }

    @Test
    void loginRateLimitReturns429AfterTokenBucketIsExhausted() throws Exception {
        var requestBody = json.writeValueAsBytes(Map.of("username", "missing-user", "password", "password123"));
        for (int i = 0; i < 10; i++) {
            mvc.perform(post("/api/v1/auth/login").with(request -> {
                        request.setRemoteAddr("198.51.100.42");
                        return request;
                    }).contentType("application/json").content(requestBody))
                    .andExpect(status().isUnauthorized());
        }
        mvc.perform(post("/api/v1/auth/login").with(request -> {
                    request.setRemoteAddr("198.51.100.42");
                    return request;
                }).contentType("application/json").content(requestBody))
                .andExpect(status().isTooManyRequests())
                .andExpect(jsonPath("$.code").value(50002));
    }

    @Test
    void agentRequiresOwnerConfirmationAndAuditsToolCalls() throws Exception {
        JsonNode owner=register("agent_owner"); String ownerToken=login("agent_owner");
        register("agent_other"); String otherToken=login("agent_other");
        JsonNode session=call(post("/api/v1/agent/sessions").header("Authorization",bearer(ownerToken)),201);
        String sessionId=session.path("data").path("id").asText();
        JsonNode proposal=call(post("/api/v1/agent/sessions/"+sessionId+"/messages")
                .header("Authorization",bearer(ownerToken)).contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("message","帮我制定新计划"))),200);
        assertThat(proposal.path("data").path("confirmationRequired").asBoolean()).isTrue();
        String actionId=proposal.path("data").path("pendingAction").path("id").asText();
        String confirmationToken=proposal.path("data").path("pendingAction").path("confirmationToken").asText();
        assertThat(Instant.parse(proposal.path("data").path("pendingAction").path("expiresAt").asText())).isAfter(Instant.now());
        JsonNode pending=call(get("/api/v1/agent/sessions/"+sessionId+"/pending-actions")
                .header("Authorization",bearer(ownerToken)),200);
        assertThat(pending.path("data")).hasSize(1);
        JsonNode rotated=call(post("/api/v1/agent/pending-actions/"+actionId+"/confirmation-token")
                .header("Authorization",bearer(ownerToken)),200);
        confirmationToken=rotated.path("data").path("confirmationToken").asText();
        long ownerId=owner.path("data").path("id").asLong();
        assertThat(jdbc.queryForObject("SELECT count(*) FROM training_plan WHERE user_id=?",Long.class,ownerId)).isZero();

        mvc.perform(post("/api/v1/agent/pending-actions/"+actionId+"/confirm").header("Authorization",bearer(otherToken))
                .contentType("application/json").content(json.writeValueAsBytes(Map.of("confirmationToken",confirmationToken))))
                .andExpect(status().isNotFound());
        call(post("/api/v1/agent/pending-actions/"+actionId+"/confirm").header("Authorization",bearer(ownerToken))
                .contentType("application/json").content(json.writeValueAsBytes(Map.of("confirmationToken",confirmationToken))),200);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM training_plan WHERE user_id=? AND status='DRAFT'",Long.class,ownerId)).isEqualTo(1);
        mvc.perform(post("/api/v1/agent/pending-actions/"+actionId+"/confirm").header("Authorization",bearer(ownerToken))
                .contentType("application/json").content(json.writeValueAsBytes(Map.of("confirmationToken",confirmationToken))))
                .andExpect(status().isConflict());
        assertThat(jdbc.queryForObject("SELECT count(*) FROM agent_execution WHERE user_id=?",Long.class,ownerId)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM agent_tool_call",Long.class)).isGreaterThanOrEqualTo(7);

        mvc.perform(post("/mcp").header("Authorization",bearer(ownerToken))
                .header("MCP-Protocol-Version","2026-07-28").header("Mcp-Method","tools/call").header("Mcp-Name","get_user_profile")
                .contentType("application/json").content("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{}}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.result.content[0].type").value("text"));
    }

    @Test
    void persistsAndManagesAgentConversationHistory() throws Exception {
        register("history_owner"); String token=login("history_owner");
        register("history_other"); String other=login("history_other");
        String sessionId=call(post("/api/v1/agent/sessions").header("Authorization",bearer(token)),201)
                .path("data").path("id").asText();
        call(post("/api/v1/agent/sessions/"+sessionId+"/messages").header("Authorization",bearer(token))
                .contentType("application/json").content("{\"message\":\"查看我的用户画像\"}"),200);

        JsonNode sessions=call(get("/api/v1/agent/sessions").header("Authorization",bearer(token)),200);
        assertThat(sessions.path("data").path("items")).hasSize(1);
        assertThat(sessions.path("data").path("items").get(0).path("title").asText()).isEqualTo("查看我的用户画像");
        JsonNode history=call(get("/api/v1/agent/sessions/"+sessionId+"/history?limit=1")
                .header("Authorization",bearer(token)),200);
        assertThat(history.path("data").path("items")).hasSize(1);
        assertThat(history.path("data").path("nextBeforeId").isNumber()).isTrue();
        assertThat(jdbc.queryForObject("SELECT count(*) FROM agent_message WHERE session_id=?::uuid",Long.class,sessionId))
                .isEqualTo(2);

        mvc.perform(get("/api/v1/agent/sessions/"+sessionId+"/history").header("Authorization",bearer(other)))
                .andExpect(status().isNotFound());
        call(patch("/api/v1/agent/sessions/"+sessionId).header("Authorization",bearer(token))
                .contentType("application/json").content("{\"title\":\"跨设备训练咨询\",\"status\":\"ARCHIVED\"}"),200);
        JsonNode archived=call(get("/api/v1/agent/sessions?status=ARCHIVED").header("Authorization",bearer(token)),200);
        assertThat(archived.path("data").path("items").get(0).path("title").asText()).isEqualTo("跨设备训练咨询");
        call(delete("/api/v1/agent/sessions/"+sessionId).header("Authorization",bearer(token)),200);
        mvc.perform(get("/api/v1/agent/sessions/"+sessionId+"/history").header("Authorization",bearer(token)))
                .andExpect(status().isNotFound());
    }

    @Test
    void reviewsOnlyTheSelectedCompletedWorkoutWithoutProposingChanges() throws Exception {
        long owner = register("review_owner").path("data").path("id").asLong();
        long other = register("review_other").path("data").path("id").asLong();
        String token = login("review_owner");
        long selected = seedQuickWorkout(owner, "COMPLETED", 3, 1, 60);
        seedQuickWorkout(owner, "COMPLETED", 1, 1, 100);
        long foreign = seedQuickWorkout(other, "COMPLETED", 1, 1, 200);
        long inProgress = seedQuickWorkout(owner, "IN_PROGRESS", 0, 1, 70);
        long exercise = jdbc.queryForObject("""
                UPDATE workout_exercise SET target_sets=3, exercise_name='杠铃卧推', notes='private exercise note'
                WHERE workout_id=? RETURNING id
                """, Long.class, selected);
        jdbc.update("""
                INSERT INTO workout_set(workout_exercise_id,set_number,weight_kg,reps,is_warmup,completed_at)
                VALUES (?,2,150,6,true,now()), (?,3,160,3,false,NULL)
                """, exercise, exercise);
        String sessionId = call(post("/api/v1/agent/sessions").header("Authorization", bearer(token)), 201)
                .path("data").path("id").asText();
        String messages = "/api/v1/agent/sessions/" + sessionId + "/messages";
        String question = "分析这次训练，调整训练计划";
        JsonNode reply = call(post(messages).header("Authorization", bearer(token)).contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("message", question, "reviewWorkoutId", selected))), 200).path("data");

        assertThat(reply.path("intent").asText()).isEqualTo("REVIEW_WORKOUT");
        assertThat(reply.path("selectedTools")).hasSize(1);
        assertThat(reply.path("selectedTools").get(0).asText()).isEqualTo("get_workout_review");
        assertThat(reply.path("confirmationRequired").asBoolean()).isFalse();
        assertThat(reply.path("answer").asText()).contains("1 个正式组", "杠铃卧推 实做 1/3 组");
        UUID execution = UUID.fromString(reply.path("executionId").asText());
        JsonNode evidence = json.readTree(jdbc.queryForObject("""
                SELECT response_payload::text FROM agent_tool_call WHERE execution_id=? AND tool_name='get_workout_review'
                """, String.class, execution));
        assertThat(evidence.path("workoutId").asLong()).isEqualTo(selected);
        assertThat(evidence.path("exercises").get(0).path("heaviestWeightKg").asDouble()).isEqualTo(60);
        assertThat(evidence.toString()).doesNotContain("private exercise note", "clientOperationId");
        assertThat(jdbc.queryForObject("SELECT count(*) FROM agent_pending_action WHERE user_id=?", Long.class, owner)).isZero();

        call(post(messages).header("Authorization", bearer(token)).contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("message", question, "reviewWorkoutId", foreign))), 404);
        call(post(messages).header("Authorization", bearer(token)).contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("message", question, "reviewWorkoutId", inProgress))), 400);
        JsonNode history = call(get("/api/v1/agent/sessions/" + sessionId + "/history")
                .header("Authorization", bearer(token)), 200).path("data").path("items");
        assertThat(history).hasSize(2);
        assertThat(history.get(0).path("metadata").path("reviewWorkoutId").asLong()).isEqualTo(selected);
    }

    @Test
    void confirmsExplainableAdjustmentAsNewDraftWithoutChangingActivePlan() throws Exception {
        JsonNode user=register("adjustment_owner"); String token=login("adjustment_owner");
        long userId=user.path("data").path("id").asLong();
        JsonNode plan=call(post("/api/v1/training-plans").header("Authorization",bearer(token))
                .contentType("application/json").content("""
                {"name":"调整基线","goal":"STRENGTH","durationWeeks":8,"days":[
                  {"dayNumber":1,"name":"上肢","exercises":[{"exerciseId":1,"sequence":1,"targetSets":3,"targetRepsMin":6,"targetRepsMax":8,"targetRpe":8,"restSeconds":120}]},
                  {"dayNumber":2,"name":"下肢","exercises":[{"exerciseId":3,"sequence":1,"targetSets":3,"targetRepsMin":6,"targetRepsMax":8,"targetRpe":8,"restSeconds":120}]}
                ]}
                """),201);
        long planId=plan.path("data").path("id").asLong();
        long dayId=plan.path("data").path("days").get(0).path("id").asLong();
        call(post("/api/v1/training-plans/{id}/activate",planId).header("Authorization",bearer(token)),200);
        for(int i=0;i<3;i++) {
            Long workoutId=jdbc.queryForObject("""
                    INSERT INTO workout(user_id,training_plan_id,training_plan_day_id,name,status,started_at,completed_at,duration_seconds)
                    VALUES (?,?,?,'历史训练','COMPLETED',CURRENT_TIMESTAMP-INTERVAL '2 hours',CURRENT_TIMESTAMP-INTERVAL '1 hour',3600)
                    RETURNING id
                    """,Long.class,userId,planId,dayId);
            if(i<2) jdbc.update("INSERT INTO workout_feedback(workout_id,user_id,fatigue_score,pain_score) VALUES (?,?,5,0)",workoutId,userId);
        }
        String sessionId=call(post("/api/v1/agent/sessions").header("Authorization",bearer(token)),201)
                .path("data").path("id").asText();
        JsonNode response=call(post("/api/v1/agent/sessions/"+sessionId+"/messages")
                .header("Authorization",bearer(token)).contentType("application/json")
                .content("{\"message\":\"根据最近训练反馈调整计划\"}"),200);
        assertThat(response.path("data").path("pendingAction").path("toolName").asText()).isEqualTo("adjust_training_plan");
        String actionId=response.path("data").path("pendingAction").path("id").asText();
        String confirmation=response.path("data").path("pendingAction").path("confirmationToken").asText();
        call(post("/api/v1/agent/pending-actions/"+actionId+"/confirm").header("Authorization",bearer(token))
                .contentType("application/json").content(json.writeValueAsBytes(Map.of("confirmationToken",confirmation))),200);

        assertThat(jdbc.queryForObject("SELECT id FROM training_plan WHERE user_id=? AND status='ACTIVE'",Long.class,userId)).isEqualTo(planId);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM training_plan WHERE user_id=? AND status='DRAFT'",Long.class,userId)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT status FROM plan_adjustment WHERE user_id=?",String.class,userId)).isEqualTo("ACCEPTED");
        assertThat(jdbc.queryForObject("SELECT status FROM agent_pending_action WHERE id=? AND user_id=?",
                String.class, UUID.fromString(actionId), userId)).isEqualTo("EXECUTED");
    }

    @Test
    void runsVersionedAgentEvaluationDataset() throws Exception {
        JsonNode started=call(post("/api/v1/operations/evaluations/agent/runs")
                .header("X-Operations-Token","test-operations-token").contentType("application/json")
                .content("{\"mode\":\"RULE_WORKFLOW\"}"),202);
        String runId=started.path("data").path("runId").asText();
        org.awaitility.Awaitility.await().atMost(Duration.ofSeconds(10)).untilAsserted(()->{
            JsonNode run=call(get("/api/v1/operations/evaluations/runs/"+runId)
                    .header("X-Operations-Token","test-operations-token"),200).path("data");
            assertThat(run.path("status").asText()).isEqualTo("SUCCEEDED");
            assertThat(run.path("totalCases").asInt()).isGreaterThanOrEqualTo(150);
            assertThat(run.path("metrics").path("toolSelectionAccuracy").asDouble()).isGreaterThanOrEqualTo(0.95);
            assertThat(run.path("metrics").path("taskSuccessRate").asDouble()).isGreaterThanOrEqualTo(0.95);
            assertThat(run.path("metrics").path("constraintViolationRate").asDouble()).isZero();
        });
    }

    @Test
    void timesOutExpiredQueuedEvaluationAndRecoversExpiredWorkerLease() throws Exception {
        UUID timedOut = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO agent_eval_run(id,dataset_version,mode,model,prompt_version,status,queued_at,deadline_at,request_payload)
                VALUES (?,'agent-fixture','RULE_WORKFLOW','RULE_WORKFLOW','test','QUEUED',now()-interval '2 minutes',
                        now()-interval '1 minute','{"mode":"RULE_WORKFLOW"}'::jsonb)
                """, timedOut);
        evaluationService.recover();
        assertThat(jdbc.queryForObject("SELECT status FROM agent_eval_run WHERE id=?", String.class, timedOut))
                .isEqualTo("TIMED_OUT");

        UUID recovered = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO agent_eval_run(id,dataset_version,mode,model,prompt_version,status,queued_at,started_at,
                                           deadline_at,heartbeat_at,lease_expires_at,worker_id,request_payload)
                VALUES (?,'agent-fixture','RULE_WORKFLOW','RULE_WORKFLOW','test','RUNNING',now()-interval '2 minutes',
                        now()-interval '2 minutes',now()+interval '2 minutes',now()-interval '2 minutes',
                        now()-interval '1 minute','dead-worker','{"mode":"RULE_WORKFLOW"}'::jsonb)
                """, recovered);
        evaluationService.recover();
        org.awaitility.Awaitility.await().atMost(Duration.ofSeconds(10)).untilAsserted(() -> {
            var run = evaluationService.find(recovered).orElseThrow();
            assertThat(run.status()).isEqualTo("SUCCEEDED");
            assertThat(run.attemptCount()).isEqualTo(1);
        });
    }

    @Test
    void previousSetsAreOwnedCompletedWorkingSetsAndReadOnly() throws Exception {
        register("quick_owner");
        long owner = jdbc.queryForObject("SELECT id FROM users WHERE username='quick_owner'", Long.class);
        register("quick_other");
        long other = jdbc.queryForObject("SELECT id FROM users WHERE username='quick_other'", Long.class);
        String token = login("quick_owner");
        long current = seedQuickWorkout(owner, "IN_PROGRESS", 0, 1, 0);
        long currentExercise = jdbc.queryForObject("SELECT id FROM workout_exercise WHERE workout_id=?", Long.class, current);
        String path = "/api/v1/workouts/" + current + "/exercises/" + currentExercise + "/previous-sets";
        mvc.perform(get(path).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.length()").value(0));
        seedQuickWorkout(owner, "COMPLETED", 5, 1, 40);
        long latest = seedQuickWorkout(owner, "COMPLETED", 4, 1, 60);
        long latestExercise = jdbc.queryForObject("SELECT id FROM workout_exercise WHERE workout_id=?", Long.class, latest);
        jdbc.update("INSERT INTO workout_set(workout_exercise_id,set_number,weight_kg,reps,is_warmup,completed_at) VALUES (?,2,20,15,true,now()), (?,3,62.5,8,false,now())", latestExercise, latestExercise);
        seedQuickWorkout(owner, "CANCELLED", 3, 1, 90);
        seedQuickWorkout(owner, "COMPLETED", 2, 2, 95);
        seedQuickWorkout(other, "COMPLETED", 1, 1, 100);
        mvc.perform(get(path).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].weightKg").value(60))
                .andExpect(jsonPath("$.data[1].reps").value(8));
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set WHERE workout_exercise_id=?", Long.class, currentExercise)).isEqualTo(1);
        mvc.perform(get(path).header("Authorization", bearer(login("quick_other"))))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/v1/workouts/" + current + "/exercises/" + latestExercise + "/previous-sets")
                .header("Authorization", bearer(token))).andExpect(status().isNotFound());
    }

    @Test
    void offlineSetReceiptsSurviveRedisLossDeletionAndCompletion() throws Exception {
        register("offline_owner");
        register("offline_other");
        long owner = jdbc.queryForObject("SELECT id FROM users WHERE username='offline_owner'", Long.class);
        String token = login("offline_owner");
        long workout = seedQuickWorkout(owner, "IN_PROGRESS", 0, 1, 0);
        long exercise = jdbc.queryForObject("SELECT id FROM workout_exercise WHERE workout_id=?", Long.class, workout);
        String path = "/api/v1/workouts/" + workout + "/exercises/" + exercise + "/sets";
        String operation = UUID.randomUUID().toString();
        String body = "{\"weightKg\":60,\"reps\":10,\"isWarmup\":false,\"isFailure\":false}";
        JsonNode first = call(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", operation)
                .contentType("application/json").content(body), 201);
        redis.getConnectionFactory().getConnection().serverCommands().flushDb();
        try (var executor = Executors.newFixedThreadPool(2)) {
            var requests = java.util.stream.IntStream.range(0, 2).mapToObj(index -> executor.submit(() ->
                call(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", operation)
                    .contentType("application/json").content(body), 201))).toList();
            for (var response : requests) assertThat(response.get(10, TimeUnit.SECONDS).path("data")).isEqualTo(first.path("data"));
        }
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set WHERE workout_exercise_id=?", Long.class, exercise)).isEqualTo(2);
        mvc.perform(get("/api/v1/workouts/" + workout).header("Authorization", bearer(token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.exercises[0].sets[1].clientOperationId").value(operation));
        mvc.perform(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", operation)
                .contentType("application/json").content(body.replace("60", "70"))).andExpect(status().isConflict());
        mvc.perform(post(path).header("Authorization", bearer(login("offline_other"))).header("Client-Operation-Id", operation)
                .contentType("application/json").content(body)).andExpect(status().isNotFound());
        long setId = first.path("data").path("id").asLong();
        call(delete("/api/v1/workouts/" + workout + "/sets/" + setId).header("Authorization", bearer(token)), 200);
        jdbc.update("UPDATE workout SET status='COMPLETED' WHERE id=?", workout);
        JsonNode replay = call(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", operation)
                .contentType("application/json").content(body), 201);
        assertThat(replay.path("data")).isEqualTo(first.path("data"));
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set WHERE id=?", Long.class, setId)).isZero();
        mvc.perform(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", UUID.randomUUID())
                .contentType("application/json").content(body)).andExpect(status().isConflict());
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set_receipt WHERE workout_id=?", Long.class, workout)).isEqualTo(1);
    }

    @Test
    void crossDeviceCompletionRejectsUnsyncedSetAndKeepsDatabaseFactIntact() throws Exception {
        register("cross_device_owner");
        long owner = jdbc.queryForObject("SELECT id FROM users WHERE username='cross_device_owner'", Long.class);
        String token = login("cross_device_owner");
        long workout = seedQuickWorkout(owner, "IN_PROGRESS", 0, 1, 60);
        long exercise = jdbc.queryForObject("SELECT id FROM workout_exercise WHERE workout_id=?", Long.class, workout);
        String path = "/api/v1/workouts/" + workout + "/exercises/" + exercise + "/sets";
        String operation = UUID.randomUUID().toString();

        // Device B completes the shared workout while device A still has a local, unsent set.
        call(post("/api/v1/workouts/" + workout + "/complete").header("Authorization", bearer(token)), 200);

        mvc.perform(post(path).header("Authorization", bearer(token)).header("Client-Operation-Id", operation)
                        .contentType("application/json")
                        .content("{\"weightKg\":62.5,\"reps\":8,\"isWarmup\":false,\"isFailure\":false}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(40002));

        assertThat(jdbc.queryForObject("SELECT status FROM workout WHERE id=?", String.class, workout))
                .isEqualTo("COMPLETED");
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set WHERE workout_exercise_id=?", Long.class, exercise))
                .isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM workout_set_receipt WHERE workout_id=?", Long.class, workout))
                .isZero();
    }

    private long seedQuickWorkout(long owner, String state, int daysAgo, long exerciseId, int weight) {
        long id = jdbc.queryForObject("INSERT INTO workout(user_id,name,status,started_at,completed_at) VALUES (?, 'Quick', ?, now() - (? * interval '1 day'), now() - (? * interval '1 day')) RETURNING id",
                Long.class, owner, state, daysAgo, daysAgo);
        long exercise = jdbc.queryForObject("INSERT INTO workout_exercise(workout_id,exercise_id,sequence,exercise_name) VALUES (?,?,1,'Quick') RETURNING id", Long.class, id, exerciseId);
        jdbc.update("INSERT INTO workout_set(workout_exercise_id,set_number,weight_kg,reps,completed_at) VALUES (?,1,?,10,now())", exercise, weight);
        return id;
    }

    private JsonNode register(String username) throws Exception {
        return call(authRequest("register").contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("username", username, "email", username + "@example.com",
                        "password", "password123"))), 201);
    }

    private String login(String username) throws Exception {
        JsonNode response = call(authRequest("login").contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("username", username, "password", "password123"))), 200);
        return response.path("data").path("accessToken").asText();
    }

    private MockHttpServletRequestBuilder authRequest(String action) {
        return post("/api/v1/auth/" + action).with(request -> {
            request.setRemoteAddr(authClientIp);
            return request;
        });
    }

    private JsonNode call(MockHttpServletRequestBuilder request, int expectedStatus)
            throws Exception {
        String body = mvc.perform(request).andExpect(status().is(expectedStatus)).andReturn().getResponse().getContentAsString();
        return json.readTree(body);
    }

    private String bearer(String token) { return "Bearer " + token; }
}
