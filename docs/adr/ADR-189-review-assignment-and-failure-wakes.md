# ADR-189 — Bind independent review calls and failed submissions to their jobs

## Context

An independent reviewer may handle planning and verdicts for the same delivery in separate jobs. Copying an incorrect assignment UUID prevents both snapshot access and reporting. When the job ends, the scheduler wakes the main agent without a report ID. ADR-188 used that ID to pair cards and verify the source of a QG request.

## Decision

Independent review tools advertise the literal `current` for `assignmentId`. Resolve it through the authenticated job, actor, task and independent reviewer assignment before normal phase, snapshot and evidence validation. Older clients can still send the exact UUID. Keep receipt matching on the resolved assignment for retries. A wrong explicit ID receives a correction hint.

When a job ends with a rejected or missing report, attach its assignment ID and failure reason to both the event and the scheduler turn. Keep the job head in chat. Older failure records can be paired for display only when their origin, text and timing match.

For a private full-auto Codex main session on QG, allow the existing per-job QG grant when the host event and turn agree and the assignment, task attempt, failure reason, active automatic run, owner and workspace still match. The native sandbox, reviewer permissions and handling of forms stay unchanged.

## Alternatives and consequences

Choosing the latest assignment for a session could redirect a late verdict to a later review. Matching a request prefix alone would give unverified callers authority. Old failure notifications remain ineligible for a new grant. A failed submission creates no verdict and cannot release dependencies.
