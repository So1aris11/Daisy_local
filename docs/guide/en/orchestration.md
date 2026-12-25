# Orchestration and host scheduling

[中文](../zh-CN/orchestration.md)

The main agent defines goals and owns acceptance. Workers choose methods. Reviewers check outcomes independently. The host schedules work, delivers messages, enforces resource reservations and applies authorized transitions.

## Main decisions

In automatic projects, `orchestrator_task_create` defaults to `acceptanceMode=auto`. This delegates routine approval, focused repair and unreviewed delivery. Set `acceptanceMode=main` for a key decision or shared prerequisite. The main agent then receives the opinion before downstream work starts. With review disabled the main confirms after the worker finishes and the result stays unreviewed.

Use `orchestrator_status` to check the result and pass the current `decisionToken`, `taskId`, `action` and `reason` to `orchestrator_decide`. Recheck changed work before deciding again.

| Action | Effect |
| --- | --- |
| `accept` | Accept this delivery with stated limitations. Ordinary work shows acceptance by the main agent. Original opinions are preserved |
| `partial` | Authorize only unstarted direct dependents listed in `releaseTasks`. Describe the permitted use. The upstream task stays open |
| `rework` | Give the minimal repair scope in `reason`. Recheck the fix and affected conclusions |
| `revise` | Replace an unstarted task's `prompt`, `acceptance` or complete `dependsOn` list. An empty list removes dependencies. During execution only the authorization mode can change |

Ordinary repairs can also revise scope and dependencies. Replacing acceptance replaces all mandatory criteria. For a clarification alone, resume a waiting review via `orchestrator_dispatch` with `reason`. Legacy manual projects keep their existing workflow.

For example, a cohort may support exploration despite duplicate totals. Authorize the experiments using that cohort, then request a correction of the totals. Tasks that need the totals still wait. Authorization expires for unstarted tasks when the worker starts a new attempt. Conflicting writes still wait for active readers. Explicit strict verification and version requirements remain binding.

## Reading task state

Project orchestration persists in the same main-agent conversation. An empty or fully resolved task pool is **Idle · ready for more work**. Give the main agent another request to continue in the same run with the existing team and report history. `orchestrator_complete` confirms current work is resolved; it does not close the project. Unresolved tasks and member executions that have not stopped keep the project active.

In the right sidebar, select **Tasks**. Click the progress bar for review statistics or expand **Workers** to see assignments and jump to a session. The browser remembers the worker list and task group preferences separately for each project.

- **In progress** opens by default. Issues appear first and remain counted when the group is collapsed. Assigned work, repairs, execution, pending and active review, and final delivery checks stay here.
- **Not started** opens by default. Unassigned new work shows prerequisite progress, resource conflicts or worker availability. Display order has no effect on dispatch.
- **Completed** starts collapsed. It distinguishes approvals from unreviewed deliveries and shows the most recent ten tasks first. Select **Show more** to reveal the next batch. Cancelled and replaced tasks are tucked away at the bottom and excluded from both progress counts.

Click a task title for criteria, dependencies, reports, evidence and available actions. Tasks automatically fold when they move into **Completed**. Only group preferences are saved locally.

An executor session holds one active assignment. Compatible idle workers may take unstarted new work; active work and repair are not automatically transferred. The default claim serializes the whole workspace. Explicit non-conflicting resource claims allow concurrency, but a worktree path does not create directory isolation.

## Running independent work in parallel

Submit independent work together. Use `dependsOn` when a task needs the approved or directly delivered output of another. A development replay, a revision freeze and a held-out evaluation should run in order. A report based on frozen data can run alongside the replay if both tasks declare separate resources.

| Task | Example `resources` |
| --- | --- |
| Run an experiment and write results | `["gpu:0","path:results/run-a"]` |
| Read a fixed version and write a separate report | `["read:snapshot:v1","path:reports/v1"]` |
| Replace that version | `["snapshot:v1"]` |
| Unknown scope | Omit the field for the default `["workspace"]` |

Within a workspace, `path:` takes a relative path. A parent directory conflicts with its descendants. Named claims exclude others with the same name. Multiple readers can share a `read:snapshot:` claim, while a writer of that version waits. The list must be nonempty. Claims coordinate access. They do not create snapshots or isolate directories. Use `worktreePath` only for an existing directory the host can verify inside the local workspace. The working directory remains the project root. Only this computer's project workspace is used.

