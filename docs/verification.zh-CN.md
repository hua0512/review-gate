# Review Gate 验证指南

**日常开发最短路径**是选好验证命令，开始任务，完成修改，然后直接发起评审。Gate 会执行这条命令。只有想在提交评审前单独查看测试结果时，才需要调用 `verify`。

## 一、架构

```mermaid
flowchart TB
    A["CLI · MCP · Pi"] --> B["编排层 engine.ts"]
    A --> C["plan 规划验证范围"]
    C --> D["Cargo / Nextest<br/>工作区元数据 + 资源预算"]
    C --> E["Shell<br/>查看现有验证命令"]
    D -. "建议，由协调方确认" .-> F["init / amend 固定验证命令"]
    F --> B
    B --> G["Git 快照、范围与轮次检查"]
    G --> H["verification.ts<br/>任务锁、结果复用、验证计数"]
    H --> Q{"单条 Cargo 命令？"}
    Q -- "是" --> R["本机排队与资源分配"]
    R --> I
    Q -- "否" --> I["verify.ts<br/>PowerShell / Bash 执行命令"]
    I --> H
    H --> J["独立评审或 Mode 1 审批"]
    H <--> K[("当前 worktree 的任务状态")]
    K --> L["close → metrics.jsonl<br/>JSON · Markdown · HTML"]
```

| 组件 | 职责 |
|---|---|
| [Cargo Fast Feedback](../skills/cargo-fast-feedback/SKILL.md) | 按改动路径识别 package 和 Cargo target，合并可共用的命令，估算可用并发 |
| [验证层](../src/core/verification.ts) | 管理同一任务的验证互斥、成功记录、缓存失效与执行统计 |
| [命令执行器](../src/core/verify.ts) | 在仓库根目录执行约定命令，设置 `CI=1`，处理超时和输出截断 |
| [评审流程](../src/core/engine.ts) | 检查允许修改的路径、受保护测试、评审轮次和评审结果绑定 |
| [指标](../src/core/metrics.ts) | 关闭任务后统计验证成本和复用情况 |

## 二、一次评审如何运行

```mermaid
flowchart TD
    A["完成修改，调用 review 或 prepare"] --> B{"状态和轮次允许？"}
    B -- "否" --> C["提前返回，零次编译"]
    B -- "是" --> D{"范围合规且有有效改动？"}
    D -- "否" --> C
    D -- "是" --> E{"独占任务验证锁，成功记录可复用？"}
    E -- "是" --> F["再次核对 Git 快照"]
    E -- "否" --> G["执行固定命令"]
    G --> H{"退出码为 0、未超时且快照一致？"}
    H -- "否" --> I["拒绝本次验证，不消耗评审轮次"]
    I --> A
    H -- "是" --> J
    F -- "一致" --> J["统一后端发起评审，或 gate_only 返回评审材料"]
    F -- "变化" --> I
    J --> K{"独立评审结论"}
    K -- "通过" --> L["approved → close"]
    K -- "首轮有阻塞项" --> M["只修复阻塞项"]
    M --> A
    K -- "第二轮仍有问题或需人工决定" --> N["接管、回滚建议或人工判断"]
```

实际执行先确定状态和轮次，再检查任务范围与有效差异。第二轮评审只看第一轮之后的改动。验证仍遵守完整命令，不能因为展示的 diff 变小而自动缩小测试范围。单独的 `verify` 检查范围，可以在没有 diff 时检查基线。

## 三、第一次使用

新机器需要 Git、Node.js 24 或更高版本和 pnpm。Windows 还需 PowerShell 7。使用 Rust 规划时需要 Cargo，执行 Nextest 命令时还需要 cargo-nextest。

```sh
git clone https://github.com/hua0512/review-gate.git
cd review-gate
pnpm install --frozen-lockfile
pnpm add -g link:.
review-gate install-skills
review-gate --help
```

保留这个目录，全局命令通过链接使用其中的代码。四个技能安装在用户目录下的 `.agents/skills/`，Claude Code 和 Pi 使用对应的目录链接。更新时先确认同名技能没有需要保留的本地修改，再在这个目录运行 `git pull --ff-only`、`pnpm install --frozen-lockfile` 和 `review-gate install-skills`。

