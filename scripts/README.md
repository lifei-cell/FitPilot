# 脚本导航

以下命令从仓库根目录使用 Bash 执行。脚本已按用途归类；原来平铺在 `scripts/` 下的任务脚本请使用新路径。通用前置工具包括 GNU coreutils、`curl`、`jq` 和 Python 3；各入口还需下表所列运行环境。

| 用途 | 入口 | 前置条件 |
|---|---|---|
| 完整质量门禁 | `./scripts/run-quality-gate.sh` | Java 21、Maven、Node、Docker / Testcontainers |
| 仅 Web 门禁 | `./scripts/run-quality-gate.sh --web-only` | Node、Playwright Chromium |
| 演示数据 | `./scripts/development/seed-demo-data.sh` | `.env` 与运行中的本地 Compose；写入演示账号数据 |
| 在线评测 | `./scripts/evaluation/run-evaluations.sh --operations-token <token>` | API 与运维 Token |
| 真实模型门禁 | `./scripts/evaluation/run-real-model-quality.sh` | 配置真实模型、运行中的 API |
| 单场复盘模型验收 | `python3 scripts/evaluation/run-workout-review-smoke.py --base-url http://127.0.0.1:8080 --model <模型ID> --report evaluation-reports/workout-review/<运行号>.json` | 已启用模型的本地隔离 API；写入合成账号和训练 |
| 真实向量检索 | `./scripts/evaluation/run-real-retrieval.sh` | Python 3、固定模型文件、Docker |
| 架构对比 | `./scripts/performance/run-architecture-comparison.sh` | Java、Maven、Docker |
| Outbox 积压 | `./scripts/performance/run-outbox-backlog.sh` | Java、Maven、Docker |
| 训练写入压测 | `./scripts/performance/run-workout-write-load.sh` | Java、Maven、Docker |
| 双实例事件恢复 | `./scripts/operations/run-dual-instance-event-recovery.sh` | `.env`、Docker；创建独立 Compose 项目 |
| 服务故障演练 | `./scripts/operations/invoke-failure-drills.sh --operations-token <token>` | 隔离测试环境；会停止、恢复服务 |
| 生产验证 | `./scripts/production-validation/run-production-validation.sh` | Docker、Maven；会启动服务、压测及生成报告 |
| 发布门禁与演练 | `delivery/` | Bash、kubectl；参阅[发布回滚手册](../docs/runbooks/release-rollback.md) |
| Linux 入口回归 | `./scripts/test-quality-gate.sh`、`./scripts/test-http-json.sh`、`./scripts/delivery/test-v22-rollout.sh`、`./scripts/delivery/test-secret-rotation.sh` | 本地替身与回环 HTTP；不需要集群、模型或真实凭据 |
| HTTP 压测 | `../load-test/` | Linux host 网络、Docker；参阅[k6 说明](../load-test/README.md) |

`evaluation/` 同时包含模型准备、Embedding 服务和汇总 Python 工具。`production-validation/` 内的采集与报告脚本服务于同目录主入口。脚本参数通过各入口的 `--help` 查看。`lib/` 是内部共享函数，不是独立执行入口。

单场复盘验收固定六个合成场次，覆盖旧场次切换、仅热身、同重量组破平、缺失重量和 RPE、跨动作汇总。它逐字段核对最终答复，并比对复盘前后的训练、计划和调整记录，逐场检查待确认动作。六场均须由预期模型作答且通过校验。

报告保留逐场判定、模型、提示版本和复盘请求耗时。`modelAnswerP95Ms` 按最近秩计算，仅纳入预期模型未降级的回复。可用 `--max-p95-ms` 为目标环境设置上限。六个合成场次的延迟用于复测对比。

运行输出保持原有路径：`target/`、`evaluation-reports/`、`release-evidence/`、`load-test/reports/`。这些目录不纳入 Git。正式实验数据需脱敏后归档，不能覆盖既有证据。