The host prefers idle sessions matching the identity, model and access requirements. Use `workerName` for a preference and add `workerPolicy: "require"` only when continuity is essential. General tasks need no capability labels. `read` requires enforced read-only support (supported Linux nodes only). For custom capabilities such as Python, first verify the tools and register a role with `orchestrator_worker_ensure`. The host can prepare additional sessions from that configuration as needed.

Each node reserves at most six worker slots. A run retains up to twelve eligible workers. When full, the pool can retire an automatically created worker idle for at least seven days with no outstanding tasks or unread requests. Main can also use `retired=true` to retire unused roles. History and reports remain available.

The task card explains waits and names a blocking task in the same run. Ordinary waits resolve automatically. Main receives one notice per decision until the reason changes. Check the configuration before retrying a failed launch. Repairs return to the original worker by default. If it becomes unavailable, main should verify prior effects and confirm the old execution and background work have stopped. Call `orchestrator_dispatch` with `taskId`, `reassignTo` (a compatible idle worker name) and `reason`. The new assignment gets a fresh ID. A failed review retries only review.

## Switching review on or off

Independent review starts on for new multi-agent projects. In a host-scheduled project, the owner can toggle **Independent review** under the main agent in the orchestration sidebar or in the main conversation settings. The setting covers formal tasks in this project. Chat and tool permissions keep their own rules.

- Changes apply to new tasks by default. When unassigned work exists, the owner can include it before confirming. Reserved jobs, active work, reviews, retries and repairs retain the original task policy.
- With review off, workers still check their work and submit a report. The host verifies the assignment and waits for successful completion and background work to finish. **Delivered · Unreviewed** releases downstream work. Missing reports, interruptions and blockers do not.
- Direct delivery skips review snapshots and independent checks. Downstream tasks still validate approved inputs. Workers and reviewers receive the IDs of any direct inputs so they can check scope and provenance. Prefer immutable paths for important outputs.
- Turning review back on reuses the reviewer and previous settings. It leaves earlier deliveries unchanged.

## Research stages and activity

Start with the smallest experiment that answers the question. The coordinator can set `phase` to `explore`, `validate` or `deliver`. An exploration result wakes the coordinator as soon as it satisfies the task's review policy, even if unrelated work is still running. A negative result can complete an experiment. Stages never override review settings.

Put mandatory outcomes in `acceptance` and suggestions in `optionalChecks`. Use `reviewBrief` to give reviewers the full business definitions, constraints and exclusions without worker instructions. When omitted, reviewers receive the original description. Choose one owner for a shared defect and recheck affected outputs.

Decide what the next task needs from each upstream task. A reference cannot also be a hard dependency.

| Downstream need | Coordinator field | Dispatch rule |
| --- | --- | --- |
| An observation that may help an independent experiment | `referenceTasks` with a list of task IDs | Attach available worker summaries at dispatch. This does not wait for review, reserve files or transfer approval |
| An output needed to run the next step, such as a cleaned dataset | `dependsOn` with a list of prerequisite IDs | Wait for approval, main acceptance or direct delivery under the original policy. Direct inputs retain their unreviewed status |
| Part of an ordinary delivery | `dependsOn` with a `partial` main decision | Authorize specific tasks and uses |
| Specific files in a versioned workflow | `outputDependencies` mapping each upstream task ID to relative paths | Wait for all named outputs to pass verification. Other parts may still need checks or repairs |

This file example applies only to versioned workflows. Use task dependencies for ordinary work. Suppose an upstream task delivers cleaned samples and a report. While the report awaits review, another experiment can use early observations through `referenceTasks`. A backtest that needs only the verified samples can specify `outputDependencies: {"<upstream task UUID>":["data/clean.csv"]}`, substituting the actual task ID. Use `dependsOn` when the full delivery must be ready.

Choose one relationship per upstream task. The host includes upstream IDs from `outputDependencies` automatically, so omit those IDs from `dependsOn`. Even a fully approved task must provide the named files. A replacement must satisfy the same file requirements.

Consumers with distinct output paths can share upstream input paths inherited through `dependsOn`. Writers, overlapping outputs and exclusive devices still wait. Unreviewed inputs retain their designation.

An overdue heartbeat or lease for 90 seconds, or 15 minutes without visible activity on a running assignment, prompts the coordinator to investigate. The assignment stays reserved. Long computations can trigger an advisory. Check connectivity before taking further action. Avoid repeating writes.

## Independent verification

