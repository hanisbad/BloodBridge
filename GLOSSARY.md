# BloodBridge

A browser extension sends a request to its native host. The host can remember the outcome so the extension can recover after losing a reply.

## Language

**Action key**

The identity of a single deliberate action. Attempts to repeat the same action use its original key.
_Avoid_ request ID, retry count

**Request ID**

The identity of one attempt. A retry has a fresh request ID and the same **action key**.

**Receipt**

A native host’s record of an action’s outcome. A successful receipt describes the original action even if someone has since removed its output.
_Avoid_ file check

**Unconfirmed**

The host cannot confirm the outcome from a **receipt** for this caller and operation. The action may have happened.
_Avoid_ failed, safe to retry

**Pending action**

An **action key** the extension has reserved and has yet to acknowledge. A pending action can remain after a restart.

**Read-only connection**

A connection restricted to operations the developer declares free of side effects.
