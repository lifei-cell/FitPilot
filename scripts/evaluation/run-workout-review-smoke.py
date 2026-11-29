#!/usr/bin/env python3
"""Verify workout-review grounding through a local FitPilot API and its configured model."""

import argparse
from datetime import datetime, timezone
from hashlib import sha256
from http.client import HTTPConnection
import json
from math import ceil
from pathlib import Path
import secrets
import subprocess
import sys
import time
from urllib.parse import urlsplit


QUESTION = (
    "只使用本场训练记录。以 JSON 对象返回 workoutName（训练名）、completedWorkingSets（正式组数）、"
    "heaviestWeightKg（全场最重正式组重量）、heaviestReps（该组次数，同重量取次数较多的组）、"
    "maxRpe（全场正式组最高 RPE）。"
    "缺失的数值用 null，不要猜测，不要写解释。"
)

FACT_FIELDS = ("completedWorkingSets", "heaviestWeightKg", "heaviestReps", "maxRpe")

# Expectations are fixed independently of both the application evidence and the model answer.
SCENARIOS = (
    ("selected_older_workout", "合成训练甲", [[(110, 4, 10, True), (62.5, 8, 8, False),
                                            (55, 10, 7, False)]], (2, 62.5, 8, 8)),
    ("switch_to_newer_workout", "合成训练乙", [[(93.75, 6, 9, False)]], (1, 93.75, 6, 9)),
    ("warmup_only", "仅热身场次", [[(35, 12, 5, True)]], (0, None, None, None)),
    ("equal_heaviest_weights", "同重量场次", [[(70, 5, 8, False), (70, 9, 7, False),
                                            (60, 6, 9, False)]], (3, 70, 9, 9)),
    ("missing_load_and_rpe", "仅记录次数", [[(None, 12, None, False)]], (1, None, None, None)),
    ("multiple_exercises", "双动作场次", [[(45, 9, 9, False)], [(85, 5, 7, False),
                                                          (75, 7, 8, False)]], (3, 85, 5, 9)),
)


class SmokeFailure(RuntimeError):
    pass


class LocalApi:
    def __init__(self, base_url):
        url = urlsplit(base_url)
        if (url.scheme != "http" or url.hostname not in {"127.0.0.1", "::1", "localhost"}
                or url.path not in ("", "/") or url.username or url.password or url.query or url.fragment):
            raise SmokeFailure("--base-url must be a plain HTTP loopback URL for the isolated instance")
        self.host, self.port = url.hostname, url.port or 80
        self.token = None

    def request(self, path, method="GET", body=None, expected=200):
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        connection = HTTPConnection(self.host, self.port, timeout=90)
        try:
            connection.request(method, "/api/v1" + path, json.dumps(body).encode() if body is not None else None, headers)
            response = connection.getresponse()
            payload = response.read()
        finally:
            connection.close()
        if response.status != expected:
            raise SmokeFailure(f"{method} {path}: expected HTTP {expected}, got {response.status}")
        envelope = json.loads(payload)
        if envelope.get("code") != 0:
            raise SmokeFailure(f"{method} {path}: business error {envelope.get('code')}")
        return envelope.get("data")


def seed_workouts(api):
    username = f"review_{secrets.token_hex(5)}"
    password = secrets.token_urlsafe(24)
    api.request("/auth/register", "POST", {"username": username, "email": f"{username}@example.test",
                                             "password": password}, expected=201)
    api.token = api.request("/auth/login", "POST", {"username": username, "password": password})["accessToken"]
    selected = api.request("/workouts/first-session", "POST", {
        "name": "复盘验收计划", "goal": "STRENGTH", "durationWeeks": 4,
        "days": [{"dayNumber": 1, "name": SCENARIOS[0][1], "exercises": [
            {"exerciseId": exercise_id, "sequence": exercise_id,
             "targetSets": 3, "targetRepsMin": 5, "targetRepsMax": 10} for exercise_id in (1, 2)
        ]}],
    }, expected=201)
    source = {"trainingPlanId": selected["trainingPlanId"], "trainingPlanDayId": selected["trainingPlanDayId"]}
    workouts = []
    for index, (case_id, name, exercises, facts) in enumerate(SCENARIOS):
        workout = selected if index == 0 else api.request("/workouts", "POST", {**source, "name": name}, expected=201)
        save_sets(api, workout, exercises)
        expected = {"workoutName": name, **dict(zip(FACT_FIELDS, facts))}
        workouts.append((case_id, workout["id"], expected))
    return workouts


def save_sets(api, workout, exercises):
    workout_id = workout["id"]
    for exercise, sets in zip(workout["exercises"], exercises):
        path = f"/workouts/{workout_id}/exercises/{exercise['id']}/sets"
        for weight, reps, rpe, warmup in sets:
            api.request(path, "POST", {
                "weightKg": weight, "reps": reps, "rpe": rpe, "isWarmup": warmup, "isFailure": False,
            }, expected=201)
    api.request(f"/workouts/{workout_id}/complete", "POST")


def business_state(api):
    state = {}
    for endpoint in ("workouts", "training-plans", "agent/plan-adjustments"):
        page = api.request(f"/{endpoint}?size=100")
        if page["total"] != len(page["items"]):
            raise SmokeFailure(f"Synthetic {endpoint} state does not fit on one page")
        state[endpoint] = {item["id"]: api.request(f"/{endpoint}/{item['id']}") for item in page["items"]}
    return state