New automatic projects default to **Ordinary review**. You can also choose Strict review or switch independent review off. The owner can choose a mode at creation or open **Project review settings** from the orchestration sidebar or the main or reviewer conversation settings. Changes to mode, levels and cross-review affect only new tasks. Existing tasks, including those awaiting dispatch, keep their settings. Upgrades preserve project policies. Manual projects must enable host scheduling first.

| Mode | When to use it | How it works |
| --- | --- | --- |
| Off | Work that only needs worker self-checks | Turn off **Independent review**. Deliveries are marked unreviewed |
| Ordinary review | Everyday analysis, experiments and development | `standard`. Verify essential outcomes without mandatory per-criterion receipts |
| Smart review | Projects retaining on-demand version checks | `adaptive` with default L2 and minimum L1. The coordinator can select the level per task |
| Strict review | Critical claims and formal validation | Reads sources on demand. The default and minimum are locked to L3, so the coordinator cannot downgrade a task |
| Fixed snapshot | Work with a predefined scope | `classic` retains the original freeze and per-criterion checks |

Strict review supports cross-review and concurrency settings. Switching back to Smart review restores default L2 and minimum L1. To create a strict project through the API, set `reviewPolicy: "adaptive"`, `reviewLevel: "L3"` and `reviewMinimum: "L3"`. Tool approval remains a separate setting.

### Acceptance in Ordinary review

The coordinator calls `orchestrator_task_create` with the goal, scope and deliverable in `prompt` and the essential outcome in the required `acceptance`. Up to 12 distinct mandatory conditions can be listed in `reviewCriteria`. Both fields apply. Put definitions in `reviewBrief`. Only the worker receives `optionalChecks`. The worker and reviewer see the original goal and required conditions. The task detail lists the conditions too.

For a 14:40 shortlist, require traceable signals, no later data and unique rows per symbol and day. A chart can be optional. Use `referenceTasks` for available context, `dependsOn` only when work cannot start without an upstream result, and distinct `resources` for independent writes.

Workers submit a `ready` summary with optional file hints. Reviewers can decide directly, inspect files, sample records or submit isolated checks on selected inputs. A plan, complete snapshot, script and evidence IDs are optional. Later file versions are not guaranteed. Choose Strict review to pin versions. An explicit `reviewLevel=L3` escalates one task. Named inputs, a specified verification runtime or explicit read or run requirements use versioned verification as well.

- Delegated approval releases dependent work. Reserved decisions wait for the main agent. Reviewers can correct their own scripts and request additional checks while preserving prior results. For rejection, specify the unmet condition, observed difference and minimal fix. The worker receives the repair.
- Use `orchestrator_review_clarify` for questions the worker can answer. Report `blocked` for coordinator help. The coordinator supplies `taskId` and a clarification in `orchestrator_dispatch.reason` to resume review of that delivery without rerunning work.

### How Smart and Strict review verify work on demand

Workers submit a report and list the relevant files when there are deliverables. The host records input versions and rechecks them before approval. Reviewers can read source files in the authorized workspace as needed. The host handles version records automatically. Computing fingerprints still reads the files, so limit the scope to relevant inputs and outputs.

| Level | What the reviewer does |
| --- | --- |
| L1 Static review | Review the report and spot-check relevant sources. A file delivery requires content evidence |
| L2 Independent verification | Verify key claims independently. Read or run checks as needed, without requiring one script per criterion |
| L3 In-depth verification | Plan before reading the worker report. Provide passing executable evidence for each mandatory criterion and at least one counterexample check |

**Set `reviewRequirement: "run"` for behavior, recalculations or backtests.** Describing a calculation in the acceptance text alone does not enforce execution. To require a specific runtime, set `reviewRuntime` to `python`, `sh` or `sql`. This also requires an executable check.

- `auto` is the default. An analysis or opinion can be a report alone. At L1 or L2 the reviewer can assess it directly and still has to give a verdict.
- `report` puts the report first. Actual file deliveries still require verification. Directory listings and metadata alone do not demonstrate file contents.
- `read` requires inspecting the source. `run` requires executing a check. These requirements still apply when the worker omits files. L3 retains all of its mandatory checks.

Specify up to 12 ordered `reviewCriteria`. Otherwise, the acceptance text is one criterion. The host combines `reviewPaths` and the worker report's `files` and removes redundant paths beneath declared directories. Use workspace-relative paths with forward slashes and exclude secrets and links. A review supports up to 100 root paths and 1,024 files. For other workspaces, use the single-file authorization below or provide an authorized local slice.

