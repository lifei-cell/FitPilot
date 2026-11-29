package com.fitpilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.utility.DockerImageName;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@Testcontainers(disabledWithoutDocker=true)
@DirtiesContext(classMode= DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD)
class FitPilotLlmFlowIT {
    @Container static final PostgreSQLContainer<?> POSTGRES=new PostgreSQLContainer<>(DockerImageName.parse("pgvector/pgvector:pg17").asCompatibleSubstituteFor("postgres"));
    @Container static final GenericContainer<?> REDIS=new GenericContainer<>("redis:7.4-alpine").withExposedPorts(6379);
    static final AtomicBoolean FAIL_FALLBACK=new AtomicBoolean();
    static final ConcurrentLinkedQueue<JsonNode> FALLBACK_REQUESTS = new ConcurrentLinkedQueue<>();
    static final HttpServer PRIMARY=start(true);
    static final HttpServer FALLBACK=start(false);

    @DynamicPropertySource static void properties(DynamicPropertyRegistry registry){
        registry.add("spring.datasource.url",POSTGRES::getJdbcUrl);registry.add("spring.datasource.username",POSTGRES::getUsername);registry.add("spring.datasource.password",POSTGRES::getPassword);
        registry.add("spring.data.redis.host",REDIS::getHost);registry.add("spring.data.redis.port",()->REDIS.getMappedPort(6379));
        registry.add("security.jwt.secret",()->"integration-test-secret-key-with-32-bytes-minimum");registry.add("fitpilot.events.enabled",()->"false");registry.add("fitpilot.rag.enabled",()->"false");registry.add("fitpilot.performance.rate-limit.enabled",()->"false");
        registry.add("fitpilot.operations.token",()->"ops-token");registry.add("fitpilot.llm.enabled",()->"true");registry.add("fitpilot.llm.max-retries",()->"0");
        registry.add("fitpilot.llm.primary.url",()->url(PRIMARY));registry.add("fitpilot.llm.primary.small-model",()->"primary-small");registry.add("fitpilot.llm.primary.medium-model",()->"primary-medium");registry.add("fitpilot.llm.primary.strong-model",()->"primary-strong");
        registry.add("fitpilot.llm.fallback.url",()->url(FALLBACK));registry.add("fitpilot.llm.fallback.small-model",()->"fallback-small");registry.add("fitpilot.llm.fallback.medium-model",()->"fallback-medium");registry.add("fitpilot.llm.fallback.strong-model",()->"fallback-strong");
    }
    @Autowired MockMvc mvc;@Autowired ObjectMapper json;@Autowired JdbcTemplate jdbc;

    @BeforeEach void resetProvider() {
        FAIL_FALLBACK.set(false);
        FALLBACK_REQUESTS.clear();
    }

    @Test void primaryFallbackAndRuleFallbackRemainSafeAndAudited() throws Exception {
        String token=registerAndLogin("llm_user");String session=session(token);
        JsonNode modelResponse=call(post("/api/v1/agent/sessions/"+session+"/messages").header("Authorization",bearer(token)).contentType("application/json").content(json.writeValueAsBytes(Map.of("message","分析我的训练量"))),200);
        assertThat(modelResponse.path("data").path("selectedTools").path(0).asText()).isEqualTo("get_training_volume");
        assertThat(modelResponse.path("data").path("model").asText()).isEqualTo("fallback-medium");
        assertThat(modelResponse.path("data").path("degraded").asBoolean()).isTrue();
        assertThat(modelResponse.path("data").path("answer").asText()).isEqualTo("模型分析完成");
        UUID execution = UUID.fromString(modelResponse.path("data").path("executionId").asText());
        assertThat(jdbc.queryForObject("SELECT count(*) FROM llm_invocation WHERE execution_id=?", Long.class, execution)).isEqualTo(4);
        assertThat(jdbc.queryForObject("SELECT degraded FROM agent_execution WHERE id=?", Boolean.class, execution)).isTrue();

        FAIL_FALLBACK.set(true);String second=session(token);
        JsonNode ruleResponse=call(post("/api/v1/agent/sessions/"+second+"/messages").header("Authorization",bearer(token)).contentType("application/json").content(json.writeValueAsBytes(Map.of("message","查看用户画像"))),200);
        assertThat(ruleResponse.path("data").path("model").asText()).isEqualTo("RULE_WORKFLOW");
        assertThat(ruleResponse.path("data").path("degraded").asBoolean()).isTrue();
        mvc.perform(get("/api/v1/operations/llm/status").header("X-Operations-Token","ops-token")).andExpect(status().isOk());
        mvc.perform(get("/api/v1/operations/llm/invocations").header("X-Operations-Token","wrong")).andExpect(status().isForbidden());
    }

