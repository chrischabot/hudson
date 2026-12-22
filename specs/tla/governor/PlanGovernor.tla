---------------------------- MODULE PlanGovernor ----------------------------
(***************************************************************************)
(* Tagged LimitPhase ADT (Ok | Limited | Probing | Unavailable), Scoped    *)
(* Effect.acquireRelease ProbeLease settlement, and rp/inference holdState *)
(* wake-on-probeDue liveness as implemented by                             *)
(*   packages/inference/src/governor-cooldown.ts  LimitPhaseState ADT      *)
(*   packages/inference/src/governor-probe.ts     computeProbeSettlement   *)
(*   packages/inference/src/governor.ts           acquireProbeLease        *)
(*   packages/host/src/rp/inference.ts            holdState probeDue wake  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Fixes, MaxFaults

AllFixes == {"scopedProbeRelease", "wakeHeldOnProbeDue", "singleProbeWriter"}
WithoutScopedProbeRelease == AllFixes \ {"scopedProbeRelease"}
WithoutWakeHeldOnProbeDue == AllFixes \ {"wakeHeldOnProbeDue"}
WithoutSingleProbeWriter == AllFixes \ {"singleProbeWriter"}
Fixed(f) == f \in Fixes

VARIABLES
    phase,       \* "Ok" | "Limited" | "Probing" | "Unavailable"
    priorPhase,  \* "Limited" | "Unavailable"
    probeDue,    \* BOOLEAN
    activeProbes,\* 0..2
    threadHeld,  \* BOOLEAN
    faults       \* 0..MaxFaults

vars == <<phase, priorPhase, probeDue, activeProbes, threadHeld, faults>>

TypeOK ==
    /\ phase \in {"Ok", "Limited", "Probing", "Unavailable"}
    /\ priorPhase \in {"Limited", "Unavailable"}
    /\ probeDue \in BOOLEAN
    /\ activeProbes \in 0..2
    /\ threadHeld \in BOOLEAN
    /\ faults \in 0..MaxFaults

Init ==
    /\ phase = "Limited"
    /\ priorPhase = "Limited"
    /\ probeDue = FALSE
    /\ activeProbes = 0
    /\ threadHeld = TRUE
    /\ faults = 0

CooldownElapse ==
    /\ phase \in {"Limited", "Unavailable"}
    /\ ~probeDue
    /\ probeDue' = TRUE
    /\ UNCHANGED <<phase, priorPhase, activeProbes, threadHeld, faults>>

HoldStatePollWake ==
    /\ threadHeld
    /\ \/ phase = "Ok"
       \/ (Fixed("wakeHeldOnProbeDue") /\ phase \in {"Limited", "Unavailable"} /\ probeDue)
    /\ threadHeld' = FALSE
    /\ UNCHANGED <<phase, priorPhase, probeDue, activeProbes, faults>>

AcquireProbe ==
    /\ ~threadHeld
    /\ probeDue
    /\ IF Fixed("singleProbeWriter")
       THEN /\ phase \in {"Limited", "Unavailable"}
            /\ activeProbes = 0
            /\ priorPhase' = phase
            /\ phase' = "Probing"
            /\ activeProbes' = 1
       ELSE /\ phase \in {"Limited", "Unavailable", "Probing"}
            /\ activeProbes < 2
            /\ priorPhase' = IF phase = "Probing" THEN priorPhase ELSE phase
            /\ phase' = "Probing"
            /\ activeProbes' = activeProbes + 1
    /\ probeDue' = FALSE
    /\ UNCHANGED <<threadHeld, faults>>

ProbeSettleRecovered ==
    /\ phase = "Probing"
    /\ activeProbes > 0
    /\ phase' = "Ok"
    /\ activeProbes' = activeProbes - 1
    /\ probeDue' = FALSE
    /\ UNCHANGED <<priorPhase, threadHeld, faults>>

ProbeCrashOrInterrupt ==
    /\ phase = "Probing"
    /\ activeProbes > 0
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ activeProbes' = activeProbes - 1
    /\ IF Fixed("scopedProbeRelease")
       THEN /\ phase' = priorPhase
            /\ probeDue' = FALSE
       ELSE /\ phase' = "Probing"
            /\ probeDue' = FALSE
    /\ UNCHANGED <<priorPhase, threadHeld>>

Done ==
    /\ activeProbes = 0
    /\ \/ (~probeDue /\ phase = "Probing")
       \/ (~Fixed("wakeHeldOnProbeDue") /\ threadHeld /\ probeDue /\ phase \in {"Limited", "Unavailable"})
    /\ UNCHANGED vars

Finished ==
    /\ phase = "Ok"
    /\ ~threadHeld
    /\ activeProbes = 0
    /\ UNCHANGED vars

Next ==
    \/ CooldownElapse
    \/ HoldStatePollWake
    \/ AcquireProbe
    \/ ProbeSettleRecovered
    \/ ProbeCrashOrInterrupt
    \/ Done
    \/ Finished

Fairness ==
    /\ WF_vars(CooldownElapse)
    /\ WF_vars(HoldStatePollWake)
    /\ WF_vars(AcquireProbe)
    /\ WF_vars(ProbeSettleRecovered)

Spec == Init /\ [][Next]_vars /\ Fairness

AtMostOneProbe == activeProbes <= 1

EventuallyRecovers == <>(phase = "Ok" /\ ~threadHeld)
=============================================================================
