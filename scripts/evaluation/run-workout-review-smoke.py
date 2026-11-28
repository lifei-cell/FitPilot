#!/usr/bin/env python3
"""Verify workout-review grounding through a local FitPilot API and its configured model."""

import argparse
from datetime import datetime, timezone
from http.client import HTTPConnection
import json
from pathlib import Path
import secrets
import subprocess
import sys
import time
from urllib.parse import urlsplit


QUESTION = (
    "只使用本场训练记录。以 JSON 对象返回 workoutName（训练名）、completedWorkingSets（正式组数）、"
    "heaviestWeightKg（最重正式组重量）、heaviestReps（该组次数）、maxRpe（正式组最高 RPE）。"
    "缺失的数值用 null，不要猜测，不要写解释。"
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
        "days": [{"dayNumber": 1, "name": "合成训练甲", "exercises": [{"exerciseId": 1, "sequence": 1,
                   "targetSets": 3, "targetRepsMin": 5, "targetRepsMax": 10}]}],
    }, expected=201)
    save_sets(api, selected, [(110, 4, 10, True), (62.5, 8, 8, False), (55, 10, 7, False)])
    source = {"trainingPlanId": selected["trainingPlanId"], "trainingPlanDayId": selected["trainingPlanDayId"]}
    comparison = api.request("/workouts", "POST", {**source, "name": "合成训练乙"}, expected=201)
    save_sets(api, comparison, [(93.75, 6, 9, False)])
    warmups = api.request("/workouts", "POST", {**source, "name": "仅热身场次"}, expected=201)
    save_sets(api, warmups, [(35, 12, 5, True)])
    return [
        ("selected_older_workout", selected, (2, 62.5, 8, 8)),
        ("warmup_only", warmups, (0, None, None, None)),
    ]


def save_sets(api, workout, sets):
    workout_id = workout["id"]
    exercise_id = workout["exercises"][0]["id"]
    for weight, reps, rpe, warmup in sets:
        api.request(f"/workouts/{workout_id}/exercises/{exercise_id}/sets", "POST", {
            "weightKg": weight, "reps": reps, "rpe": rpe, "isWarmup": warmup, "isFailure": False,
        }, expected=201)
    api.request(f"/workouts/{workout_id}/complete", "POST")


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


def review(api, session, expected_model, name, workout, facts):
    messages = f"/agent/sessions/{session}/messages"
    started = time.monotonic()
    reply = api.request(messages, "POST", {"reviewWorkoutId": workout["id"], "message": QUESTION})
    elapsed_ms = round((time.monotonic() - started) * 1000)
    expected = dict(zip(("completedWorkingSets", "heaviestWeightKg", "heaviestReps", "maxRpe"), facts))
    expected["workoutName"] = workout["name"]
    actual = answer_object(reply.get("answer"))
    fields_match = (isinstance(actual, dict) and actual.keys() == expected.keys()
                    and not any(isinstance(value, bool) for value in actual.values()) and actual == expected)
    checks = {
        "expectedModel": reply.get("model") == expected_model and reply.get("degraded") is False,
        "readOnlyReview": reply.get("intent") == "REVIEW_WORKOUT"
        and reply.get("selectedTools") == ["get_workout_review"]
        and reply.get("confirmationRequired") is False and reply.get("pendingAction") is None,
        "groundedAnswer": fields_match,
    }
    return {"case": name, "workoutId": workout["id"], "executionId": reply.get("executionId"),
            "model": reply.get("model"), "promptVersion": reply.get("promptVersion"), "elapsedMs": elapsed_ms,
            "checks": checks, "expected": expected, "answer": reply.get("answer")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="HTTP URL of an isolated local FitPilot instance")
    parser.add_argument("--model", required=True, help="Expected analysis model ID reported by the application")
    parser.add_argument("--report", type=Path, required=True, help="New JSON report path")
    args = parser.parse_args()
    if not args.model.strip() or args.model.strip().upper() == "RULE_WORKFLOW":
        parser.error("--model must name the configured inference model")
    api = LocalApi(args.base_url)
    root = Path(__file__).resolve().parents[2]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    args.report.parent.mkdir(parents=True, exist_ok=True)
    report = {"startedAt": datetime.now(timezone.utc).isoformat(), "workspaceRevision": revision,
              "fixture": "synthetic", "expectedModel": args.model, "status": "FAILED", "cases": []}
    with args.report.open("x", encoding="utf-8") as output:
        try:
            workouts = seed_workouts(api)
            session = api.request("/agent/sessions", "POST", expected=201)["id"]
            for name, workout, facts in workouts:
                result = review(api, session, args.model, name, workout, facts)
                report["cases"].append(result)
                if not result["checks"]["expectedModel"]:
                    raise SmokeFailure("Configured inference model did not answer the review")
            if api.request(f"/agent/sessions/{session}/pending-actions") != []:
                raise SmokeFailure("Review created a pending action")
            if all(all(case["checks"].values()) for case in report["cases"]):
                report["status"] = "PASS"
        except (OSError, ValueError, KeyError, SmokeFailure) as error:
            report["error"] = str(error) if isinstance(error, SmokeFailure) else type(error).__name__
        finally:
            report["finishedAt"] = datetime.now(timezone.utc).isoformat()
            json.dump(report, output, ensure_ascii=False, indent=2)
            output.write("\n")
    print(f"WORKOUT_REVIEW_MODEL={report['status']} REPORT={args.report}")
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    result = main()
    sys.exit(result)
