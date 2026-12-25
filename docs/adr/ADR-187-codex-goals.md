# ADR-187 — Native Codex goals in owner chats

## Context

A Codex goal can emit several root turns. Closing a Daisy job after the first completion loses the next turn's output, approvals and stop handle. A generic interrupt can leave a goal active.

## Decision

Expose the option when the node reports the Goals feature and the Codex chat belongs to the user or is their main agent. Authorize each action through the normal message route. Record a typed, idempotent action on its job. The first turn carries attachments and settings. The goal receives the user's objective and optional budget, separate from temporary context. A resume updates thread settings before activation and lets the native server start its own turn.

Keep a single Daisy job through native continuations. Track the current root turn for steering and cancellation, disregard children for goal state, and check for a missing continuation on a timer. Pause the native goal on cancellation. An ordinary message after a crash checks for a stale active goal. Retain one status item per action and include the latest state in small snapshots. Clear preserves the transcript.

## Alternatives and consequences

Synthetic continuation prompts could repeat side effects or bypass the native budget. A global identity toggle would also affect unrelated delegated tasks. Explicit, per-chat goals avoid both issues. A long goal occupies one Runner slot. A legacy job has a null goal in schema version 30. Reverting the server across a schema boundary requires the usual database compatibility check.
