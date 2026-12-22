--------------------------- MODULE ChannelDelivery ---------------------------
(***************************************************************************)
(* Unified ChannelDrainService, durable CAS-fenced stream leases, durable  *)
(* backoff, and WakeDeadlineMs alarm liveness as implemented by            *)
(*   packages/channels/src/drain.ts          ChannelDrainService           *)
(*   packages/channels/src/streams.ts        CAS lease + durable backoff   *)
(*   packages/channels/src/stream-repair.ts  durable retryAttempt/wakeAt   *)
(*   apps/control/src/durable-objects.ts     ChannelGatewayObject.alarm()  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Fixes, MaxFaults

AllFixes == {"drainOutboxInAlarm", "casFenceLease", "wakeDeadlineLiveness"}
WithoutDrainOutbox == AllFixes \ {"drainOutboxInAlarm"}
WithoutCasFenceLease == AllFixes \ {"casFenceLease"}
WithoutWakeDeadline == AllFixes \ {"wakeDeadlineLiveness"}
Fixed(f) == f \in Fixes

Workers == {"w1", "w2"}

VARIABLES
    streamState,    \* "behind" | "applied"
    outboxState,    \* "none" | "queued" | "sent" | "abandoned"
    leaseOwner,     \* "none" | "w1" | "w2"
    leaseActive,    \* BOOLEAN
    backoffActive,  \* BOOLEAN
    alarmSet,       \* BOOLEAN
    activeWriters,  \* SUBSET Workers
    faults          \* 0..MaxFaults

vars == <<streamState, outboxState, leaseOwner, leaseActive,
          backoffActive, alarmSet, activeWriters, faults>>

TypeOK ==
    /\ streamState \in {"behind", "applied"}
    /\ outboxState \in {"none", "queued", "sent", "abandoned"}
    /\ leaseOwner \in {"none"} \cup Workers
    /\ leaseActive \in BOOLEAN
    /\ backoffActive \in BOOLEAN
    /\ alarmSet \in BOOLEAN
    /\ activeWriters \subseteq Workers
    /\ faults \in 0..MaxFaults

Init ==
    /\ streamState = "behind"
    /\ outboxState = "none"
    /\ leaseOwner = "none"
    /\ leaseActive = FALSE
    /\ backoffActive = FALSE
    /\ alarmSet = TRUE
    /\ activeWriters = {}
    /\ faults = 0

AcquireStreamLease(w) ==
    /\ streamState = "behind"
    /\ w \notin activeWriters
    /\ ~backoffActive
    /\ IF Fixed("casFenceLease")
       THEN /\ ~leaseActive
            /\ leaseOwner = "none"
            /\ activeWriters = {}
            /\ leaseOwner' = w
            /\ leaseActive' = TRUE
            /\ activeWriters' = {w}
       ELSE /\ leaseOwner' = w
            /\ leaseActive' = TRUE
            /\ activeWriters' = activeWriters \cup {w}
    /\ UNCHANGED <<streamState, outboxState, backoffActive, alarmSet, faults>>

StreamApplySuccess(w) ==
    /\ w \in activeWriters
    /\ streamState' = "applied"
    /\ activeWriters' = activeWriters \ {w}
    /\ leaseOwner' = IF leaseOwner = w THEN "none" ELSE leaseOwner
    /\ leaseActive' = IF leaseOwner = w THEN FALSE ELSE leaseActive
    /\ backoffActive' = FALSE
    /\ alarmSet' = IF outboxState = "queued" THEN TRUE ELSE FALSE
    /\ UNCHANGED <<outboxState, faults>>

StreamCloseRejectedPostAgain(w) ==
    /\ w \in activeWriters
    /\ outboxState = "none"
    /\ streamState' = "applied"
    /\ outboxState' = "queued"
    /\ activeWriters' = activeWriters \ {w}
    /\ leaseOwner' = IF leaseOwner = w THEN "none" ELSE leaseOwner
    /\ leaseActive' = IF leaseOwner = w THEN FALSE ELSE leaseActive
    /\ backoffActive' = FALSE
    /\ alarmSet' = IF Fixed("wakeDeadlineLiveness") THEN TRUE ELSE FALSE
    /\ UNCHANGED <<faults>>

StreamTransientFailure(w) ==
    /\ w \in activeWriters
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ activeWriters' = activeWriters \ {w}
    /\ leaseOwner' = IF leaseOwner = w THEN "none" ELSE leaseOwner
    /\ leaseActive' = IF leaseOwner = w THEN FALSE ELSE leaseActive
    /\ backoffActive' = TRUE
    /\ alarmSet' = IF Fixed("wakeDeadlineLiveness") THEN TRUE ELSE FALSE
    /\ UNCHANGED <<streamState, outboxState>>

WorkerCrash(w) ==
    /\ w \in activeWriters
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ activeWriters' = activeWriters \ {w}
    /\ alarmSet' = IF Fixed("wakeDeadlineLiveness") THEN TRUE ELSE alarmSet
    /\ UNCHANGED <<streamState, outboxState, leaseOwner, leaseActive, backoffActive>>

LeaseExpire ==
    /\ leaseActive
    /\ activeWriters = {}
    /\ leaseActive' = FALSE
    /\ leaseOwner' = "none"
    /\ alarmSet' = IF (streamState = "behind" \/ outboxState = "queued") THEN TRUE ELSE alarmSet
    /\ UNCHANGED <<streamState, outboxState, backoffActive, activeWriters, faults>>

BackoffExpire ==
    /\ backoffActive
    /\ backoffActive' = FALSE
    /\ alarmSet' = IF (streamState = "behind" \/ outboxState = "queued") THEN TRUE ELSE alarmSet
    /\ UNCHANGED <<streamState, outboxState, leaseOwner, leaseActive, activeWriters, faults>>

AlarmDrainOutbox ==
    /\ alarmSet
    /\ Fixed("drainOutboxInAlarm")
    /\ outboxState = "queued"
    /\ outboxState' = "sent"
    /\ alarmSet' = IF streamState = "behind" THEN TRUE ELSE FALSE
    /\ UNCHANGED <<streamState, leaseOwner, leaseActive, backoffActive, activeWriters, faults>>

AlarmFireStreamOnly ==
    /\ alarmSet
    /\ streamState = "applied"
    /\ ~Fixed("drainOutboxInAlarm")
    /\ alarmSet' = FALSE
    /\ UNCHANGED <<streamState, outboxState, leaseOwner, leaseActive, backoffActive, activeWriters, faults>>

Done ==
    /\ ~alarmSet
    /\ activeWriters = {}
    /\ ~leaseActive
    /\ ~backoffActive
    /\ UNCHANGED vars

Next ==
    \/ \E w \in Workers : AcquireStreamLease(w)
    \/ \E w \in Workers : StreamApplySuccess(w)
    \/ \E w \in Workers : StreamCloseRejectedPostAgain(w)
    \/ \E w \in Workers : StreamTransientFailure(w)
    \/ \E w \in Workers : WorkerCrash(w)
    \/ LeaseExpire
    \/ BackoffExpire
    \/ AlarmDrainOutbox
    \/ AlarmFireStreamOnly
    \/ Done

Fairness ==
    /\ WF_vars(\E w \in Workers : AcquireStreamLease(w))
    /\ WF_vars(\E w \in Workers : StreamApplySuccess(w))
    /\ WF_vars(LeaseExpire)
    /\ WF_vars(BackoffExpire)
    /\ WF_vars(AlarmDrainOutbox)

Spec == Init /\ [][Next]_vars /\ Fairness

SingleActiveWriter == Cardinality(activeWriters) <= 1

EventuallyTerminal ==
    <>(streamState = "applied" /\ outboxState \in {"none", "sent", "abandoned"})
=============================================================================