如果需要在 Codex 里直接调用 MCP 工具，可以在上述目录执行下面的命令。重启已运行的客户端后生效。其他客户端的配置见 [README](../README.md#3-connect-your-clients)。

```sh
codex mcp add review-gate -- node "$PWD/src/mcp.ts" --role orchestrator
```

在目标项目的 Git 根目录执行后续命令。先运行 `review-gate status` 确认当前 worktree 没有需要保留的活跃任务。每项任务使用唯一 ID。

### 第一步，规划验证范围

假设 Rust 项目中有 `tests/behavior.rs`，它覆盖你要修改的行为。

```sh
review-gate plan --runner nextest --file tests/behavior.rs
```

普通 Cargo 测试项目使用 `--runner cargo`。多次传入 `--file` 可以同时规划多个路径。已有任务完成修改后，省略 `--file` 会比较任务起点与当前工作树，包含新增文件和重命名两端。用 `--runner shell` 查看任务已绑定的命令。

- `commands` 是候选参数数组。检查名称、功能开关和实际覆盖范围后，再写入 `--verify`。不要把不可信的路径拼接成 shell 命令。
- `review` 列出无法确定的文件和必要 feature。没有候选命令时应人工检查，禁止当作验证通过。
- `budget` 给出本次测得的可用 CPU、内存、推荐批量与每次执行的并发。规划器只读取 Cargo 元数据，不启动测试或修改验证约定。

例如，工作区中的 `crates/server/tests/integration/health.rs` 是 `integration` 测试目标下的一个模块。可以用下面的命令规划验证范围。

```sh
review-gate plan --runner nextest --file crates/server/tests/integration/health.rs
```

如果包名为 `server`，入口为 `tests/integration/main.rs`，预计会选中 `cargo nextest run -p server --test integration`。开发时可以再按测试名过滤。提交前仍按项目要求完成检查。

### 第二步，在编辑之前创建任务

以下示例假定包名是 `sample-verify`，测试不使用数据库、网络或外部文件，示例的复用有效期为 300 秒。替换为项目实际包名与路径。

```sh
review-gate init --task-id increment-01 --mode final_review --spec "修复自增函数的边界行为" --allow "src/**" --protect-test "tests/**" --verify "cargo nextest run -p sample-verify --test behavior" --verify-timeout 900 --verify-cache 300 --backend gate_only
```

`init` 会捕获起点。此前工作区中的修改已经包含在起点里。随后实施修改，并用 `review-gate check-scope --git` 检查路径。

### 第三步，选择一种评审方式

**由客户端安排独立评审**，适用于上面的 `gate_only` 示例。

```sh
review-gate prepare
```

命令返回 `READY_FOR_REVIEW` 后，把 `prompt` 和 `schema` 交给独立只读评审者。将其原始 JSON 结果保存在仓库外。使用刚才响应中的 round、tree_sha 和 nonce，替换下面的示例值。

```sh
review-gate record --round 1 --tree TREE_SHA --nonce NONCE --review-file /path/outside/repo/verdict.json
```

**由 Gate 调用已配置的模型**，在 init 时改用 `--backend codex` 或 `--backend claude`，按环境选择模型。完成修改后执行 `review-gate review`。这条路径会把评审材料送到对应后端。无需先执行 prepare。

两条路径都可以提前运行一次 `review-gate verify` 查看测试结果。它不消耗轮次，也不会审批。若关闭复用，直接进入评审能省去一次手动验证。需要强制重跑时用 `review-gate verify --fresh`。重新执行会使已准备的评审令牌失效，请重新 prepare。

第一次评审要求修复时，修复阻塞项后再走同一路径。第二次仍有阻塞项时按返回状态处理。通过后关闭任务。

```sh
review-gate close
review-gate metrics --format markdown
review-gate metrics --format html --open
```

### 另一种方式，强规划者与执行者协作

选择 `--mode advisor_impl`，由规划者固定文件边界与验证命令。执行者完成后可通过 `final_spec_check` 咨询 Advisor。规划者确认结果，再执行 `review-gate approve` 和 `review-gate close`。满足复用条件时，最终规格检查和审批之间无需重复编译。报告重复失败的 `repeated_verify_failure` 始终实际执行。

## 四、低配机器与并行任务

### 在 Kettu 里使用

将以下约定写入项目的 `AGENTS.md`，并在根目录 `CLAUDE.md` 用 `@AGENTS.md` 引用它。让已有会话重新读取项目规则。新建的工作树需要包含这些文件。

> Rust 修改完成后，按项目要求选择验证范围。从工作树根目录使用 `review-gate cargo <参数>` 执行。涉及认证、计费或并发安全时，在修改前按 final-strong-review 建立验证约定。Gate 负责的命令无需提前重复运行。

各会话可以独立编辑。验证时，Agent 在各自的工作树执行命令，例如

```bash
review-gate cargo check --tests
review-gate cargo nextest run --workspace
review-gate queue
```

- **排队**　同一台机器、同一用户目录和系统平台的进程共用 `~/.review-gate/queue/` 下的 SQLite 文件。无需常驻服务。任务按登记顺序分配资源，同一工作目录串行。可用资源不足时等待，最长约 30 分钟。命令结束后释放资源。若会话异常退出，下次查询或调度会在确认父进程和记录的子进程均已退出后回收名额。
- **分配**　按照当前 CPU、可用内存和已有预留分配资源。每批合计最多 8 个测试线程。仅向子进程传递 `CARGO_BUILD_JOBS`、`NEXTEST_TEST_THREADS` 和 `RUST_TEST_THREADS`，保留已有更低的正整数上限。不要额外指定覆盖预算的 `-j` 或 `--test-threads`。手工估算仍可使用 `plan --concurrency N`。
- **重复请求**　同一目录、相同参数的交互命令正在执行或排队时，第二次请求返回 75 并提示持有者 PID。检查原会话的结果，不能据此判定通过。不同工作树、不同任务独立验证。队列只保存目录与参数的摘要、进程号、排队时间和资源数。
- **Gate 验证**　将 `--verify` 设为简单的单条 `cargo ...` 命令，CLI、MCP 和 Pi 会自动排队，获得资源后开始计算验证超时。含管道、变量或多个步骤的脚本应在每一步显式调用 `review-gate cargo`，这时脚本超时包含排队时间。独立验证和结果复用仍遵循下一节的条件。
- **边界**　队列尽量通过系统进程名估计直接运行的 Cargo 带来的负载，无法控制这些进程。不同系统、WSL、容器及远程主机可能使用不同队列。进程列表不可用时只依据本机预算和已登记的任务。队列需要 Node 24+ 内置 SQLite 和可写的本地用户目录。

## 五、复用条件与例外

| 设置 | 默认值 | 作用 |
|---|---:|---|
| `--verify-timeout` | 120 秒 | 每次验证命令的执行上限，可设为 1 至 86400 秒 |
| `--verify-cache` | 0 秒 | 成功记录的有效期，0 关闭，最高 3600 秒 |
| `--timeout` | 300 秒 | 模型后端的超时，独立于验证命令 |

只有确定输入都可追踪时才开启复用。命中需要同一任务、worktree、Git 树、约定、环境摘要、Node 与平台信息。直接调用 Cargo 时还检查 Cargo、rustc 以及命令中明确出现的 nextest 版本。复用不会延长有效期。环境变量的值和验证日志不会写入成功记录。验证命令本身会保存在任务中，避免把密钥写入命令行。

依赖数据库、远程服务、时钟、忽略文件、外部配置或不可辨识工具链时保留默认值。常见数据库连接 URL 环境变量会自动阻止复用，这项检查无法识别所有服务。Gate 只比较执行前后的 Git 快照，无法识别中途修改又恢复的文件。验证时保持工作树稳定。对构建、发布、生成文件等必须产生副作用的命令也应关闭复用。

`review-gate amend --verify-cache 0` 关闭复用。修订约定、接管、关闭、失败或超时会清除旧成功记录。过期、已更改或无法确认的结果会重新执行。一个任务同时只能有一次验证，另一个请求收到 `CONCURRENT_RUN_IN_PROGRESS` 后等待首个请求结束。进程被强制终止可能留下 `<git-dir>/agent-gate/tasks/<id>.json.verify.lock`。先依据其中的 PID 确认进程和子进程已经退出，再由操作者清理该任务的残留锁。

## 六、客户端与排错

| CLI | MCP 编排角色 / Pi | 用途 |
|---|---|---|
| `plan` | `gate_plan` | runner 为 cargo、nextest 或 shell，文件数组用 files |
| `init` / `amend` | `gate_init` / `gate_amend` | 使用 verify_timeout_sec 与 verify_cache_sec。Pi 的 amend 把字段放在 contract 内 |
| `verify --fresh` | `gate_verify`，fresh 为 true | 强制执行，无需调用评审者 |
| `prepare` / `record` | `gate_prepare_review` / `gate_record_review` | 客户端自行安排评审 |
| `metrics` | `gate_metrics` | 查看已关闭任务的统计 |

执行者角色继续只开放四个原有工具。更新后重启已运行的 MCP 服务或重新加载 Pi。长任务要把客户端等待上限也调到覆盖验证和模型评审的总时长。

- `NO_CHANGES_SINCE_BASE` 或 `NO_CHANGES_SINCE_R1` 表示没有有效差异。先检查任务起点和当前目录。
- `PRECHECK_FAILED` 时查看 `verify.stderr`、`verify.exitCode` 和 `verify.timedOut`。命令退出成功仍应核实预期测试确实执行了。
- `TREE_CHANGED` 或 `TASK_CHANGED` 表示执行时输入发生变化。确认变更来源后重试。
- `verify.cached` 为 true 表示复用，`originalDurationMs` 为原始运行耗时。关闭后在 `summary.verification` 查看实际运行次数、复用次数与比例、失败数、超时数、累计命令耗时。超时计入失败。累计耗时不含排队、检查快照、查询工具版本或评审时间。
