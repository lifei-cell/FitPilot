"""Compare the original and current vector search SQL in an isolated pgvector database."""

import hashlib
import json
import math
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REPOSITORY = Path("src/main/java/com/fitpilot/rag/infrastructure/KnowledgeEmbeddingRepository.java")
BASELINE = "e30d0b90b1b5c1f382bca783ea7c33de45833df4"
IMAGE = "pgvector/pgvector@sha256:7d0a41464797aeb9862dfdc0bbf1526b82cfd324cdd8036df19e3545f4a9ccb8"
STRATEGIES = ("baseline", "current")
WARMUPS = 6
SAMPLES = 30


def search_sql(java):
    return re.search(r'return jdbc\.query\("""\n(.*?)"""', java, re.DOTALL)[1].strip()


def prepare(name, sql, types):
    indexes = iter(range(1, len(types) + 1))
    if sql.count("?") != len(types):
        raise ValueError(f"{name} parameter count changed")
    positional = re.sub(r"\?", lambda _: f"${next(indexes)}", sql)
    return f"PREPARE {name}({','.join(types)}) AS {positional};"


def execution(name, round_number, category):
    seed = round_number % 8
    vector = ",".join(f"{math.sin((seed + 22) * i * .11) * math.cos(i * .13 + seed):.8f}" for i in range(1, 385))
    query = f"'[{vector}]'"
    filters = ["'model-a'", "'live'", category, category]
    args = filters + [query, query, "30"] if name == "baseline" else [query] + filters + ["30"]
    return f"EXECUTE {name}({','.join(args)});"


def psql(container, sql, *variables):
    return subprocess.check_output(
        ["docker", "exec", "-i", container, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "fitpilot", *variables],
        input=sql, encoding="utf-8",
    )


def benchmark(container, prepared, category, mode):
    commands = [f"SET plan_cache_mode={mode};", *prepared]
    for round_number in range(WARMUPS + SAMPLES):
        # Alternate the run order to spread cache and scheduling effects.
        order = STRATEGIES if round_number % 2 == 0 else STRATEGIES[::-1]
        for name in order:
            commands += [f"\\echo sample,{round_number},{name}", "\\timing on",
                         execution(name, round_number, category), "\\timing off"]

    for name in STRATEGIES:
        commands += [f"\\echo plan,{name}",
                     "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + execution(name, 0, category)]

    raw = psql(container, "\n".join(commands))
    results = {}
    measurements = {name: [] for name in STRATEGIES}
    sample_text, plans_text = raw.split("\nplan,", 1)
    for sample in sample_text.split("sample,")[1:]:
        header, *rows, elapsed = sample.splitlines()
        round_number, name = header.split(",")
        if len(rows) != 30 or rows != results.setdefault(round_number, rows):
            raise ValueError(f"Top 30 IDs or scores diverged in round {round_number}")
        if int(round_number) >= WARMUPS:
            timing = re.fullmatch(r"Time: (\d+\.\d+) ms(?: \([^)]+\))?", elapsed)
            if timing is None:
                raise ValueError(f"Unexpected psql timing: {elapsed}")
            measurements[name].append(float(timing[1]))

    stats = {}
    for block in plans_text.split("\nplan,"):
        name, plan_json = block.split("\n", 1)
        timings = measurements[name]
        if len(timings) != SAMPLES:
            raise ValueError(f"Incomplete samples for {name}")
        plan = json.loads(plan_json)[0]
        ordered = sorted(timings)
        stats[name] = {
            "p50Ms": ordered[math.ceil(SAMPLES * .50) - 1],
            "p95Ms": ordered[math.ceil(SAMPLES * .95) - 1],
            "samplesMs": timings,
            "explain": plan,
        }
    if len(results) != WARMUPS + SAMPLES or set(stats) != set(STRATEGIES):
        raise ValueError("Incomplete query comparison")
    return stats


def main():
    baseline = search_sql(subprocess.check_output(
        ["git", "show", f"{BASELINE}:{REPOSITORY.as_posix()}"], cwd=ROOT, encoding="utf-8",
    ))
    current = search_sql((ROOT / REPOSITORY).read_text(encoding="utf-8"))
    filters = ["varchar"] * 4
    prepared = [
        prepare("baseline", baseline, filters + ["varchar", "varchar", "integer"]),
        prepare("current", current, ["vector"] + filters + ["integer"]),
    ]
    container = f"fitpilot-rag-bench-{uuid.uuid4().hex[:12]}"
    subprocess.run(
        ["docker", "run", "--rm", "-d", "--name", container, "--shm-size", "256m",
         "-e", "POSTGRES_USER=fitpilot", "-e", "POSTGRES_PASSWORD=bench-local", IMAGE],
        check=True, stdout=subprocess.DEVNULL,
    )
    try:
        for _ in range(60):
            if subprocess.run(
                ["docker", "exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "fitpilot"],
                stdout=subprocess.DEVNULL,
            ).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("Benchmark database startup timed out")

        migrations = (ROOT / "src/main/resources/db/migration").glob("V*__*.sql")
        for path in sorted(migrations, key=lambda path: int(path.name.split("__")[0][1:])):
            psql(container, path.read_text(encoding="utf-8"))
        settings = psql(container, """
            SELECT json_build_object('postgres', current_setting('server_version'), 'workMem', current_setting('work_mem'),
              'sharedBuffers', current_setting('shared_buffers'), 'blockSize', current_setting('block_size'),
              'pgvector', (SELECT extversion FROM pg_extension WHERE extname='vector'));
        """)
        report = {
            "image": IMAGE, "baseline": BASELINE, "database": json.loads(settings),
            "sqlSha256": {name: hashlib.sha256(sql.encode()).hexdigest()
                          for name, sql in zip(STRATEGIES, (baseline, current))},
            "scenarios": [],
        }
        fixture = Path(__file__).with_name("rag-vector-search-fixture.sql").read_text(encoding="utf-8")
        first = 1
        for last in (20, 200, 1000):
            psql(container, fixture, "-v", f"first_document={first}", "-v", f"last_document={last}")
            first = last + 1
            for category in ("NULL", "'StReNgTh'"):
                for mode in ("force_custom_plan", "force_generic_plan"):
                    print(f"{last * 50} child chunks, {category=}, {mode}", file=sys.stderr, flush=True)
                    report["scenarios"].append({
                        "childChunks": last * 50, "category": category, "planMode": mode,
                        "strategies": benchmark(container, prepared, category, mode),
                    })
        print(json.dumps(report, indent=2))
    finally:
        subprocess.run(["docker", "stop", container], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