    @Test void reviewSendsOnlyTheSelectedWorkoutFactsToTheModel() throws Exception {
        String token = registerAndLogin("llm_review");
        Long owner = jdbc.queryForObject("SELECT id FROM users WHERE username=?", Long.class, "llm_review");
        long selected = completedWorkout(owner, "所选训练", 5);
        completedWorkout(owner, "较新训练", 1);
        long exercise = jdbc.queryForObject("""
                INSERT INTO workout_exercise(workout_id,exercise_id,sequence,exercise_name,target_sets,notes)
                VALUES (?,1,1,'卧推快照',3,'exercise-note-marker') RETURNING id
                """, Long.class, selected);
        jdbc.update("""
                INSERT INTO workout_set(workout_exercise_id,set_number,weight_kg,reps,rpe,is_warmup,completed_at)
                VALUES (?,1,62.5,8,8,false,now()), (?,2,100,5,9,true,now())
                """, exercise, exercise);
        jdbc.update("""
                INSERT INTO workout_exercise(workout_id,exercise_id,sequence,exercise_name)
                SELECT ?, id, id, name FROM exercise WHERE id BETWEEN 2 AND 13
                """, selected);
        jdbc.update("""
                INSERT INTO workout_set(workout_exercise_id,set_number,weight_kg,reps,rpe,is_warmup,completed_at)
                SELECT id, 1, 85, CASE WHEN sequence=13 THEN 5 ELSE 4 END, 7, false, now()
                FROM workout_exercise WHERE workout_id=? AND sequence IN (2, 13)
                """, selected);
        String question = "复盘训练并调整计划";
        JsonNode reply = call(post("/api/v1/agent/sessions/" + session(token) + "/messages")
                .header("Authorization", bearer(token)).contentType("application/json")
                .content(json.writeValueAsBytes(Map.of("message", question, "reviewWorkoutId", selected))), 200).path("data");

        assertThat(reply.path("answer").asText()).isEqualTo("模型分析完成");
        assertThat(reply.path("model").asText()).isEqualTo("fallback-medium");
        assertThat(reply.path("confirmationRequired").asBoolean()).isFalse();
        assertThat(FALLBACK_REQUESTS).hasSize(1);
        JsonNode messages = FALLBACK_REQUESTS.element().path("messages");
        assertThat(messages.get(0).path("content").asText())
                .contains("using only supplied tool results", "use its top-level totals");
        String userPrompt = messages.get(1).path("content").asText();
        String separator = "\nSERVER_TOOL_CONTEXT:\n";
        assertThat(userPrompt).startsWith("USER_REQUEST:\n" + question + separator)
                .doesNotContain("较新训练", "exercise-note-marker", "workout-note-marker", "clientOperationId");
        JsonNode context = json.readTree(userPrompt.split(separator, 2)[1]);
        assertThat(context.size()).isEqualTo(1);
        JsonNode workout = context.path("get_workout_review");
        assertThat(workout.path("workoutId").asLong()).isEqualTo(selected);
        assertThat(workout.path("completedWorkingSets").asInt()).isEqualTo(3);
        assertThat(workout.path("heaviestWeightKg").asDouble()).isEqualTo(85);
        assertThat(workout.path("heaviestReps").asInt()).isEqualTo(5);
        assertThat(workout.path("maxRpe").asInt()).isEqualTo(8);
        assertThat(workout.path("exercises").size()).isEqualTo(12);
        JsonNode summary = workout.path("exercises").get(0);
        assertThat(summary.path("exerciseName").asText()).isEqualTo("卧推快照");
        assertThat(summary.path("targetSets").asInt()).isEqualTo(3);
        assertThat(summary.path("heaviestWeightKg").asDouble()).isEqualTo(62.5);
        assertThat(summary.path("heaviestReps").asInt()).isEqualTo(8);
        assertThat(summary.path("maxRpe").asInt()).isEqualTo(8);
        UUID execution = UUID.fromString(reply.path("executionId").asText());
        assertThat(jdbc.queryForList("SELECT task_type FROM llm_invocation WHERE execution_id=?", String.class, execution))
                .containsExactly("TRAINING_ANALYSIS", "TRAINING_ANALYSIS");
    }

