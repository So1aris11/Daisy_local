# ADR-190 — Project review defaults and direct delivery

## Context

Exploratory work benefits from short feedback cycles. Independent review requires a frozen version, a reviewer, and potentially isolated checks and another verdict turn. The legacy review path also uses a reviewer. Both review paths currently release dependencies on approval.

## Decision

Store an owner-controlled review switch on each automatic project. V31 adds enabled defaults for existing projects and tasks. Each new order inherits the setting in the creation transaction. The optional bulk update requires a pending or queued order with zero attempts and no assignment. Retries and repairs retain the original requirement. Model tools cannot switch the project setting.

Keep the reviewer identity and review configuration available. A direct task still requires a valid worker report tied to its assignment. Wait for successful job completion and background work to settle, then record the task as `delivered`. No reviewer job, snapshot, check or verdict is created. Preserve the original `ready` report and its sender for the single delivery notification. Treat interruptions as failures requiring deliberate recovery.

Approved and directly delivered dependencies can both release consumers. Preserve resource reservations, compare existing approved snapshots and disclose direct input IDs to the downstream worker and reviewer. Direct inputs carry no snapshot guarantee. A consumer's approval never changes the upstream verdict.

## Alternatives and consequences

Marking direct work approved would fabricate a review. Looking only at the project's live switch would alter previously assigned tasks. Keeping the dormant reviewer allows immediate reactivation and preserves past ownership and evidence. Direct deliveries still consume worker capacity. The separate tool permission policy continues to apply, including exact job and receipt validation for private QG wakes.
