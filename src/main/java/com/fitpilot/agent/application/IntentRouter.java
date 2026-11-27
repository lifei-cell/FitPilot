package com.fitpilot.agent.application;

import com.fitpilot.agent.infrastructure.AgentRepository;
import com.fitpilot.llm.application.LlmGateway;
import com.fitpilot.llm.domain.LlmModels;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.UUID;

@Service
public class IntentRouter {
    private final AgentPlanner planner;
    private final LlmGateway llm;
    private final AgentRepository repository;

    public IntentRouter(AgentPlanner planner, LlmGateway llm, AgentRepository repository) {
        this.planner = planner;
        this.llm = llm;
        this.repository = repository;
    }

    public RoutingContext begin(long userId, UUID sessionId, String message) {
        return begin(userId, sessionId, planner.decide(message));
    }

    RoutingContext begin(long userId, UUID sessionId, LlmModels.WorkflowDecision initialDecision) {
        UUID executionId = UUID.randomUUID();
        repository.startExecution(executionId, userId, sessionId,
                initialDecision.intent(), initialDecision.tools(), LocalDateTime.now());
        return new RoutingContext(executionId, initialDecision);
    }

    public LlmModels.Result<LlmModels.WorkflowDecision> decide(RoutingContext context, String message) {
        LlmModels.Result<LlmModels.WorkflowDecision> result = llm.decide(
                context.executionId(), message, context.fallback());
        repository.updateDecision(context.executionId(), result.value().intent(), result.value().tools());
        recordUsage(context.executionId(), result);
        return result;
    }

    public void recordUsage(UUID executionId, LlmModels.Result<?> result) {
        repository.addLlmUsage(executionId, result.model(), result.promptVersion(), result.degraded(),
                result.inputTokens(), result.outputTokens(), result.costUsd());
    }

    public record RoutingContext(UUID executionId, LlmModels.WorkflowDecision fallback) {}
}
