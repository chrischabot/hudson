---------------------------- MODULE MissionMove ----------------------------
(***************************************************************************)
(* The production thread move as implemented by                            *)
(*   packages/host/src/mission-move.ts       the source and destination    *)
(*                                           drives and the home handlers  *)
(*   packages/host/src/placement-arbiter.ts  the durable arbiter row the   *)
(*                                           mission home keeps            *)
(*   packages/protocol/src/arbiter.ts        applyArbiterOp (the CAS)      *)
(*   packages/host/src/home-maintenance.ts   the project home move         *)
(*                                                                         *)
(* One move of one thread from S to D, with the mission home H holding     *)
(* the arbiter row and projecting it onto mission routing.  Every source   *)
(* and destination step is one durable write, optionally preceded by one   *)
(* arbiter exchange; a lost reply applies the exchange at H and leaves the *)
(* caller's durable state untouched, which is also what a crash between    *)
(* the exchange and the write does.  The owner may cancel at any time, the *)
(* move's deadline may pass once the home has reserved the placement, the  *)
(* home's timer then delivers Deadline, and the project home may move to   *)
(* H2, which seeds a fresh arbiter row from mission routing.  The owner    *)
(* may abandon a home move at any step; the home's own timer then gives it *)
(* up before the release or finishes it after.                             *)
(*                                                                         *)
(* Fixes = AllFixes is the current code; each MissionMoveWithout*.cfg      *)
(* drops one choice and must reproduce the defect it prevents.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Fixes, MaxFaults

AllFixes == {"heldDeadline", "cancelEpoch", "deadlineRecovery", "homeGate", "reseededRow",
             "homeExpiry", "drainGate"}
Fixed(f) == f \in Fixes
WithoutHeldDeadline == AllFixes \ {"heldDeadline"}
WithoutCancelEpoch == AllFixes \ {"cancelEpoch"}
WithoutDeadlineRecovery == AllFixes \ {"deadlineRecovery"}
WithoutHomeGate == AllFixes \ {"homeGate"}
WithoutReseededRow == AllFixes \ {"reseededRow"}
WithoutHomeExpiry == AllFixes \ {"homeExpiry"}
WithoutDrainGate == AllFixes \ {"drainGate"}

E == 1

VARIABLES
    arb, rcpt, route,
    sm, sps, sep, staged,
    dm, dps, dep,
    userCancel, gaveUp, expired, home, runnerInFlight, staleRunnerWrite, faults

homeVars == <<arb, rcpt, route>>
srcVars == <<sm, sps, sep, staged>>
dstVars == <<dm, dps, dep>>
envVars == <<userCancel, gaveUp, expired, home, runnerInFlight, staleRunnerWrite, faults>>
others == <<userCancel, gaveUp, expired, home, runnerInFlight, staleRunnerWrite>>
vars == <<homeVars, srcVars, dstVars, envVars>>

-----------------------------------------------------------------------------
(* Arbiter at the home: one migration, receipts keyed by operation.        *)

Ok(a) == [ok |-> TRUE, rep |-> FALSE, a |-> a]
Rep == [ok |-> TRUE, rep |-> TRUE, a |-> arb]
No == [ok |-> FALSE, rep |-> FALSE, a |-> arb]

(* homeGate: while the home is handing the project over, no move starts.   *)
Handover == {"draining", "moving", "released"}
Gated(m) == Fixed("homeGate") /\ home \in Handover /\ m.op \in {"Preflight", "Begin"}

Eval(m) ==
    IF Gated(m) THEN No ELSE
    CASE m.op = "Preflight" ->
            IF arb.st = "settled" /\ arb.host = "S" /\ arb.ep = E /\ ~arb.cancelled
            THEN Ok([arb EXCEPT !.pre = TRUE]) ELSE No
      [] m.op = "Begin" ->
            IF arb.st = "settled" /\ arb.host = "S" /\ arb.ep = E /\ ~arb.cancelled /\ ~expired
            THEN Ok([arb EXCEPT !.st = "migrating", !.ph = "intent", !.pre = FALSE]) ELSE No
      [] m.op = "Prep" ->
            IF arb.st = "migrating" /\ arb.ph = "intent" THEN Ok([arb EXCEPT !.tp = TRUE]) ELSE No
      [] m.op = "Verify" ->
            IF arb.st = "migrating" /\ arb.ph = "intent" /\ arb.tp
            THEN Ok([arb EXCEPT !.ph = "verified"]) ELSE No
      [] m.op = "MarkRel" ->
            IF arb.st = "migrating" /\ arb.ph \in {"verified", "releasing"}
            THEN Ok([arb EXCEPT !.ph = "releasing"]) ELSE No
      [] m.op = "Commit" ->
            IF arb.st = "migrating" /\ arb.ph = "releasing"
            THEN Ok([arb EXCEPT !.st = "settled", !.host = "D", !.ep = E + 1, !.ph = "none",
                                !.act = TRUE])
            ELSE No
      [] m.op = "Activate" ->
            IF arb.st = "settled" /\ arb.host = "D" /\ arb.act
            THEN Ok([arb EXCEPT !.act = FALSE]) ELSE No
      [] m.op = "Cancel" ->
            IF arb.st = "settled"
            THEN IF arb.pre THEN Ok([arb EXCEPT !.pre = FALSE, !.cancelled = TRUE]) ELSE No
            ELSE IF arb.ph = "releasing" THEN No
                 ELSE Ok([arb EXCEPT !.st = "settled", !.ep = E + 1, !.ph = "none", !.tp = FALSE,
                                     !.cancelled = TRUE])
      [] m.op = "Deadline" ->
            IF arb.st = "settled" /\ arb.pre THEN Ok([arb EXCEPT !.pre = FALSE, !.cancelled = TRUE])
            ELSE IF arb.st = "migrating" /\ arb.ph = "intent"
                 THEN Ok([arb EXCEPT !.st = "settled", !.ep = E + 1, !.ph = "none", !.tp = FALSE,
                                     !.cancelled = TRUE])
                 ELSE No

Apply(m) ==
    IF \E x \in rcpt : x[1] = m.op
    THEN [ok |-> <<m.op, m.fp>> \in rcpt, a |-> arb, r |-> rcpt]
    ELSE LET v == Eval(m) IN
         IF v.ok /\ ~v.rep THEN [ok |-> TRUE, a |-> v.a, r |-> rcpt \cup {<<m.op, m.fp>>}]
         ELSE [ok |-> v.ok, a |-> arb, r |-> rcpt]

(* Mission routing follows the arbiter one settled step at a time.        *)
Project(a) ==
    IF a.st = "settled" /\ ~a.act /\ route.ep = a.ep - 1
    THEN [host |-> a.host, ep |-> a.ep] ELSE route

(* A retried Preflight or Begin gets a fresh home-assigned deadline unless *)
(* the home reuses the one the arbiter already holds (heldDeadline).       *)
Fp(op) == IF (\E x \in rcpt : x[1] = op) /\ ~Fixed("heldDeadline") THEN "retry" ELSE "first"

(* One exchange with the home.  OnReply is the caller's durable write given *)
(* the reply r; a lost reply applies the exchange and skips the write.     *)
Exchange(m, OnReply(_)) ==
    LET res == Apply(m) IN
    /\ arb' = res.a /\ rcpt' = res.r /\ route' = Project(res.a)
    /\ \/ OnReply([ok |-> res.ok, a |-> res.a]) /\ UNCHANGED faults
       \/ /\ faults < MaxFaults /\ faults' = faults + 1
          /\ UNCHANGED <<srcVars, dstVars, gaveUp>>

-----------------------------------------------------------------------------
Init ==
    /\ arb = [st |-> "settled", host |-> "S", ep |-> E, ph |-> "none", tp |-> FALSE,
              pre |-> FALSE, act |-> FALSE, cancelled |-> FALSE]
    /\ rcpt = {}
    /\ route = [host |-> "S", ep |-> E]
    /\ sm = "none" /\ sps = "here" /\ sep = E /\ staged = FALSE
    /\ dm = "none" /\ dps = "none" /\ dep = 0
    /\ userCancel = FALSE /\ gaveUp = FALSE /\ expired = FALSE /\ home = "H"
    /\ runnerInFlight = FALSE /\ staleRunnerWrite = FALSE /\ faults = 0

-----------------------------------------------------------------------------
(* Source: begin(), advance(), releaseSource(), cancel().                  *)

PreflightReply(r) ==
    IF r.ok THEN /\ sm' = "preparing" /\ sps' = "migrating_out"
                 /\ UNCHANGED <<sep, staged, dstVars, gaveUp>>
    ELSE /\ gaveUp' = TRUE /\ UNCHANGED <<srcVars, dstVars>>

SBegin ==
    /\ sm = "none" /\ sps = "here" /\ ~gaveUp /\ ~userCancel
    /\ Exchange([op |-> "Preflight", fp |-> Fp("Preflight")], PreflightReply)
    /\ UNCHANGED <<userCancel, expired, home, runnerInFlight, staleRunnerWrite>>

(* reseededRow: a row H2 seeded from routing has lost the cancelled mark   *)
(* and the receipts, but it can sit on S at E+1 only because this begun    *)
(* move was cancelled, so the source treats that epoch as the cancel.      *)
GivenBack(a) == a.cancelled \/ (Fixed("reseededRow") /\ a.ep = E + 1)

(* The home settled the move back on S: its deadline passed, or a cancel   *)
(* whose reply was lost.                                                   *)
Abandoned(a) == a.st = "settled" /\ a.host = "S" /\ GivenBack(a) /\ ~a.pre /\ ~a.act

(* advance() in preparing re-sends Begin; a refusal cancels the move, and  *)
(* so does a reply showing the home already cancelled it (deadlineRecovery).*)
BeginReply(r) ==
    /\ sm' = IF r.ok /\ ~(Fixed("deadlineRecovery") /\ Abandoned(r.a)) THEN "sending"
             ELSE "cancelling"
    /\ UNCHANGED <<sps, sep, staged, dstVars>>

SAdvanceBegin ==
    /\ sm = "preparing"
    /\ Exchange([op |-> "Begin", fp |-> Fp("Begin")], BeginReply)
    /\ UNCHANGED others

(* deadlineRecovery: advance() in sending re-sends Begin first and cancels *)
(* once the reply shows the home's timer gave the thread back to S.        *)
RecheckReply(r) ==
    /\ sm' = IF Abandoned(r.a) THEN "cancelling" ELSE sm
    /\ UNCHANGED <<sps, sep, staged, dstVars>>

SRecheck ==
    /\ Fixed("deadlineRecovery") /\ sm = "sending" /\ sps = "migrating_out"
    /\ Exchange([op |-> "Begin", fp |-> Fp("Begin")], RecheckReply)
    /\ UNCHANGED others

PrepReply(r) ==
    /\ staged' = r.ok
    /\ UNCHANGED <<sm, sps, sep, dstVars>>

SStage ==
    /\ sm = "sending" /\ ~staged
    /\ Exchange([op |-> "Prep", fp |-> "first"], PrepReply)
    /\ UNCHANGED others

MarkReply(r) ==
    /\ IF r.ok THEN sps' = "released" ELSE UNCHANGED sps
    /\ UNCHANGED <<sm, sep, staged, dstVars>>

SMarkReleasing ==
    /\ sm = "sending" /\ dm = "verified" /\ sps = "migrating_out"
    /\ Exchange([op |-> "MarkRel", fp |-> "first"], MarkReply)
    /\ UNCHANGED others

CommitReply(r) ==
    /\ IF r.ok THEN sm' = "released" ELSE UNCHANGED sm
    /\ UNCHANGED <<sps, sep, staged, dstVars>>

SCommit ==
    /\ sm = "sending" /\ sps = "released"
    /\ Exchange([op |-> "Commit", fp |-> "first"], CommitReply)
    /\ UNCHANGED others

(* cancelledEpoch: keep E after a reservation, take E+1 after a Begin.     *)
CancelledEpoch(a) ==
    IF a.st # "settled" \/ a.host # "S" \/ a.act \/ a.pre THEN 0
    ELSE IF a.ep = E + 1 /\ GivenBack(a) THEN E + 1
    ELSE IF a.ep = E THEN E ELSE 0

CancelReply(r) ==
    LET next == CancelledEpoch(r.a) IN
    IF next = 0 \/ (next > E /\ Project(r.a) # [host |-> "S", ep |-> next])
    THEN UNCHANGED <<srcVars, dstVars>>
    ELSE /\ sm' = "cancelled" /\ sps' = "here"
         /\ sep' = IF Fixed("cancelEpoch") THEN next ELSE E
         /\ UNCHANGED <<staged, dstVars>>

SCancel ==
    /\ \/ sm = "cancelling"
       \/ userCancel /\ sm \in {"preparing", "sending"} /\ sps = "migrating_out"
    /\ Exchange([op |-> "Cancel", fp |-> "first"], CancelReply)
    /\ UNCHANGED others

SNotifyCancel ==
    /\ sm = "cancelled" /\ dm \in {"verified"}
    /\ dm' = "cancelled"
    /\ UNCHANGED <<homeVars, srcVars, dps, dep, envVars>>

STombstone ==
    /\ sm = "released" /\ dm = "complete"
    /\ sm' = "complete" /\ sps' = "moved"
    /\ UNCHANGED <<homeVars, sep, staged, dstVars, envVars>>

-----------------------------------------------------------------------------
(* Destination: transfer() on move-stage, activate() on move-activate.     *)

VerifyReply(r) ==
    /\ IF r.ok THEN dm' = "verified" ELSE UNCHANGED dm
    /\ UNCHANGED <<srcVars, dps, dep>>

DVerify ==
    /\ staged /\ dm = "none"
    /\ Exchange([op |-> "Verify", fp |-> "first"], VerifyReply)
    /\ UNCHANGED others

(* The destination activates its staged copy only on the source's proof   *)
(* that it released, and becomes writable only once the home settles.      *)
(* reseededRow: a row on D at E+1 with no obligation left was activated   *)
(* for this move before H2 seeded it, so D settles without the receipt.    *)
Activated(r) ==
    \/ r.ok
    \/ Fixed("reseededRow") /\ r.a.st = "settled" /\ r.a.host = "D" /\ r.a.ep = E + 1 /\ ~r.a.act

SettleReply(r) ==
    /\ IF Activated(r) /\ Project(r.a) = [host |-> "D", ep |-> E + 1]
       THEN /\ dm' = "complete" /\ dps' = "here" /\ dep' = E + 1
       ELSE UNCHANGED dstVars
    /\ UNCHANGED srcVars

DSettle ==
    /\ dm = "verified" /\ sm \in {"released", "complete"}
    /\ Exchange([op |-> "Activate", fp |-> "first"], SettleReply)
    /\ UNCHANGED others

-----------------------------------------------------------------------------
(* Owner, clock and home timer.                                           *)

UserCancel ==
    /\ ~userCancel /\ userCancel' = TRUE
    /\ UNCHANGED <<homeVars, srcVars, dstVars, gaveUp, expired, home, runnerInFlight, staleRunnerWrite, faults>>

(* The deadline is fixed when the home first reserves the placement.       *)
Expire ==
    /\ ~expired /\ \E x \in rcpt : x[1] = "Preflight"
    /\ expired' = TRUE
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, home, runnerInFlight, staleRunnerWrite, faults>>

(* The home's scheduler delivers Deadline for a reservation or an intent.  *)
Timer ==
    /\ expired /\ (arb.pre \/ (arb.st = "migrating" /\ arb.ph = "intent"))
    /\ LET res == Apply([op |-> "Deadline", fp |-> "first"]) IN
         /\ arb' = res.a /\ rcpt' = res.r /\ route' = Project(res.a)
    /\ UNCHANGED <<srcVars, dstVars, envVars>>

(* The project home moves from H to H2 via DrainingRunnerFinish ("draining"). *)
Idle == arb.st = "settled" /\ ~arb.pre /\ ~arb.act /\ route = [host |-> arb.host, ep |-> arb.ep]

RunnerStart ==
    /\ home = "H" /\ ~runnerInFlight /\ runnerInFlight' = TRUE
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, home, staleRunnerWrite, faults>>

RunnerFinish ==
    /\ runnerInFlight /\ runnerInFlight' = FALSE
    /\ staleRunnerWrite' = (staleRunnerWrite \/ (home \in {"released", "H2"}))
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, home, faults>>

HomeBegin ==
    /\ home = "H" /\ (Fixed("homeGate") => Idle)
    /\ home' = "draining"
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, runnerInFlight, staleRunnerWrite, faults>>

HomeDrainComplete ==
    /\ home = "draining" /\ (Fixed("drainGate") => ~runnerInFlight)
    /\ home' = "moving"
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, runnerInFlight, staleRunnerWrite, faults>>

HomeRelease ==
    /\ home = "moving" /\ home' = "released"
    /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, runnerInFlight, staleRunnerWrite, faults>>

Reseed ==
    /\ home' = "H2"
    /\ arb' = [st |-> "settled", host |-> route.host, ep |-> route.ep, ph |-> "none", tp |-> FALSE,
               pre |-> FALSE, act |-> FALSE, cancelled |-> FALSE]
    /\ rcpt' = {}
    /\ UNCHANGED <<route, srcVars, dstVars, userCancel, gaveUp, expired, runnerInFlight, staleRunnerWrite, faults>>

HomeFinish == home = "released" /\ Reseed

(* homeExpiry: the marker's deadline.  Before the release nothing has left *)
(* H, so the home aborts and keeps the project ("kept"); after it the      *)
(* handover only goes forward, so the home finishes it.                    *)
HomeTimer ==
    /\ Fixed("homeExpiry")
    /\ \/ /\ home \in {"draining", "moving"} /\ home' = "kept"
          /\ UNCHANGED <<homeVars, srcVars, dstVars, userCancel, gaveUp, expired, runnerInFlight, staleRunnerWrite, faults>>
       \/ HomeFinish

Source == SBegin \/ SAdvanceBegin \/ SRecheck \/ SStage \/ SMarkReleasing \/ SCommit \/ SCancel
          \/ SNotifyCancel \/ STombstone
Destination == DVerify \/ DSettle

Done == UNCHANGED vars

Next == Source \/ Destination \/ UserCancel \/ Expire \/ Timer \/ RunnerStart \/ RunnerFinish
        \/ HomeBegin \/ HomeDrainComplete \/ HomeRelease \/ HomeFinish \/ HomeTimer \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(Source) /\ WF_vars(Destination) /\ WF_vars(Timer)
        /\ WF_vars(RunnerFinish) /\ WF_vars(HomeDrainComplete) /\ WF_vars(HomeTimer)

-----------------------------------------------------------------------------
(* Properties.                                                             *)

TypeOK ==
    /\ arb.st \in {"settled", "migrating"} /\ arb.host \in {"S", "D"} /\ arb.ep \in {E, E + 1}
    /\ sm \in {"none", "preparing", "sending", "released", "complete", "cancelling", "cancelled"}
    /\ sps \in {"here", "migrating_out", "released", "moved"}
    /\ dm \in {"none", "verified", "complete", "cancelled"}
    /\ dps \in {"none", "here"}
    /\ route.host \in {"S", "D"} /\ route.ep \in {E, E + 1}
    /\ expired \in BOOLEAN /\ home \in {"H", "draining", "moving", "released", "H2", "kept"}
    /\ runnerInFlight \in BOOLEAN /\ staleRunnerWrite \in BOOLEAN
    /\ faults \in 0..MaxFaults

AtMostOneWriter == ~(sps = "here" /\ dps = "here")

NoRunnerWriteAfterRelease == ~staleRunnerWrite

WriterMatchesArbiter ==
    /\ dps = "here" => arb.st = "settled" /\ arb.host = "D" /\ arb.ep = dep
    /\ sps = "here" => arb.host = "S" /\ sep <= arb.ep

CommitOnlyAfterRelease == arb.host = "D" => sps \in {"released", "moved"}

(* Routing never names a host the arbiter has not settled on.             *)
RouteFollowsArbiter ==
    /\ route.ep <= arb.ep
    /\ route.host = "D" => arb.st = "settled" /\ arb.host = "D" /\ ~arb.act

(* The restored source writes at the arbiter's epoch, not behind it.       *)
SourceEpochAgrees ==
    (sps = "here" /\ sm \in {"none", "cancelled"} /\ arb.st = "settled" /\ arb.host = "S" /\ ~arb.pre)
        => sep = arb.ep

(* A move is cancelled only because the owner asked or its deadline passed.*)
NoSpuriousCancel == sm = "cancelled" => userCancel \/ expired

Safety == AtMostOneWriter /\ WriterMatchesArbiter /\ CommitOnlyAfterRelease /\ RouteFollowsArbiter

(* Every thread move settles, and no home move stays pending.              *)
Settles ==
    <>[](/\ \/ /\ sps = "here" /\ dps = "none" /\ arb.st = "settled" /\ arb.host = "S"
               /\ sep = arb.ep /\ route = [host |-> "S", ep |-> arb.ep]
            \/ /\ dps = "here" /\ sps = "moved" /\ arb.host = "D" /\ dep = arb.ep
               /\ route = [host |-> "D", ep |-> arb.ep]
         /\ home \notin Handover)
=============================================================================
