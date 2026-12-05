#!/usr/bin/env python3
"""State-file kubectl test double. Only used by test-v22-rollout.sh."""
import json
import os
import sys
from pathlib import Path

state_path = Path(os.environ["FITPILOT_FAKE_KUBECTL_STATE"])
with state_path.open(encoding="utf-8") as stream:
    state = json.load(stream)
args = sys.argv[1:]
if args[:2] != ["--context", "isolated-test"]:
    raise SystemExit("unexpected context")
args = args[2:]
state["nextApp"] = "fitpilot:candidate"


def trace(value):
    state["trace"].append(value)


def deployment_json():
    if not state["image"]:
        return ""
    metadata = {"generation": 11}
    if state["compatible"]:
        metadata["annotations"] = {"fitpilot.io/v22-compatible-image": state["compatible"]}
    return json.dumps({
        "metadata": metadata,
        "spec": {"replicas": state["replicas"], "template": {"spec": {"containers": [{"name": "fitpilot", "image": state["image"]}]}}},
        "status": {"observedGeneration": 11},
    })


try:
    if args[0] == "kustomize":
        print(f"bundle: {Path(args[1]).name}")
    elif args == ["config", "current-context"]:
        print("isolated-test")
    elif args == ["cluster-info"]:
        pass
    elif args[0] == "apply":
        bundle = Path(args[2]).read_text(encoding="utf-8").strip()[8:]
        trace(f"apply:{bundle}")
        if bundle == "production":
            state["image"] = state["nextApp"]
            state["web"] = "web:candidate"
            state["replicas"] = 2
    elif args[:2] != ["-n", "fitpilot"]:
        raise ValueError("unexpected namespace")
    else:
        action = args[2:]
        if action[:2] == ["delete", "job"]:
            pass
        elif action[:2] == ["get", "job"]:
            kind = "Failed" if state["failure"] == action[2] else "Complete"
            print(json.dumps({"status": {"conditions": [{"type": kind, "status": "True"}]}}))
        elif action == ["logs", "job/fitpilot-schema-status"]:
            print(f"FITPILOT_V22_APPLIED={state['v22']}")
        elif action == ["logs", "job/fitpilot-migrate"]:
            print("migration finished")
        elif action[:2] == ["get", "deployment"]:
            if action[2] == "fitpilot-web":
                print(state["web"], end="")
            elif "json" not in action:
                print(state["image"], end="")
            elif state["image"]:
                print(deployment_json())
        elif action[:2] == ["scale", "deployment/fitpilot"]:
            if action[2] != "--replicas=0":
                raise ValueError("unexpected scale target")
            trace("scale:0")
            if state.get("rescaleDuringShutdown"):
                state["replicas"] = 2
            else:
                state["replicas"] = 0
        elif action[:2] == ["get", "pods"]:
            if action[3] != "app.kubernetes.io/name=fitpilot":
                raise ValueError("unexpected pod selector")
            if state["terminatingPods"]:
                state["terminatingPods"] -= 1
                trace("pods:terminating")
                print("pod/fitpilot-terminating")
            else:
                trace("pods:empty")
        elif action[:2] == ["set", "image"]:
            container, image = action[3].split("=", 1)
            if container == "fitpilot":
                state["image"] = image
            else:
                state["web"] = image
            trace(f"image:{image}")
        elif action[:2] == ["rollout", "status"]:
            if state["failure"] == "rollout" and state["image"] == state["nextApp"]:
                print("candidate rollout failed")
                raise SystemExit(1)
        elif action[:2] == ["wait", "--for=condition=available"]:
            pass
        elif action[:2] == ["annotate", "deployment/fitpilot"]:
            trace("seal")
            state["compatible"] = action[2].split("=", 1)[1]
        elif action[:2] == ["get", "all"]:
            pass
        else:
            raise ValueError("unexpected kubectl command: " + " ".join(action))
finally:
    temporary = state_path.with_suffix(".tmp")
    temporary.write_text(json.dumps(state), encoding="utf-8")
    temporary.replace(state_path)
