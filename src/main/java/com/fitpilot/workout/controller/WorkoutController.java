package com.fitpilot.workout.controller;

import com.fitpilot.common.response.ApiResponse;
import com.fitpilot.common.response.PageResult;
import com.fitpilot.common.idempotency.IdempotencyRequest;
import com.fitpilot.common.security.CurrentUser;
import com.fitpilot.plan.dto.TrainingPlanDtos;
import com.fitpilot.workout.application.WorkoutService;
import com.fitpilot.workout.application.RecoverableSetService;
import com.fitpilot.workout.application.WorkoutFeedbackService;
import com.fitpilot.workout.dto.WorkoutDtos;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.Positive;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.*;

import java.time.LocalDateTime;

@Validated
@RestController
@RequestMapping("/api/v1/workouts")
public class WorkoutController {
    private final WorkoutService service;
    private final WorkoutFeedbackService feedback;
    private final RecoverableSetService recoverableSets;
    public WorkoutController(WorkoutService service, WorkoutFeedbackService feedback, RecoverableSetService recoverableSets) {
        this.service = service; this.feedback = feedback; this.recoverableSets = recoverableSets;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    ApiResponse<WorkoutDtos.WorkoutView> create(@Valid @RequestBody WorkoutDtos.CreateRequest request,
                                                Authentication auth, HttpServletRequest servletRequest) {
        return ApiResponse.success(service.create(CurrentUser.id(auth), request,
                IdempotencyRequest.from(servletRequest)));
    }

    @PostMapping("/first-session")
    @ResponseStatus(HttpStatus.CREATED)
    ApiResponse<WorkoutDtos.WorkoutView> firstSession(@Valid @RequestBody TrainingPlanDtos.CreateRequest request,
                                                      Authentication auth, HttpServletRequest servletRequest) {
        return ApiResponse.success(service.startFirst(CurrentUser.id(auth), request, IdempotencyRequest.from(servletRequest)));
    }

    @GetMapping("/{id}")
    ApiResponse<WorkoutDtos.WorkoutView> get(@PathVariable long id, Authentication auth) {
        return ApiResponse.success(service.get(CurrentUser.id(auth), id));
    }

    @GetMapping("/active/current")
    ApiResponse<WorkoutDtos.WorkoutView> active(Authentication auth) {
        return ApiResponse.success(service.active(CurrentUser.id(auth)));
    }

    @GetMapping("/plan-progress")
    ApiResponse<WorkoutDtos.PlanProgressView> planProgress(@RequestParam @Positive long trainingPlanId,
                                                            Authentication auth) {
        return ApiResponse.success(service.planProgress(CurrentUser.id(auth), trainingPlanId));
    }

    @GetMapping("/{id}/personal-record-summary")
    ApiResponse<WorkoutDtos.PersonalRecordSummary> personalRecordSummary(@PathVariable long id,
                                                                          Authentication auth) {
        return ApiResponse.success(service.personalRecordSummary(CurrentUser.id(auth), id));
    }

    @GetMapping
    ApiResponse<PageResult<WorkoutDtos.WorkoutSummary>> list(
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE_TIME) LocalDateTime startDate,
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE_TIME) LocalDateTime endDate,
            @RequestParam(required = false) String status,
            @RequestParam(defaultValue = "1") @Min(1) long page,
            @RequestParam(defaultValue = "20") @Min(1) @Max(100) long size,
            Authentication auth) {
        return ApiResponse.success(service.list(CurrentUser.id(auth), startDate, endDate, status, page, size));
    }

    @PostMapping("/{workoutId}/exercises")
    @ResponseStatus(HttpStatus.CREATED)
    ApiResponse<WorkoutDtos.ExerciseView> addExercise(@PathVariable long workoutId,
                                                       @Valid @RequestBody WorkoutDtos.AddExerciseRequest request,
                                                       Authentication auth) {
        return ApiResponse.success(service.addExercise(CurrentUser.id(auth), workoutId, request));
    }

    @PutMapping("/{workoutId}/exercises/by-catalog/{exerciseId}")
    ApiResponse<Long> ensureExercise(@PathVariable @Positive long workoutId,
                                     @PathVariable @Positive long exerciseId, Authentication auth) {
        return ApiResponse.success(service.ensureExercise(CurrentUser.id(auth), workoutId, exerciseId));
    }

    @PostMapping("/{workoutId}/exercises/{workoutExerciseId}/sets")
    @ResponseStatus(HttpStatus.CREATED)
    ApiResponse<WorkoutDtos.SetView> addSet(@PathVariable long workoutId, @PathVariable long workoutExerciseId,
                                            @Valid @RequestBody WorkoutDtos.SetRequest request, Authentication auth,
                                            @RequestHeader(value = "Client-Operation-Id", required = false) java.util.UUID operationId) {
        return ApiResponse.success(recoverableSets.add(CurrentUser.id(auth), workoutId, workoutExerciseId, request, operationId));
    }

    @GetMapping("/{workoutId}/exercises/{workoutExerciseId}/previous-sets")
    ApiResponse<java.util.List<WorkoutDtos.SetView>> previousSets(@PathVariable long workoutId,
            @PathVariable long workoutExerciseId, Authentication auth) {
        return ApiResponse.success(service.previousSets(CurrentUser.id(auth), workoutId, workoutExerciseId));
    }

    @PutMapping("/{workoutId}/sets/{setId}")
    ApiResponse<WorkoutDtos.SetView> updateSet(@PathVariable long workoutId, @PathVariable long setId,
                                               @Valid @RequestBody WorkoutDtos.SetRequest request, Authentication auth) {
        return ApiResponse.success(service.updateSet(CurrentUser.id(auth), workoutId, setId, request));
    }

    @DeleteMapping("/{workoutId}/sets/{setId}")
    ApiResponse<Void> deleteSet(@PathVariable long workoutId, @PathVariable long setId, Authentication auth) {
        service.deleteSet(CurrentUser.id(auth), workoutId, setId);
        return ApiResponse.success();
    }

    @PostMapping("/{id}/cancel")
    ApiResponse<WorkoutDtos.WorkoutView> cancel(@PathVariable long id, Authentication auth) {
        return ApiResponse.success(service.cancel(CurrentUser.id(auth), id));
    }

    @PostMapping("/{id}/complete")
    ApiResponse<WorkoutDtos.CompleteView> complete(@PathVariable long id,
            @Valid @RequestBody(required = false) WorkoutDtos.CompleteRequest request, Authentication auth) {
        long userId = CurrentUser.id(auth);
        WorkoutDtos.CompleteView completed = service.complete(userId, id);
        if (request != null && request.feedback() != null) feedback.upsert(userId, id, request.feedback());
        return ApiResponse.success(completed);
    }

    @GetMapping("/{id}/feedback")
    ApiResponse<WorkoutDtos.FeedbackView> getFeedback(@PathVariable long id, Authentication auth) {
        return ApiResponse.success(feedback.find(CurrentUser.id(auth), id));
    }

    @PutMapping("/{id}/feedback")
    ApiResponse<WorkoutDtos.FeedbackView> feedback(@PathVariable long id,
            @Valid @RequestBody WorkoutDtos.FeedbackRequest request, Authentication auth) {
        return ApiResponse.success(feedback.upsert(CurrentUser.id(auth), id, request));
    }
}