    private long completedWorkout(long owner, String name, int daysAgo) {
        return jdbc.queryForObject("""
                INSERT INTO workout(user_id,name,status,started_at,completed_at,notes)
                VALUES (?,?,'COMPLETED',now()-(? * interval '1 day'),now()-(? * interval '1 day'),'workout-note-marker') RETURNING id
                """, Long.class, owner, name, daysAgo, daysAgo);
    }
    private String session(String token)throws Exception{return call(post("/api/v1/agent/sessions").header("Authorization",bearer(token)),201).path("data").path("id").asText();}
    private String registerAndLogin(String username)throws Exception{call(post("/api/v1/auth/register").contentType("application/json").content(json.writeValueAsBytes(Map.of("username",username,"email",username+"@example.com","password","password123"))),201);return call(post("/api/v1/auth/login").contentType("application/json").content(json.writeValueAsBytes(Map.of("username",username,"password","password123"))),200).path("data").path("accessToken").asText();}
    private JsonNode call(org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder request,int status)throws Exception{return json.readTree(mvc.perform(request).andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().is(status)).andReturn().getResponse().getContentAsString());}
    private String bearer(String token){return "Bearer "+token;}
    private static HttpServer start(boolean primary){try{HttpServer server=HttpServer.create(new InetSocketAddress("localhost",0),0);server.createContext("/chat",exchange->respond(exchange,primary));server.start();return server;}catch(IOException e){throw new ExceptionInInitializerError(e);}}
    private static void respond(HttpExchange exchange, boolean primary) throws IOException {
        try (exchange) {
            byte[] request = exchange.getRequestBody().readAllBytes();
            if (primary || FAIL_FALLBACK.get()) {
                exchange.sendResponseHeaders(503, -1);
                return;
            }
            ObjectMapper mapper = new ObjectMapper();
            JsonNode payload = mapper.readTree(request);
            FALLBACK_REQUESTS.add(payload);
            String content = payload.path("messages").path(0).path("content").asText().contains("FitPilot's planner")
                    ? "{\"intent\":\"TRAINING_VOLUME\",\"toolCalls\":[{\"name\":\"get_training_volume\",\"arguments\":{}}],\"responseMode\":\"analysis\"}"
                    : "模型分析完成";
            byte[] body = mapper.writeValueAsBytes(Map.of("choices", List.of(Map.of("message", Map.of("content", content))),
                    "usage", Map.of("prompt_tokens", 12, "completion_tokens", 4)));
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        }
    }
    private static String url(HttpServer server){return "http://localhost:"+server.getAddress().getPort()+"/chat";}
    @AfterAll static void stop(){PRIMARY.stop(0);FALLBACK.stop(0);}
}
