--------------------------- MODULE FeatureReferences ---------------------------
EXTENDS Naturals, Sequences
CONSTANT MaxDecisions
VARIABLES revision, candidate, versions, view, recovery, decisions
vars == <<revision, candidate, versions, view, recovery, decisions>>

\* One thread-scoped stateful feature. No domain values cross the boundary.
Ref(n) == [feature |-> "f", scope |-> "t0", version |-> n,
           parent |-> n-1, source |-> <<"s0", 1>>]
Init ==
  /\ revision = 1 /\ candidate = 0 /\ versions = <<Ref(1)>>
  /\ view = 1 /\ recovery = "live" /\ decisions = <<>>

Stage ==
  /\ revision = 1 /\ candidate = 0 /\ candidate' = 2
  /\ UNCHANGED <<revision, versions, view, recovery, decisions>>

Finish(valid) ==
  /\ candidate = 2 /\ candidate' = 0
  /\ revision' = IF valid THEN candidate ELSE revision
  /\ UNCHANGED <<versions, view, recovery, decisions>>

Capture ==
  /\ Len(versions) = 1 /\ recovery = "live"
  /\ versions' = Append(versions, Ref(2)) /\ view' = 2
  /\ UNCHANGED <<revision, candidate, recovery, decisions>>

Restore(proven) ==
  /\ recovery = "live"
  /\ recovery' = IF proven THEN "restored" ELSE "unproven"
  /\ view' = IF proven THEN Len(versions) ELSE 0
  /\ UNCHANGED <<revision, candidate, versions, decisions>>

Decide ==
  /\ Len(decisions) < MaxDecisions /\ view # 0
  /\ decisions' = Append(decisions, [rev |-> revision, state |-> view])
  /\ UNCHANGED <<revision, candidate, versions, view, recovery>>

Next == Stage \/ Finish(TRUE) \/ Finish(FALSE) \/ Capture \/ Restore(TRUE)
        \/ Restore(FALSE) \/ Decide \/ (revision = 2 /\ UNCHANGED vars)

TypeOK ==
  /\ revision \in 1..2 /\ candidate \in {0,2}
  /\ recovery \in {"live", "restored", "unproven"}
  /\ Len(versions) \in 1..2 /\ Len(decisions) <= MaxDecisions

ViewSource ==
  /\ IF recovery = "unproven" THEN view = 0 ELSE view = Len(versions)
  /\ \A i \in DOMAIN versions : versions[i] = Ref(i)
  /\ \A d \in 1..Len(decisions) :
       decisions[d].state \in DOMAIN versions /\ decisions[d].rev \in 1..revision

HistoricalDecision == [][
  /\ SubSeq(versions', 1, Len(versions)) = versions
  /\ SubSeq(decisions', 1, Len(decisions)) = decisions
  /\ (Len(decisions') > Len(decisions) =>
        decisions'[Len(decisions')] = [rev |-> revision, state |-> view])
  /\ (revision' # revision => candidate = revision' /\ revision' > revision)
]_vars
=============================================================================
