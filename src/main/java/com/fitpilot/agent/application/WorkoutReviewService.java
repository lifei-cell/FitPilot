package com.fitpilot.agent.application;

import com.fitpilot.common.exception.BusinessException;
import com.fitpilot.common.exception.ErrorCode;
import com.fitpilot.workout.application.WorkoutService;
import com.fitpilot.workout.dto.WorkoutDtos;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.Comparator;
import java.util.List;
import java.util.Objects;

@Service
public class WorkoutReviewService {
    private static final int MAX_EXERCISES = 12;
    private final WorkoutService workouts;

    public WorkoutReviewService(WorkoutService workouts) {
        this.workouts = workouts;
    }

    Review load(long userId, long workoutId) {
        var workout = workouts.get(userId, workoutId);
        if (!"COMPLETED".equals(workout.status())) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR, "只能复盘已完成的训练。");
        }
        var exercises = workout.exercises().stream().map(this::summarize).toList();
        int completedSets = exercises.stream().mapToInt(ExerciseSummary::completedSets).sum();
        int exercisesWithSets = (int) exercises.stream().filter(exercise -> exercise.completedSets() > 0).count();
        var heaviest = exercises.stream().filter(exercise -> exercise.heaviestWeightKg() != null)
                .max(Comparator.comparing(ExerciseSummary::heaviestWeightKg).thenComparing(ExerciseSummary::heaviestReps));
        BigDecimal maxRpe = exercises.stream().map(ExerciseSummary::maxRpe).filter(Objects::nonNull)
                .max(BigDecimal::compareTo).orElse(null);
        return new Review(workout.id(), workout.name(), workout.completedAt(), workout.durationSeconds(),
                completedSets, exercisesWithSets, exercises.size(), heaviest.map(ExerciseSummary::heaviestWeightKg).orElse(null),
                heaviest.map(ExerciseSummary::heaviestReps).orElse(null), maxRpe, exercises.stream().limit(MAX_EXERCISES).toList());
    }

    private ExerciseSummary summarize(WorkoutDtos.ExerciseView exercise) {
        List<WorkoutDtos.SetView> workingSets = exercise.sets().stream()
                .filter(set -> set.completedAt() != null && set.reps() != null && set.reps() > 0 && !set.isWarmup())
                .toList();
        var heaviest = workingSets.stream().filter(set -> set.weightKg() != null)
                .max(Comparator.comparing(WorkoutDtos.SetView::weightKg).thenComparing(WorkoutDtos.SetView::reps));
        return new ExerciseSummary(exercise.exerciseName(), exercise.targetSets(), exercise.targetRepsMin(),
                exercise.targetRepsMax(), workingSets.size(), heaviest.map(WorkoutDtos.SetView::weightKg).orElse(null),
                heaviest.map(WorkoutDtos.SetView::reps).orElse(null),
                workingSets.stream().map(WorkoutDtos.SetView::rpe).filter(Objects::nonNull)
                        .max(BigDecimal::compareTo).orElse(null));
    }

    record ExerciseSummary(String exerciseName, Integer targetSets, Integer targetRepsMin, Integer targetRepsMax,
                           int completedSets, BigDecimal heaviestWeightKg, Integer heaviestReps, BigDecimal maxRpe) {}

    record Review(long workoutId, String name, LocalDateTime completedAt, Integer durationSeconds,
                  int completedWorkingSets, int exercisesWithWorkingSets, int exerciseCount,
                  BigDecimal heaviestWeightKg, Integer heaviestReps, BigDecimal maxRpe, List<ExerciseSummary> exercises) {
        String fallbackAnswer() {
            if (completedWorkingSets == 0) return "这次训练没有已完成的正式组，暂时无法从训练记录判断完成度或给出负重建议。";
            String summary = "这次训练在 %d 个动作上完成了 %d 个正式组。".formatted(exercisesWithWorkingSets, completedWorkingSets);
            return exercises.stream().filter(exercise -> exercise.targetSets() != null && exercise.targetSets() > 0
                            && exercise.completedSets() < exercise.targetSets()).findFirst()
                    .map(exercise -> summary + "%s 实做 %d/%d 组。可以先核对少做的原因，再决定下次如何安排。"
                            .formatted(exercise.exerciseName(), exercise.completedSets(), exercise.targetSets()))
                    .orElse(summary + "下次可以记录同动作的重量、次数和用力程度，便于比较两次表现。");
        }
    }
}