The reviewer can locate files with `orchestrator_review_read` and add relevant sources before submitting checks in the first round. Cross-review keeps the same scope.

| `action` | Usage |
| --- | --- |
| `list` | Set `path: "."` or give a relative directory. Filter names in that directory with `query` and page with `nextOffset` |
| `inspect` | Check metadata such as file size and fingerprint |
| `read` (default) | Read text, continuing at `nextOffset`. Binary files can return metadata only. Verify their contents with an appropriate runtime |

### Fixed snapshots and legacy review

**Fixed snapshot** (`classic`) retains the previous process. The host freezes the delivery and the reviewer writes a plan before seeing worker evidence. Specify files or folders in `reviewPaths`. When omitted, the host uses `ready.files`. An ordinary snapshot supports up to 1,024 files, 32 MiB per file and 128 MiB total.

- L1 requires a read of the frozen input for each criterion.
- L2 requires a passing executable check for each criterion.
- L3 additionally requires a counterexample check.

**Legacy read-only review** (`legacy`) retains file inspection and a verdict. Selecting this level disables on-demand verification and cross-review.

### Cross-review, execution and shared inputs

Both methods support optional L3 cross-review. Another independent session using the same reviewer profile verifies the same delivery. Both must approve. This increases model use.

The host runs submitted checks in the background and resumes review when results are available. Expand the task evidence to see scripts and redacted output. On supported Linux nodes, Python and shell checks have a read-only `/input`, private `/work` and no external network or user home. Windows supports read-only in-memory SQL assertions over text, JSON and CSV with Python 3.11 or newer. SQL is limited to 2 MiB per file, 8 MiB total, 30,000 CSV rows and three seconds.

Retry review after resolving an environment failure. Confirmed defects go back to the worker. A changed delivery requires fresh submission and supersession. If a dependency changed, restore the approved input or revise the dependencies.

Choose a single reviewer or automatic concurrency up to two (default) or three in project review settings. Changes apply at the next dispatch. Extra private sessions start on demand when several plans are ready, a busy reviewer has a queue waiting for 30 seconds, or checks are underway and an extra reviewer is needed. Checks release the model slot. The sidebar separates model jobs, waiting reviews, the longest wait and running checks. Rate limits or quota errors temporarily cap concurrency at one for ten minutes. L3 cross-review keeps its own independent second session.

To share a source, supply `[{"name":"daily","path":"data/daily.parquet"}]` in `reviewInputs`, then reuse `[{"name":"daily"}]` in the same project. The first successful version check pins the full SHA-256. On-demand review records a fingerprint and gives isolated scripts read-only access. With fixed snapshots, sources up to 32 MiB count against the ordinary snapshot. Supported Linux nodes cache larger sources by content and expose a read-only file at `/shared/daily` with limits of 512 MiB each and 1 GiB of large inputs per snapshot. Keep large shared files outside delivery roots.

If preflight fails before pinning, the coordinator can pass `inputCorrection` with the name and corrected path or full fingerprint plus a separate `reason` to `orchestrator_dispatch`. This updates the unsealed project registration and retries the named task first. Use a new name to change a sealed version.

### Verdicts and check corrections

Each result may specify an `issue`. A mixed verdict sends confirmed defects to the worker and notifies the coordinator about missing inputs or other gaps. Evidence gaps alone consume no worker repair attempts. All required checks must pass before approval.

**Partially approved** means specific files have passed verification. At L1 and L2 in Smart review, a reviewer can name delivery files in `results[].outputs` for passing criteria with corresponding content reads from this round. If execution is required, the criterion also needs a passing executable check. These files must be unaffected by outstanding problems. Even if the task is waiting for verification or was rejected, downstream tasks can use these files through `outputDependencies`. Expand the card to see them. Re-execution, a fresh verdict or a replacement requires a new check.

**Review side chat** answers questions about existing files, definitions or checks for a specific delivery. When the worker is busy with B, the reviewer can still ask about A through `orchestrator_review_clarify(taskId, question)`. The reply returns in the same review turn. Expand the task card to see the exchange. The reviewer must verify any leads independently. B receives no messages and A does not run again.

In the independent reviewer's session settings, **Automatic checks and questions** allows each side question about the current assignment. Choose **Strict manual review** to confirm each request. The main agent's approval setting is separate. Allowing a question neither accepts the delivery nor authorizes shell commands.

OpenCode uses a temporary fork when the delivery boundary is verifiable. Otherwise, as with DeepSeek Harness, Kimi Code and Codex, a separate session uses the order, delivery report, visible worker notes and recent replies for that delivery. The full exchange stays on the task card. L3 still requires a plan first.

