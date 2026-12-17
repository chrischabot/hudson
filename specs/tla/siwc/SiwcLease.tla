----------------------------- MODULE SiwcLease -----------------------------
(***************************************************************************)
(* Credential lease issue, install, renewal and revocation for one lease   *)
(* between a custodian host and a lessee, as implemented by               *)
(*   packages/inference/src/lease.ts  makeCredentialCustodian.issueGrant,  *)
(*        makeSqlCustodianLeaseStore.commitGrant/fenceRevocation,          *)
(*        makeCredentialLessee installGrant (persistInstalled), revoke     *)
(*        (persistRevoked) and its recovered boot state                    *)
(*   packages/host/src/guests.ts      lendProfile, acquireLease, renew     *)
(*   packages/host/src/inference.ts   installLease, revokeLease            *)
(*                                                                         *)
(* A grant carries the lease generation, which the custodian advances by  *)
(* exactly one on every committed grant, and records the credential       *)
(* generation it was sealed from (the session generation, which only      *)
(* advances when the authority rotates the refresh token).  The custodian *)
(* refuses a credential older than the one it last leased.  Grants and    *)
(* revocation notices travel as messages that may be lost, duplicated,    *)
(* delayed and reordered: a message stays deliverable forever once sent.  *)
(* Either side can crash; the fixes decide what survives.                 *)
(* Every grant also carries the absolute expiry the custodian bound into  *)
(* its AAD; time passing is reduced to a sent grant dying at that expiry.  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxGen, LesseeCrashes, CustodianCrashes, Fixes

AllFixes == {"leaseSequence", "durableLessee", "durableCustodian", "issuedExpiry"}
WithoutLeaseSequence == AllFixes \ {"leaseSequence"}
WithoutDurableLessee == AllFixes \ {"durableLessee"}
WithoutDurableCustodian == AllFixes \ {"durableCustodian"}
WithoutIssuedExpiry == AllFixes \ {"issuedExpiry"}

Fixed(f) == f \in Fixes

VARIABLES
    sess,          \* authority session credential generation
    cGen,          \* committed lease generation (inference_custodian_leases.generation)
    cCred,         \* committed credential generation (credential_generation)
    cRevoked,      \* custodian revocation fence (revoked_at_ms # NULL)
    grants,        \* lease generations of sealed grants ever sent
    notices,       \* lease generations named by revocation notices ever sent
    lGen,          \* lessee installed generation (inference_lessee_leases.generation)
    floor,         \* lessee revokedFloorGeneration
    lRevoked,      \* lessee admission state is revoked
    held,          \* lessee holds an unexpired grant in memory
    dead,          \* lease generations of sent grants past their issued expiry
    lCrashes,
    cCrashes,
    everApplied,   \* ghost: the lessee once applied a revocation
    fencedEver,    \* ghost: the custodian once fenced the lease
    lateGrant,     \* ghost: a grant was sent after the fence
    installedEver, \* ghost: every generation the lessee ever installed
    replayed       \* ghost: a generation installed twice

vars == <<sess, cGen, cCred, cRevoked, grants, notices, dead, lGen, floor, lRevoked, held,
          lCrashes, cCrashes, everApplied, fencedEver, lateGrant, installedEver, replayed>>

Custodian == <<cGen, cCred, cRevoked>>
Lessee == <<lGen, floor, lRevoked, held, lCrashes, everApplied, installedEver, replayed>>
Ghost == <<fencedEver, lateGrant>>

Init ==
    /\ sess = 1 /\ cGen = 0 /\ cCred = 0 /\ cRevoked = FALSE
    /\ grants = {} /\ notices = {} /\ dead = {}
    /\ lGen = 0 /\ floor = 0 /\ lRevoked = FALSE /\ held = FALSE
    /\ lCrashes = 0 /\ cCrashes = 0
    /\ everApplied = FALSE /\ fencedEver = FALSE /\ lateGrant = FALSE
    /\ installedEver = {} /\ replayed = FALSE

(* The authority rotates the refresh token on its own schedule (when the   *)
(* access token nears expiry), not on the lease's schedule.               *)
Rotate ==
    /\ sess < MaxGen
    /\ sess' = sess + 1
    /\ UNCHANGED <<Custodian, grants, notices, dead, cCrashes, Ghost>> /\ UNCHANGED Lessee

(* issueGrant: the credential source may answer with any generation up to  *)
(* the current one (a read that raced a rotation); a credential older than *)
(* the leased one is refused.  With leaseSequence the grant takes the next *)
(* lease generation; before it, the grant carried the credential           *)
(* generation and the commit only refused a lower one.                     *)
Issue(c) ==
    /\ ~cRevoked
    /\ c \in 1..sess /\ c >= cCred
    /\ LET g == IF Fixed("leaseSequence") THEN cGen + 1 ELSE c IN
         /\ g <= MaxGen /\ g >= cGen
         /\ cGen' = g /\ cCred' = c
         /\ grants' = grants \union {g}
         /\ lateGrant' = (lateGrant \/ fencedEver)
    /\ UNCHANGED <<sess, cRevoked, notices, dead, cCrashes, fencedEver>> /\ UNCHANGED Lessee

(* fenceRevocation commits the fence, then deliverRevocations sends a      *)
(* lease-scoped notice naming the committed generation.                    *)
Revoke ==
    /\ ~cRevoked
    /\ cRevoked' = TRUE /\ fencedEver' = TRUE
    /\ notices' = notices \union {cGen}
    /\ UNCHANGED <<sess, cGen, cCred, grants, dead, cCrashes, lateGrant>> /\ UNCHANGED Lessee

(* installGrant: strictly newer than both installed generation and floor,  *)
(* persisted before the token serves.  With issuedExpiry the lessee        *)
(* measures the grant against its absolute expiry and refuses a dead one;  *)
(* before it the lifetime ran from receipt, so a late copy installed with  *)
(* a fresh lifetime.                                                       *)
Install(g) ==
    /\ g \in grants /\ ~lRevoked
    /\ g > lGen /\ g > floor
    /\ Fixed("issuedExpiry") => g \notin dead
    /\ lGen' = g /\ held' = TRUE
    /\ installedEver' = installedEver \union {g}
    /\ replayed' = (replayed \/ g \in installedEver)
    /\ UNCHANGED <<sess, Custodian, grants, notices, dead, floor, lRevoked, lCrashes, cCrashes,
                   everApplied, Ghost>>

(* revoke with lease scope matches when the notice generation is at or     *)
(* above the installed generation; persistRevoked precedes the wipe.       *)
ApplyRevocation(n) ==
    /\ n \in notices /\ ~lRevoked /\ n >= lGen
    /\ floor' = IF floor > lGen THEN floor ELSE lGen
    /\ lRevoked' = TRUE /\ held' = FALSE /\ everApplied' = TRUE
    /\ UNCHANGED <<sess, Custodian, grants, notices, dead, lGen, lCrashes, cCrashes, installedEver,
                   replayed, Ghost>>

(* The grant's monotonic lifetime (at most 3,600 s) runs out.  Expiry and  *)
(* crashes are only explored while a further grant can still be issued,    *)
(* so the generation bound does not masquerade as a liveness failure.      *)
Expire ==
    /\ held /\ cGen < MaxGen
    /\ held' = FALSE
    /\ UNCHANGED <<sess, Custodian, grants, notices, dead, lGen, floor, lRevoked, lCrashes, cCrashes,
                   everApplied, installedEver, replayed, Ghost>>

(* A sent grant reaches the absolute expiry the custodian sealed into it,  *)
(* whether or not it was delivered.  With issuedExpiry the installed       *)
(* grant stops serving at that moment; before it the lessee kept serving   *)
(* until its own lifetime from receipt ran out.                            *)
GrantDies(g) ==
    /\ g \in grants /\ g \notin dead /\ cGen < MaxGen
    /\ dead' = dead \union {g}
    /\ held' = IF Fixed("issuedExpiry") /\ g = lGen THEN FALSE ELSE held
    /\ UNCHANGED <<sess, Custodian, grants, notices, lGen, floor, lRevoked, lCrashes, cCrashes,
                   everApplied, installedEver, replayed, Ghost>>

LesseeCrash ==
    /\ lCrashes < LesseeCrashes /\ cGen < MaxGen
    /\ lCrashes' = lCrashes + 1
    /\ held' = FALSE
    /\ IF Fixed("durableLessee")
         THEN UNCHANGED <<lGen, floor, lRevoked>>
         ELSE lGen' = 0 /\ floor' = 0 /\ lRevoked' = FALSE
    /\ UNCHANGED <<sess, Custodian, grants, notices, dead, cCrashes, everApplied, installedEver,
                   replayed, Ghost>>

CustodianCrash ==
    /\ cCrashes < CustodianCrashes
    /\ cCrashes' = cCrashes + 1
    /\ IF Fixed("durableCustodian")
         THEN UNCHANGED Custodian
         ELSE cGen' = 0 /\ cCred' = 0 /\ cRevoked' = FALSE
    /\ UNCHANGED <<sess, grants, notices, dead, Ghost>> /\ UNCHANGED Lessee

(* The lease ends at revocation; the generation bound ends issuing.       *)
Done == (cRevoked \/ cGen = MaxGen) /\ UNCHANGED vars

Next ==
    \/ Rotate \/ Revoke \/ Expire \/ LesseeCrash \/ CustodianCrash \/ Done
    \/ \E c \in 1..MaxGen : Issue(c)
    \/ \E g \in grants : Install(g)
    \/ \E g \in grants : GrantDies(g)
    \/ \E n \in notices : ApplyRevocation(n)

(* Renewal is retried until a grant installs (the guests.ts renew loop and *)
(* the lessee's backoff); delivery of a sent message is fair.  Rotation,   *)
(* revocation and crashes are demand driven and carry no fairness.         *)
Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(\E c \in 1..MaxGen : Issue(c))
    /\ \A g \in 1..MaxGen : WF_vars(Install(g))
    /\ \A g \in 0..MaxGen : WF_vars(ApplyRevocation(g))

-----------------------------------------------------------------------------
TypeOK ==
    /\ sess \in 1..MaxGen /\ cGen \in 0..MaxGen /\ cCred \in 0..MaxGen
    /\ grants \subseteq 1..MaxGen /\ notices \subseteq 0..MaxGen /\ dead \subseteq grants
    /\ lGen \in 0..MaxGen /\ floor \in 0..MaxGen
    /\ installedEver \subseteq 1..MaxGen

(* Once the custodian fenced the lease it never sends another grant, even  *)
(* across its own restarts.                                                *)
NoGrantAfterFence == ~lateGrant

(* A lessee that applied a revocation never serves that lease again, even  *)
(* across its own restarts.                                                *)
NoServiceAfterRevocation == everApplied => ~held

(* A grant installs at most once: a replayed or delayed copy never serves. *)
NoReplayInstall == ~replayed

(* The lessee never serves a grant past the expiry its custodian issued,   *)
(* however late the grant was delivered.                                   *)
NoServiceAfterIssuedExpiry == held => lGen \notin dead

(* The lessee's installed generation never decreases, restarts included.  *)
LesseeMonotonic == [][lGen' >= lGen]_vars

(* The custodian never leases an older credential than it already leased. *)
CredentialMonotonic == [][cCrashes' = cCrashes => cCred' >= cCred]_vars

(* While the lease is not revoked, a lessee whose grant ran out eventually *)
(* holds a grant again.                                                    *)
RenewalProgress == [](~held /\ ~cRevoked => <>(held \/ cRevoked))
=============================================================================
