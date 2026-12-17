---------------------------- MODULE SiwcCustody ----------------------------
(***************************************************************************)
(* SIWC refresh rotation and custody turnover (AD-07) as implemented by    *)
(*   packages/inference/src/custody.ts  makeRefreshCoordinator,            *)
(*                                      makeCustodyController              *)
(*   packages/inference/src/credstore.ts protected session store (CAS)     *)
(*                                                                         *)
(* P is the active custodian at external epoch 1, Q the successor at       *)
(* epoch 2.  The issuer rotates single-use refresh tokens and revokes the  *)
(* whole family when an already-rotated token is presented               *)
(* (refresh_token_reused).  A refresh flight follows runRefreshInternal:   *)
(* request, receipt, durable pending successor, promotion, then            *)
(* observeRotation, whose first call on the successor commits turnover at  *)
(* the port.  Every step is a crash cut; a crash discards the controller's *)
(* volatile state exactly as makeCustodyController rebuilds it.  The       *)
(* orchestrator freezes P, launches Q with a copy of P's session, retires  *)
(* P once Q committed, or destroys Q and unfreezes P.                      *)
(*                                                                         *)
(* Generations double as refresh-token identities: the token minted with   *)
(* generation g is the only one the issuer accepts while its current       *)
(* generation is g.                                                        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Fixes, MaxCrashes, MaxGen

AllFixes == {"durableFreeze"}
WithoutDurableFreeze == {}
Fixed(f) == f \in Fixes

C == {"P", "Q"}
Epoch == [c \in C |-> IF c = "P" THEN 1 ELSE 2]
NoPend == 0

VARIABLES
    iss,        \* issuer: current generation and whether the family is valid
    store,      \* per-custodian durable protected session row
    alive,      \* process running (a crash restarts it immediately)
    lost,       \* Q's sandbox destroyed together with its store
    ctl,        \* volatile CustodyController state
    fl,         \* volatile refresh flight
    port,       \* SandboxGenerationPort: committed epoch, launched, gone
    orch,       \* turnover orchestration phase
    copiedGen,  \* generation Q received at launch
    crashes,
    lostResp,   \* ghost: a rotated response died with its process
    lostRotated \* ghost: Q was destroyed after it had already rotated

vars == <<iss, store, alive, lost, ctl, fl, port, orch, copiedGen, crashes, lostResp, lostRotated>>

GenBound == MaxGen + MaxCrashes + 1
Row(st, g, p) == [st |-> st, gen |-> g, pend |-> p]
IdleFlight == [pc |-> "idle", base |-> 0, resp |-> 0]

Superseded(c) == Epoch[c] < port.epoch
Claim(c) == IF c = "Q" /\ port.epoch < 2 THEN "successor" ELSE "active"
TurnoverInProgress == port.begun /\ ~port.gone

(* makeCustodyController construction.  Before durableFreeze the frozen    *)
(* flag always starts FALSE; with it an active custodian asks the port     *)
(* whether a turnover has begun and not been abandoned, and starts frozen. *)
(* freeze writes that intent through port.beginTurnover before it sets the *)
(* volatile flag (makeDurableSandboxGenerationPort keeps it in SQLite), so *)
(* Freeze below records begun and frozen in one step: a crash between the  *)
(* two leaves a dead process that boots frozen.                            *)
FreshCtl(c) ==
    [frozen |-> Fixed("durableFreeze") /\ Claim(c) = "active" /\ c = "P" /\ TurnoverInProgress,
     retired |-> FALSE,
     needsFirst |-> Claim(c) = "successor",
     obs |-> store[c].gen]

AssertEpoch(c) == ~ctl[c].retired /\ ~Superseded(c)
AssertActive(c) == AssertEpoch(c) /\ ~ctl[c].frozen
Running(c) == alive[c] /\ ~lost[c]

Init ==
    /\ iss = [cur |-> 1, valid |-> TRUE]
    /\ store = [c \in C |-> IF c = "P" THEN Row("ok", 1, NoPend) ELSE Row("none", 0, NoPend)]
    /\ alive = [c \in C |-> c = "P"]
    /\ lost = [c \in C |-> FALSE]
    /\ ctl = [c \in C |-> [frozen |-> FALSE, retired |-> FALSE, needsFirst |-> FALSE,
                           obs |-> IF c = "P" THEN 1 ELSE 0]]
    /\ fl = [c \in C |-> IdleFlight]
    /\ port = [epoch |-> 1, begun |-> FALSE, launched |-> FALSE, gone |-> FALSE]
    /\ orch = "run"
    /\ copiedGen = 0
    /\ crashes = 0
    /\ lostResp = FALSE
    /\ lostRotated = FALSE

-----------------------------------------------------------------------------
(* RefreshCoordinator flight.  The credential broker reaches refresh only  *)
(* through assertActive (lease.ts verifyAuthorized); a pending successor   *)
(* is promoted before any new exchange.                                    *)

StartRefresh(c) ==
    /\ Running(c) /\ fl[c].pc = "idle" /\ store[c].st = "ok" /\ AssertActive(c)
    /\ IF store[c].pend # NoPend
       THEN fl' = [fl EXCEPT ![c] = [pc |-> "promote", base |-> store[c].gen, resp |-> store[c].pend]]
       ELSE /\ store[c].gen < MaxGen \/ (c = "Q" /\ ctl[c].needsFirst)
            /\ fl' = [fl EXCEPT ![c] = [pc |-> "sent", base |-> store[c].gen, resp |-> 0]]
    /\ UNCHANGED <<iss, store, alive, lost, ctl, port, orch, copiedGen, crashes, lostResp, lostRotated>>

IssuerAnswer(base) ==
    IF ~iss.valid THEN [iss |-> iss, resp |-> 0]
    ELSE IF base = iss.cur THEN [iss |-> [iss EXCEPT !.cur = base + 1], resp |-> base + 1]
    ELSE [iss |-> [iss EXCEPT !.valid = FALSE], resp |-> 0]

Exchange(c) ==
    /\ Running(c) /\ fl[c].pc = "sent"
    /\ LET a == IssuerAnswer(fl[c].base) IN
         /\ iss' = a.iss
         /\ fl' = [fl EXCEPT ![c] = [@ EXCEPT !.pc = "got", !.resp = a.resp]]
    /\ UNCHANGED <<store, alive, lost, ctl, port, orch, copiedGen, crashes, lostResp, lostRotated>>

(* Terminal refusal invalidates the session; a rotated answer is staged as *)
(* the durable pending successor under a generation CAS.                   *)
StagePending(c) ==
    /\ Running(c) /\ fl[c].pc = "got"
    /\ IF fl[c].resp = 0
       THEN /\ store' = [store EXCEPT ![c] = Row("reauth", @.gen, NoPend)]
            /\ fl' = [fl EXCEPT ![c] = IdleFlight]
       ELSE /\ store' = IF store[c].st = "ok" /\ store[c].pend = NoPend /\ store[c].gen = fl[c].base
                        THEN [store EXCEPT ![c].pend = fl[c].resp] ELSE store
            /\ fl' = [fl EXCEPT ![c].pc = "promote"]
    /\ UNCHANGED <<iss, alive, lost, ctl, port, orch, copiedGen, crashes, lostResp, lostRotated>>

Promote(c) ==
    /\ Running(c) /\ fl[c].pc = "promote"
    /\ store' = IF store[c].st = "ok" /\ store[c].pend = fl[c].resp /\ fl[c].resp > store[c].gen
                THEN [store EXCEPT ![c] = Row("ok", fl[c].resp, NoPend)] ELSE store
    /\ fl' = [fl EXCEPT ![c].pc = "observe"]
    /\ UNCHANGED <<iss, alive, lost, ctl, port, orch, copiedGen, crashes, lostResp, lostRotated>>

(* observeRotation: the successor's first observed rotation commits the    *)
(* turnover under its external epoch.                                      *)
Observe(c) ==
    /\ Running(c) /\ fl[c].pc = "observe"
    /\ fl' = [fl EXCEPT ![c] = IdleFlight]
    /\ IF AssertEpoch(c) /\ store[c].gen > ctl[c].obs
       THEN /\ ctl' = [ctl EXCEPT ![c].obs = store[c].gen, ![c].needsFirst = FALSE]
            /\ port' = IF ctl[c].needsFirst /\ store[c].gen > 1
                       THEN [port EXCEPT !.epoch = Epoch[c]] ELSE port
       ELSE UNCHANGED <<ctl, port>>
    /\ UNCHANGED <<iss, store, alive, lost, orch, copiedGen, crashes, lostResp, lostRotated>>

-----------------------------------------------------------------------------
(* Crash and restart of a custodian process.  A request already on the     *)
(* wire may still rotate at the issuer.                                     *)

Restarted(c) ==
    /\ fl' = [fl EXCEPT ![c] = IdleFlight]
    /\ ctl' = [ctl EXCEPT ![c] = FreshCtl(c)]

Crash(c) ==
    /\ Running(c) /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ Restarted(c)
    /\ \/ /\ fl[c].pc = "sent"
          /\ LET a == IssuerAnswer(fl[c].base) IN
               /\ iss' = a.iss
               /\ lostResp' = (lostResp \/ a.resp # 0)
       \/ /\ ~(fl[c].pc = "sent")
          /\ lostResp' = (lostResp \/ (fl[c].pc = "got" /\ fl[c].resp # 0
                                        /\ store[c].pend # fl[c].resp))
          /\ UNCHANGED iss
       \/ /\ fl[c].pc = "sent"
          /\ UNCHANGED <<iss, lostResp>>
    /\ UNCHANGED <<store, alive, lost, port, orch, copiedGen, lostRotated>>

-----------------------------------------------------------------------------
(* Turnover orchestration (the SandboxGenerationPort owner).                *)

(* freeze: set frozen, drain the refresher, and promote a durable pending  *)
(* successor (refresh with force) so the copy handed to Q is current.      *)
Freeze ==
    /\ orch = "run" /\ Running("P") /\ AssertEpoch("P") /\ fl["P"].pc = "idle"
    /\ LET g == IF store["P"].st = "ok" /\ store["P"].pend # NoPend
                THEN store["P"].pend ELSE store["P"].gen IN
         /\ store' = [store EXCEPT !["P"] = Row(@.st, g, NoPend)]
         /\ ctl' = [ctl EXCEPT !["P"].frozen = TRUE, !["P"].obs = g]
    /\ port' = [port EXCEPT !.begun = TRUE]
    /\ orch' = "frozen"
    /\ UNCHANGED <<iss, alive, lost, fl, copiedGen, crashes, lostResp, lostRotated>>

Launch ==
    /\ orch = "frozen"
    /\ store' = [store EXCEPT !["Q"] = store["P"]]
    /\ copiedGen' = store["P"].gen
    /\ alive' = [alive EXCEPT !["Q"] = TRUE]
    /\ ctl' = [ctl EXCEPT !["Q"] = [frozen |-> FALSE, retired |-> FALSE, needsFirst |-> TRUE,
                                    obs |-> store["P"].gen]]
    /\ port' = [port EXCEPT !.launched = TRUE]
    /\ orch' = "launched"
    /\ UNCHANGED <<iss, lost, fl, crashes, lostResp, lostRotated>>

(* retire: only with positive proof the successor committed.               *)
Retire ==
    /\ orch = "launched" /\ port.epoch = 2 /\ Running("P") /\ ctl["P"].frozen
    /\ ctl' = [ctl EXCEPT !["P"].retired = TRUE]
    /\ store' = [store EXCEPT !["P"] = Row("none", 0, NoPend)]
    /\ orch' = "retired"
    /\ UNCHANGED <<iss, alive, lost, fl, port, copiedGen, crashes, lostResp, lostRotated>>

Abandon ==
    /\ orch = "launched" /\ port.epoch = 1
    /\ lost' = [lost EXCEPT !["Q"] = TRUE]
    /\ alive' = [alive EXCEPT !["Q"] = FALSE]
    /\ lostRotated' = (lostRotated \/ store["Q"].gen > copiedGen \/ store["Q"].pend # NoPend
                       \/ fl["Q"].pc \in {"got", "promote", "observe"})
    /\ store' = [store EXCEPT !["Q"] = Row("none", 0, NoPend)]
    /\ fl' = [fl EXCEPT !["Q"] = IdleFlight]
    /\ port' = [port EXCEPT !.gone = TRUE]
    /\ orch' = "abandoned"
    /\ UNCHANGED <<iss, ctl, copiedGen, crashes, lostResp>>

(* unfreeze: only with positive proof the successor is gone.               *)
Unfreeze ==
    /\ orch = "abandoned" /\ port.gone /\ Running("P") /\ AssertEpoch("P")
    /\ ctl' = [ctl EXCEPT !["P"].frozen = FALSE]
    /\ orch' = "unfrozen"
    /\ UNCHANGED <<iss, store, alive, lost, fl, port, copiedGen, crashes, lostResp, lostRotated>>

(* A revoked family needs the user to sign in again, which ends the model. *)
Settled == orch \in {"retired", "unfrozen"} /\ \A c \in C : fl[c].pc = "idle"
Done == (Settled \/ ~iss.valid) /\ UNCHANGED vars

Flight(c) == StartRefresh(c) \/ Exchange(c) \/ StagePending(c) \/ Promote(c) \/ Observe(c)

Next ==
    \/ \E c \in C : Flight(c) \/ Crash(c)
    \/ Freeze \/ Launch \/ Retire \/ Abandon \/ Unfreeze
    \/ Done

(* Refreshes are demand driven, so only an in-progress flight must finish; *)
(* the successor must eventually make its first rotation, and the          *)
(* orchestrator must eventually act on what the port proves.               *)
Fairness ==
    /\ \A c \in C : WF_vars(Exchange(c) \/ StagePending(c) \/ Promote(c) \/ Observe(c))
    /\ WF_vars(StartRefresh("Q"))
    /\ WF_vars(Freeze) /\ WF_vars(Launch) /\ WF_vars(Retire) /\ WF_vars(Unfreeze)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
TypeOK ==
    /\ iss.cur \in 1..GenBound
    /\ \A c \in C : store[c].st \in {"none", "ok", "reauth"} /\ store[c].gen \in 0..GenBound
                    /\ store[c].pend \in 0..GenBound
    /\ port.epoch \in {1, 2}
    /\ orch \in {"run", "frozen", "launched", "retired", "abandoned", "unfrozen"}

CanRefresh(c) == Running(c) /\ store[c].st = "ok" /\ AssertActive(c)

(* Custody exclusivity: never two custodians able to rotate the same       *)
(* refresh-token family at once.                                           *)
ExclusiveCustody == ~(CanRefresh("P") /\ CanRefresh("Q"))

(* The family is revoked only through the two hazards no implementation    *)
(* can avoid with a non-idempotent rotation endpoint: a rotated response   *)
(* dying with its process, or destroying a successor that already rotated. *)
NoAvoidableRevocation == iss.valid \/ lostResp \/ lostRotated

(* Between flights, a refreshable session holds the issuer's current token *)
(* unless a hazard above intervened.                                       *)
StoreTracksIssuer ==
    \A c \in C : (CanRefresh(c) /\ fl[c].pc = "idle" /\ store[c].pend = NoPend
                  /\ ~lostResp /\ ~lostRotated)
                    => store[c].gen = iss.cur \/ (c = "P" /\ ctl["P"].frozen) \/ Superseded(c)

GenerationMonotonic ==
    [][\A c \in C : store'[c].st # "none" /\ store[c].st = "ok" => store'[c].gen >= store[c].gen]_vars

RetireOnlyAfterCommit ==
    [][store["P"].st # "none" /\ store'["P"].st = "none" => port.epoch = 2]_vars

TurnoverCompletes == <>(orch \in {"retired", "unfrozen"} \/ ~iss.valid)
=============================================================================