The reviewer groups related questions and decides once evidence is sufficient. Daisy sets no per-delivery question limit or fixed model generation deadline. Identical questions share a pending call or reuse a successful reply. The reviewer can retry a transient failure. The host does not automatically resend it. Each new request may consume model quota.

If a model stops responding, stop the review job and retry review of the same delivery. Cancelling the review or withdrawing the delivery ends the wait and discards late answers. Providers and external clients may enforce their own timeouts.

For recognized script errors, the reviewer may correct checks on the same delivery. On-demand verification allows corrections within a 30-minute budget while progress continues. Three consecutive batches without progress pause verification. Fixed snapshots allow up to two correction batches. Call `orchestrator_review_submit` with `repairReason` and a `replacesCheckId` for each check marked `repairable`. Fixed snapshots also require `snapshotId`. Evidence retains the original records and reasons. A failed assertion cannot be replaced this way.

## Resuming and cancelling

**Work complete · Waiting for verification** (`review_wait`) preserves the worker result. Tasks requiring full approval continue to wait. Expand the card to see missing materials, reasons, resolved paths and clarifications. “Review submitted · Verification pending” on a historical report describes that round. Use the task card to check the current status.

- Some transient failures show the automatic retry number and countdown. The host retries at most twice, usually after 30 seconds and then 120 seconds. Cooldowns and resource use may delay dispatch after the countdown ends.
- When a shared input is missing, on-demand reviews waiting for that version can resume after successful verification. A matching filename alone is insufficient. Resume other fixed-snapshot tasks individually.
- After resolving other evidence, script, environment or report problems, select **Retry review only**. This reuses the worker result without running the experiment again. If the delivery changed, cancel or replace the old task and submit the new delivery.

Repeated rejections notify the main agent without stopping automatic repairs by count. Reserve the next decision for the main agent when intervention is needed. Previously paused work stays paused. Verification runtime and script errors retain their own recovery rules.

Cancellation requires confirmation. Queued execution is withdrawn. Running execution receives a stop request and retains its reservation until the Runner settles it. Existing edits and external effects are not rolled back. Main-agent tools or the management API can explicitly supersede a task. Dependents keep the original requirement for the whole delivery or the named files.

## Coordination and reports

Follow-ups enter the task inbox. Native mid-turn input is used at safe boundaries when supported; otherwise messages remain unread. Delivery is not reading: the executor must read and acknowledge inputs. Ordinary progress does not wake the main agent repeatedly.

Follow-ups sent to a busy worker automatically belong to its current task unless another task is specified. Current-task input must be acknowledged before a final report. Older general context is available with `orchestrator_inbox(history=true)` and does not block new task reports. An ACK response lists messages still unread; it does not list the messages just acknowledged.

Automatic reports are bound to the current assignment. On-demand workflows can omit `assignmentId` when the host can unambiguously resolve the assignment from the authenticated job and task. Otherwise get it from `orchestrator_status(self=true)`. After a submission error, correct and resubmit the same report within the current execution without repeating business operations. The task panel distinguishes a rejected report submission from an execution that never submitted a report and shows its last rejection reason.

Report cards keep authenticated sender identities and two disclosure levels. The host advances standard review and repair. Exploration results, activity warnings, blockers, re-planning and final summaries notify the coordinator. Full evidence remains available on demand.

## Tool authorization

With full automation enabled in a Codex main session, the main agent keeps the session's ordinary tool permissions when the host delivers a review, a request for clarification, a failed review preflight or a message from a worker in the same project. The host checks the assignment, delivery or inbox records. A tighter permission setting or an unverifiable notification can still require confirmation. Worker and reviewer permissions stay separate. Existing cards remain unanswered until you act.

Codex MCP tool authorization follows the existing role and automatic approval rules. Requests that need a decision show the tool, server, purpose and arguments with Allow once, Deny and Cancel; no JSON answer is required. Real information forms still request and validate their input. Tool authorization does not create a permanent grant. Restart after updating to load this behavior; previously saved approval cards keep their original form.

## Existing runs

Previously completed runs become idle on upgrade and can accept new tasks without recreating the project or conversation. This does not replay any old work or change its review results.

Existing runs retain the original workflow to avoid interrupting active work. Once member work and queued messages are resolved, choose Enable host scheduling. Active work causes a visible refusal. Upgrading neither deletes historical tasks nor automatically re-executes them.
