---------------------------- MODULE MessageBlocks ----------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT MaxDecisions
VARIABLES ledger, head
vars == <<ledger, head>>

\* One thread, two sessions, three blocks. B1/B2 are original contributions;
\* B3 may only be derived from them. Content never crosses the boundary.
Blocks == {"b1", "b2", "b3"}
Originals == {"b1", "b2"}
Sessions == {"s1", "s2"}
RetireStatuses == {"hidden", "replaced", "folded"}

\* The ledger is the only persistent state. Records are immutable facts:
\* a block is committed exactly once; later facts only retire it.
Committed(b, src, from) == [kind |-> "commit", block |-> b, session |-> src, derivedFrom |-> from]
Retired(b, st) == [kind |-> "retire", block |-> b, status |-> st]
Decided(src, n) == [kind |-> "decision", session |-> src, prefix |-> n]

IsCommit(xs, i) == xs[i].kind = "commit"
IsDecision(xs, i) == xs[i].kind = "decision"
\* Has b been committed anywhere in xs?
HasCommit(xs, b) == \E i \in 1..Len(xs) : IsCommit(xs, i) /\ xs[i].block = b

\* Status of b within the first n facts of xs: the latest retire in that
\* prefix, else retained. Reads only the prefix, never the full ledger.
StatusAt(xs, n, b) ==
  LET retires == {i \in 1..n : xs[i].kind = "retire" /\ xs[i].block = b}
  IN IF retires = {} THEN "retained"
     ELSE xs[CHOOSE i \in retires : (\A j \in retires : j <= i)].status

\* The rebuilder. Given the ledger and a prefix length, return the blocks a
\* decision at that point could see: committed inside the prefix and retained
\* as of the prefix, in commit order. This is the only definition of "what
\* the model saw"; nothing else in the spec restates it. The status check is
\* written out here, separately from StatusAt, so a faulty rebuilder can be
\* injected without touching retirement or terminal-state logic.
Rebuild(xs, n) ==
  [i \in {k \in 1..n : IsCommit(xs, k) /\ ~ \E j \in 1..n : xs[j].kind = "retire" /\ xs[j].block = xs[k].block}
    |-> xs[i].block]

Init ==
  /\ ledger = <<>>
  /\ head = "s1"

\* Commit an original block from the head session. Identity is fixed here.
Commit(b) ==
  /\ b \in Originals
  /\ ~ HasCommit(ledger, b)
  /\ ledger' = Append(ledger, Committed(b, head, {}))
  /\ UNCHANGED <<head>>

\* Derive B3 from originals already committed. Sources must be earlier commits.
Derive(from) ==
  /\ from \subseteq Originals /\ from # {}
  /\ \A b \in from : HasCommit(ledger, b)
  /\ ~ HasCommit(ledger, "b3")
  /\ ledger' = Append(ledger, Committed("b3", head, from))
  /\ UNCHANGED <<head>>

\* Retire a block that is retained as of the full ledger. Identity is untouched.
Retire(b, st) ==
  /\ st \in RetireStatuses
  /\ HasCommit(ledger, b)
  /\ StatusAt(ledger, Len(ledger), b) = "retained"
  /\ ledger' = Append(ledger, Retired(b, st))
  /\ UNCHANGED <<head>>

\* Session succession: later commits belong to s2. Earlier facts are unchanged.
Succeed ==
  /\ head = "s1"
  /\ head' = "s2"
  /\ UNCHANGED <<ledger>>

\* A decision records the session and how much of the ledger existed when it
\* was taken. It never records the surface: that must be reconstructible.
\* Decisions are taken in the first session only; this keeps the state space
\* bounded while still exercising "decide, then succeed, then rebuild".
Decide ==
  /\ head = "s1"
  /\ Cardinality({i \in 1..Len(ledger) : IsDecision(ledger, i)}) < MaxDecisions
  /\ DOMAIN Rebuild(ledger, Len(ledger)) # {}
  /\ ledger' = Append(ledger, Decided(head, Len(ledger)))
  /\ UNCHANGED <<head>>

\* Every block is hidden: the thread waits for new input. Expressed as an
\* explicit stuttter so TLC does not report a legitimate terminal state.
AllRetired ==
  \A b \in Blocks : HasCommit(ledger, b) /\ StatusAt(ledger, Len(ledger), b) # "retained"

Next == \E b \in Originals : Commit(b)
        \/ \E from \in SUBSET Originals : Derive(from)
        \/ \E r \in Blocks, st \in RetireStatuses : Retire(r, st)
        \/ Succeed \/ Decide
        \/ (AllRetired /\ UNCHANGED vars)

TypeOK ==
  /\ \A i \in 1..Len(ledger) :
       \/ (IsCommit(ledger, i) /\ ledger[i].block \in Blocks
           /\ ledger[i].session \in Sessions /\ ledger[i].derivedFrom \subseteq Originals)
       \/ (ledger[i].kind = "retire" /\ ledger[i].block \in Blocks /\ ledger[i].status \in RetireStatuses)
       \/ (IsDecision(ledger, i) /\ ledger[i].session \in Sessions
           /\ ledger[i].prefix \in 0..Len(ledger))
  /\ head \in Sessions

\* INV-016: a block is committed at most once; its identity never changes.
StableIdentity ==
  \A i, j \in 1..Len(ledger) :
    IsCommit(ledger, i) /\ IsCommit(ledger, j) /\ ledger[i].block = ledger[j].block => i = j

\* INV-018: derived blocks cite only strictly earlier commits.
OriginAcyclic ==
  \A i \in 1..Len(ledger) :
    IsCommit(ledger, i) =>
      \A b \in ledger[i].derivedFrom : \E s \in 1..i-1 : IsCommit(ledger, s) /\ ledger[s].block = b

\* INV-017 + INV-019: every decision's prefix rebuilds to exactly the set of
\* blocks that were committed inside the prefix and not retired inside it.
\* The expected set is written out independently of Rebuild, so a rebuilder
\* that ignores retires or reads past the prefix produces a decision whose
\* recorded view differs from the expected one. Decision records themselves
\* are never part of any rebuild.
DecisionReconstructible ==
  \A d \in 1..Len(ledger) :
    IsDecision(ledger, d) =>
      LET n == ledger[d].prefix
          seen == Rebuild(ledger, n)
          expected == {b \in Blocks :
                           (\E i \in 1..n : IsCommit(ledger, i) /\ ledger[i].block = b)
                           /\ ~(\E j \in 1..n : ledger[j].kind = "retire" /\ ledger[j].block = b)}
      IN expected # {}
         /\ {seen[k] : k \in DOMAIN seen} = expected
=============================================================================
