------------------------------ MODULE Release ------------------------------
(***************************************************************************)
(* Release swap with a pretrial snapshot and rollback (R20, UJ-21), as     *)
(* implemented by                                                          *)
(*   apps/cli/src/host-lifecycle.ts  runTrial, recoverInterruptedTrial,    *)
(*                                   stopDaemon, startDaemon,              *)
(*                                   stopManagedServiceForTrial            *)
(*   apps/cli/src/verbs/service.ts   update verbs run recovery first       *)
(*   apps/cli/src/verbs/daemon.ts    trial pick-up and the SIGUSR1 handler *)
(*   packages/host/src/service.ts    makeServiceStateManager (service.json *)
(*                                   journal, VACUUM INTO snapshot,        *)
(*                                   restore on rollback)                  *)
(*   packages/host/src/daemon/transports.ts, daemon/primitives.ts          *)
(*                                   candidate admission latch             *)
(*   packages/protocol/src/release.ts transitionTrialJournal deadlines     *)
(*                                                                         *)
(* Two releases: F (from) and T (to).  The launcher drives one trial; it  *)
(* can die at every step, including by a throw when the journal refuses a *)
(* transition after the trial deadline.  After the launcher dies the user *)
(* eventually runs `hudson update`, which runs recoverInterruptedTrial    *)
(* first.  launchd restarts the daemon from the current symlink while the *)
(* unit is loaded; a reboot reloads the unit.  SIGUSR1 can be lost or     *)
(* arrive late, and the wall-clock deadline passes at any moment.         *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Fixes, MaxFaults

AllFixes == {"commitFromJournal", "preparedIsTrial", "bootRecovers", "recoverRestarts", "activateBeforeRollback"}
WithoutCommitFromJournal == AllFixes \ {"commitFromJournal"}
WithoutPreparedIsTrial == AllFixes \ {"preparedIsTrial"}
WithoutBootRecovers == AllFixes \ {"bootRecovers"}
WithoutRecoverRestarts == AllFixes \ {"recoverRestarts"}
WithoutActivateBeforeRollback == AllFixes \ {"activateBeforeRollback"}
Fixed(f) == f \in Fixes

VARIABLES
    pc,         \* launcher program counter (runTrial)
    rpc,        \* recovery program counter (recoverInterruptedTrial)
    pend,       \* service.json pending trial phase, "none" when null
    active,     \* service.json activeVersion
    lastCommit, \* service.json activeCommit phase for this trial
    snap,       \* pending.snapshotSha256 is set
    deadline,   \* the trial's deadlineAtMs has passed
    cur,        \* the releases/current symlink
    dirty,      \* the database holds work accepted after the snapshot
    lost,       \* ghost: a restore discarded accepted work
    proc,       \* running daemon release, "none" when stopped
    adm,        \* daemon admission
    mode,       \* daemon trial latch
    managed,    \* the launchd unit is loaded and keeps the daemon alive
    sig,        \* SIGUSR1 in flight to the candidate
    faults

vars == <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost,
          proc, adm, mode, managed, sig, faults>>
journal == <<pend, lastCommit, snap, lost, dirty>>

Unresolved == pend \in {"trial", "prepared"}

(* daemon.ts treats the boot as a trial only when the pending phase is     *)
(* "trial"; preparedIsTrial extends that to "prepared", which             *)
(* DaemonControl.trialPending already accepts.                            *)
TrialPhases == IF Fixed("preparedIsTrial") THEN {"trial", "prepared"} ELSE {"trial"}

Init ==
    /\ pc = "idle" /\ rpc = "idle"
    /\ pend = "none" /\ active = "F" /\ lastCommit = "none" /\ snap = FALSE
    /\ deadline = FALSE /\ cur = "F" /\ dirty = FALSE /\ lost = FALSE
    /\ proc = "F" /\ adm = "open" /\ mode = "normal" /\ managed = TRUE
    /\ sig = FALSE /\ faults = 0

-----------------------------------------------------------------------------
(* Daemon boot from release v.  A candidate whose in-memory MarkPrepared   *)
(* is refused after the deadline fails to start.  With bootRecovers, a    *)
(* from-release daemon that finds an unresolved trial rolls it back and   *)
(* restores the snapshot before it opens admission.                        *)
Boot(v) ==
    IF pend \in TrialPhases /\ v = "T"
    THEN /\ proc' = (IF deadline THEN "none" ELSE v)
         /\ adm' = "closed"
         /\ mode' = (IF deadline THEN "normal" ELSE "waiting")
         /\ UNCHANGED journal
    ELSE IF Fixed("bootRecovers") /\ Unresolved /\ v = "F"
    THEN /\ proc' = v /\ adm' = "open" /\ mode' = "normal"
         /\ pend' = "none" /\ lastCommit' = "rolled_back" /\ snap' = FALSE
         /\ lost' = (lost \/ (snap /\ dirty)) /\ dirty' = FALSE
    ELSE /\ proc' = v /\ adm' = "open" /\ mode' = "normal"
         /\ UNCHANGED journal

Stop == proc' = "none" /\ adm' = "closed" /\ mode' = "normal"

-----------------------------------------------------------------------------
(* Launcher: runTrial.                                                      *)

LStage ==
    /\ pc = "idle"
    /\ pend' = "staged" /\ lastCommit' = "none" /\ snap' = FALSE /\ deadline' = FALSE
    /\ pc' = "begin"
    /\ UNCHANGED <<rpc, active, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LBegin ==
    /\ pc = "begin"
    /\ pend' = "stopping" /\ pc' = "stopOld"
    /\ UNCHANGED <<rpc, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

(* stopDaemon(SIGUSR2) then launchctl bootout, which also stops a daemon   *)
(* launchd respawned in between.                                           *)
LStopOld ==
    /\ pc = "stopOld"
    /\ Stop /\ pc' = "bootout"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, managed, sig, faults>>

LBootout ==
    /\ pc = "bootout"
    /\ Stop /\ managed' = FALSE /\ pc' = "snapshot"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, sig, faults>>

(* createPretrialSnapshotAndStartTrial under the exclusive database lease. *)
LSnapshot ==
    /\ pc = "snapshot" /\ proc = "none"
    /\ snap' = TRUE /\ pend' = "trial" /\ dirty' = FALSE /\ pc' = "activateTo"
    /\ UNCHANGED <<rpc, active, lastCommit, deadline, cur, lost, proc, adm, mode, managed, sig, faults>>

LActivateTo ==
    /\ pc = "activateTo"
    /\ cur' = "T" /\ pc' = "startCand"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, dirty, lost, proc, adm, mode, managed, sig, faults>>

(* startDaemon: launchctl kickstart -k, bootstrapping the unit if needed.  *)
LStartCand ==
    /\ pc = "startCand"
    /\ managed' = TRUE /\ Boot(cur) /\ pc' = "waitPrepared"
    /\ UNCHANGED <<rpc, active, deadline, cur, sig, faults>>

LPrepared ==
    /\ pc = "waitPrepared" /\ proc = "T" /\ mode # "normal"
    /\ pc' = "markPrepared"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LPreparedTimeout ==
    /\ pc = "waitPrepared"
    /\ pc' = "kill"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

(* markPrepared and commitTrial throw once the deadline has passed, and    *)
(* runTrial has no handler around them.                                    *)
LMarkPrepared ==
    /\ pc = "markPrepared"
    /\ IF deadline
       THEN pc' = "dead" /\ UNCHANGED pend
       ELSE pend' = "prepared" /\ pc' = "commit"
    /\ UNCHANGED <<rpc, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LCommit ==
    /\ pc = "commit"
    /\ IF deadline
       THEN /\ pc' = "dead"
            /\ UNCHANGED <<pend, active, lastCommit, snap>>
       ELSE /\ pend' = "none" /\ active' = "T" /\ lastCommit' = "committed" /\ snap' = FALSE
            /\ pc' = "signal"
    /\ UNCHANGED <<rpc, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LSignal ==
    /\ pc = "signal"
    /\ sig' = TRUE /\ pc' = "waitOpen"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, faults>>

LOpened ==
    /\ pc = "waitOpen" /\ proc = "T" /\ adm = "open"
    /\ pc' = "done"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

(* "committed its trial but did not open for calls": the launcher exits.   *)
LOpenTimeout ==
    /\ pc = "waitOpen"
    /\ pc' = "dead"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LKill ==
    /\ pc = "kill"
    /\ Stop /\ pc' = "stopTerm"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, managed, sig, faults>>

LStopTerm ==
    /\ pc = "stopTerm"
    /\ Stop /\ pc' = "bootout2"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, managed, sig, faults>>

LBootout2 ==
    /\ pc = "bootout2"
    /\ Stop /\ managed' = FALSE
    /\ pc' = IF Fixed("activateBeforeRollback") THEN "activateFrom" ELSE "rollback"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, sig, faults>>

Rollback ==
    /\ pend' = "none" /\ lastCommit' = "rolled_back" /\ snap' = FALSE
    /\ lost' = (lost \/ (snap /\ dirty)) /\ dirty' = FALSE

LRollback ==
    /\ pc = "rollback"
    /\ IF pend # "none" THEN Rollback ELSE UNCHANGED journal
    /\ pc' = IF Fixed("activateBeforeRollback") THEN "startFrom" ELSE "activateFrom"
    /\ UNCHANGED <<rpc, active, deadline, cur, proc, adm, mode, managed, sig, faults>>

LActivateFrom ==
    /\ pc = "activateFrom"
    /\ cur' = "F"
    /\ pc' = IF Fixed("activateBeforeRollback") THEN "rollback" ELSE "startFrom"
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, dirty, lost, proc, adm, mode, managed, sig, faults>>

LStartFrom ==
    /\ pc = "startFrom"
    /\ managed' = TRUE /\ Boot(cur) /\ pc' = "done"
    /\ UNCHANGED <<rpc, active, deadline, cur, sig, faults>>

Launcher ==
    \/ LStage \/ LBegin \/ LStopOld \/ LBootout \/ LSnapshot \/ LActivateTo \/ LStartCand
    \/ LPrepared \/ LPreparedTimeout \/ LMarkPrepared \/ LCommit \/ LSignal \/ LOpened
    \/ LOpenTimeout \/ LKill \/ LStopTerm \/ LBootout2 \/ LRollback \/ LActivateFrom \/ LStartFrom

-----------------------------------------------------------------------------
(* Recovery: recoverInterruptedTrial, run by the next `hudson update`.     *)
(* It acts only on a non-null pending trial.  activateBeforeRollback       *)
(* switches the symlink back before the journal records the rollback, as   *)
(* the launcher's failure path must too, so no crash leaves the candidate  *)
(* current under a rolled-back journal; recoverRestarts loads and starts   *)
(* the managed daemon again whenever recovery left it unloaded.            *)

AfterRecovery == IF Fixed("recoverRestarts") THEN "restart" ELSE "done"

RStart ==
    /\ pc = "dead" /\ rpc = "idle"
    /\ rpc' = IF pend # "none" THEN "stop"
              ELSE IF Fixed("recoverRestarts") /\ ~managed THEN "restart"
              ELSE "done"
    /\ UNCHANGED <<pc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

RStop ==
    /\ rpc = "stop"
    /\ Stop /\ rpc' = "bootout"
    /\ UNCHANGED <<pc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, managed, sig, faults>>

RBootout ==
    /\ rpc = "bootout"
    /\ Stop /\ managed' = FALSE
    /\ rpc' = IF Fixed("activateBeforeRollback") THEN "activate" ELSE "rollback"
    /\ UNCHANGED <<pc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, sig, faults>>

RRollback ==
    /\ rpc = "rollback"
    /\ IF pend # "none" THEN Rollback ELSE UNCHANGED journal
    /\ rpc' = IF Fixed("activateBeforeRollback") THEN AfterRecovery ELSE "activate"
    /\ UNCHANGED <<pc, active, deadline, cur, proc, adm, mode, managed, sig, faults>>

RActivate ==
    /\ rpc = "activate"
    /\ cur' = active
    /\ rpc' = IF Fixed("activateBeforeRollback") THEN "rollback" ELSE AfterRecovery
    /\ UNCHANGED <<pc, pend, active, lastCommit, snap, deadline, dirty, lost, proc, adm, mode, managed, sig, faults>>

RRestart ==
    /\ rpc = "restart"
    /\ managed' = TRUE /\ Boot(cur) /\ rpc' = "done"
    /\ UNCHANGED <<pc, active, deadline, cur, sig, faults>>

Recovery == RStart \/ RStop \/ RBootout \/ RRollback \/ RActivate \/ RRestart

-----------------------------------------------------------------------------
(* Daemon and environment.                                                  *)

(* SIGUSR1: the handler commits the in-memory journal only when            *)
(* service.json says committed, and the in-memory Commit is refused after  *)
(* the deadline.                                                           *)
DSignal ==
    /\ sig
    /\ sig' = FALSE
    /\ IF proc = "T" /\ mode = "waiting" /\ ~deadline /\ lastCommit = "committed"
       THEN adm' = "open" /\ mode' = "normal"
       ELSE UNCHANGED <<adm, mode>>
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, managed, faults>>

(* awaitCommit times out at the deadline.  The original code then leaves   *)
(* admission closed for the life of the process; commitFromJournal keeps   *)
(* reading service.json for the launcher's durable commit.                 *)
DTimeout ==
    /\ proc = "T" /\ mode = "waiting" /\ deadline
    /\ mode' = IF Fixed("commitFromJournal") THEN "polling" ELSE "gaveUp"
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, managed, sig, faults>>

DPoll ==
    /\ proc = "T" /\ mode = "polling" /\ pend = "none" /\ lastCommit = "committed"
    /\ adm' = "open" /\ mode' = "normal"
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, managed, sig, faults>>

DWork ==
    /\ adm = "open" /\ pend # "none" /\ snap /\ ~dirty
    /\ dirty' = TRUE
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, lost, proc, adm, mode, managed, sig, faults>>

Respawn ==
    /\ managed /\ proc = "none"
    /\ Boot(cur)
    /\ UNCHANGED <<pc, rpc, active, deadline, cur, managed, sig, faults>>

Tick ==
    /\ pc # "idle" /\ ~deadline
    /\ deadline' = TRUE
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, cur, dirty, lost, proc, adm, mode, managed, sig, faults>>

LauncherBusy == pc \notin {"idle", "done", "dead"}
RecoveryBusy == rpc \notin {"idle", "done"}

LauncherCrash ==
    /\ faults < MaxFaults /\ LauncherBusy
    /\ pc' = "dead" /\ faults' = faults + 1
    /\ UNCHANGED <<rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig>>

RecoveryCrash ==
    /\ faults < MaxFaults /\ RecoveryBusy
    /\ rpc' = "idle" /\ faults' = faults + 1
    /\ UNCHANGED <<pc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed, sig>>

DaemonCrash ==
    /\ faults < MaxFaults /\ proc # "none"
    /\ Stop /\ faults' = faults + 1
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, managed, sig>>

LoseSignal ==
    /\ faults < MaxFaults /\ sig
    /\ sig' = FALSE /\ faults' = faults + 1
    /\ UNCHANGED <<pc, rpc, pend, active, lastCommit, snap, deadline, cur, dirty, lost, proc, adm, mode, managed>>

Reboot ==
    /\ faults < MaxFaults
    /\ Stop /\ managed' = TRUE /\ sig' = FALSE /\ faults' = faults + 1
    /\ pc' = IF LauncherBusy THEN "dead" ELSE pc
    /\ rpc' = IF RecoveryBusy THEN "idle" ELSE rpc
    /\ UNCHANGED <<pend, active, lastCommit, snap, deadline, cur, dirty, lost>>

Faults == LauncherCrash \/ RecoveryCrash \/ DaemonCrash \/ LoseSignal \/ Reboot

Finished ==
    /\ pc \in {"done", "dead"} /\ ~RecoveryBusy
    /\ UNCHANGED vars

Next ==
    \/ Launcher \/ Recovery
    \/ DSignal \/ DTimeout \/ DPoll \/ DWork \/ Respawn \/ Tick
    \/ Faults \/ Finished

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(Launcher) /\ WF_vars(Recovery)
    /\ WF_vars(DSignal) /\ WF_vars(DTimeout) /\ WF_vars(DPoll)
    /\ WF_vars(Respawn) /\ WF_vars(Tick)

-----------------------------------------------------------------------------
TypeOK ==
    /\ pend \in {"none", "staged", "stopping", "trial", "prepared"}
    /\ active \in {"F", "T"} /\ cur \in {"F", "T"} /\ proc \in {"none", "F", "T"}
    /\ lastCommit \in {"none", "committed", "rolled_back"}
    /\ adm \in {"open", "closed"} /\ mode \in {"normal", "waiting", "polling", "gaveUp"}
    /\ (proc = "none" => adm = "closed")

(* A rollback never discards work that a daemon accepted after the         *)
(* snapshot was taken.                                                     *)
NoLostWork == ~lost

(* The candidate opens admission only after the launcher durably           *)
(* committed the trial.                                                    *)
OpenOnlyCommitted == (adm = "open" /\ proc = "T") => (pend = "none" /\ lastCommit = "committed")

(* Exactly one release is current, and an open daemon runs it as the       *)
(* journal's active release.                                               *)
OpenRunsActive == adm = "open" => (proc = active /\ proc = cur)

(* Once the launcher or recovery has finished after a rollback, the        *)
(* previous release is both current and active.                            *)
RollbackRestoresPrevious ==
    (lastCommit = "rolled_back" /\ (pc = "done" \/ rpc = "done")) => (cur = "F" /\ active = "F")

Serving == adm = "open" /\ proc = active /\ cur = active

(* The host always ends up serving its active release.                     *)
Converges == <>[]Serving
=============================================================================