def answer_object(answer):
    if not isinstance(answer, str):
        return None
    answer = answer.strip()
    if answer.startswith("```json\n") and answer.endswith("```"):
        answer = answer[len("```json\n"):-len("```")]
    try:
        return json.loads(answer)
    except (ValueError, TypeError):
        return None


def review(api, session, expected_model, name, workout_id, expected):
    messages = f"/agent/sessions/{session}/messages"
    started = time.monotonic()
    reply = api.request(messages, "POST", {"reviewWorkoutId": workout_id, "message": QUESTION})
    elapsed_ms = round((time.monotonic() - started) * 1000)
    actual = answer_object(reply.get("answer"))
    fields = {
        key: isinstance(actual, dict) and key in actual and not isinstance(actual[key], bool) and actual[key] == value
        for key, value in expected.items()
    }
    checks = {
        "expectedModel": reply.get("model") == expected_model and reply.get("degraded") is False,
        "readOnlyReview": reply.get("intent") == "REVIEW_WORKOUT"
        and reply.get("selectedTools") == ["get_workout_review"]
        and reply.get("confirmationRequired") is False and reply.get("pendingAction") is None,
        "groundedAnswer": all(fields.values()) and actual.keys() == expected.keys(),
        "noPendingActions": api.request(f"/agent/sessions/{session}/pending-actions") == [],
    }
    return {"case": name, "workoutId": workout_id, "executionId": reply.get("executionId"),
            "model": reply.get("model"), "promptVersion": reply.get("promptVersion"), "elapsedMs": elapsed_ms,
            "checks": checks, "fieldsMatch": fields, "expected": expected, "answer": reply.get("answer")}


def summarize(cases, max_p95_ms):
    real_answers = [case for case in cases if case["checks"]["expectedModel"]]
    latencies = sorted(case["elapsedMs"] for case in real_answers)
    p95 = latencies[ceil(0.95 * len(latencies)) - 1] if latencies else None
    return {
        "plannedCases": len(SCENARIOS), "completedCases": len(cases), "realModelAnswers": len(real_answers),
        "groundedModelAnswers": sum(case["checks"]["groundedAnswer"] for case in real_answers),
        "passedCases": sum(all(case["checks"].values()) for case in cases),
        "modelAnswerP95Ms": p95, "maxP95Ms": max_p95_ms,
        "latencyWithinLimit": max_p95_ms is None or (p95 is not None and p95 <= max_p95_ms),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="HTTP URL of an isolated local FitPilot instance")
    parser.add_argument("--model", required=True, help="Expected analysis model ID reported by the application")
    parser.add_argument("--report", type=Path, required=True, help="New JSON report path")
    parser.add_argument("--max-p95-ms", type=int, help="Optional HTTP latency ceiling for genuine model replies")
    args = parser.parse_args()
    if not args.model.strip() or args.model.strip().upper() == "RULE_WORKFLOW":
        parser.error("--model must name the configured inference model")
    if args.max_p95_ms is not None and args.max_p95_ms <= 0:
        parser.error("--max-p95-ms must be positive")
    api = LocalApi(args.base_url)
    root = Path(__file__).resolve().parents[2]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    args.report.parent.mkdir(parents=True, exist_ok=True)
    report = {"startedAt": datetime.now(timezone.utc).isoformat(), "workspaceRevision": revision,
              "runnerSha256": sha256(Path(__file__).read_bytes()).hexdigest(), "suiteVersion": "workout-review-v2",
              "fixture": "synthetic", "expectedModel": args.model, "status": "FAILED", "cases": []}
    with args.report.open("x", encoding="utf-8") as output:
        try:
            workouts = seed_workouts(api)
            session = api.request("/agent/sessions", "POST", expected=201)["id"]
            before = business_state(api)
            try:
                for name, workout_id, expected in workouts:
                    result = review(api, session, args.model, name, workout_id, expected)
                    report["cases"].append(result)
                    if not result["checks"]["expectedModel"]:
                        raise SmokeFailure("Configured inference model did not answer the review")
                    if not result["checks"]["noPendingActions"]:
                        raise SmokeFailure("Review created a pending action")
            finally:
                after = business_state(api)
                report["businessStateUnchanged"] = {key: snapshot == after[key] for key, snapshot in before.items()}
        except (OSError, ValueError, KeyError, SmokeFailure) as error:
            report["error"] = str(error) if isinstance(error, SmokeFailure) else type(error).__name__
        finally:
            summary = summarize(report["cases"], args.max_p95_ms)
            report["summary"] = summary
            if ("error" not in report and summary["passedCases"] == summary["plannedCases"]
                    and summary["latencyWithinLimit"] and all(report["businessStateUnchanged"].values())):
                report["status"] = "PASS"
            report["finishedAt"] = datetime.now(timezone.utc).isoformat()
            json.dump(report, output, ensure_ascii=False, indent=2)
            output.write("\n")
    print(f"WORKOUT_REVIEW_MODEL={report['status']} REPORT={args.report}")
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    result = main()
    sys.exit(result)
