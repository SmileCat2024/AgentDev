--------------------------- MODULE EventProjection ---------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT MaxLogLen
VARIABLES log, cursor, projection
vars == <<log, cursor, projection>>
Heads == {"s1", "s2"}
Events == Heads \cup {"create", "input", "consume", "archive", "unarchive", "delete"}
LifecycleEvents == {"archive", "unarchive", "delete"}
Empty == [head |-> "none", pending |-> 0, archived |-> FALSE, deleted |-> FALSE]

Apply(e, p) ==
  CASE e = "create" -> [p EXCEPT !.head = "s0"]
    [] e \in Heads -> [p EXCEPT !.head = e]
    [] e = "input" -> [p EXCEPT !.pending = @ + 1]
    [] e = "consume" -> [p EXCEPT !.pending = @ - 1]
    [] e = "archive" -> [p EXCEPT !.archived = TRUE]
    [] e = "unarchive" -> [p EXCEPT !.archived = FALSE]
    [] e = "delete" -> [p EXCEPT !.archived = TRUE, !.deleted = TRUE]

\* Independent prefix oracle: latest head by position, balance by counts,
\* latest lifecycle transition for archived flag, delete terminal by position.
Positions(xs, kind) == {i \in DOMAIN xs : xs[i] = kind}
Reference(xs) ==
  LET changes == {i \in DOMAIN xs : xs[i] \in Heads}
      latest == CHOOSE i \in changes : \A j \in changes : j <= i
      lifecycle == {i \in DOMAIN xs : xs[i] \in LifecycleEvents}
      lastLifecycle == CHOOSE i \in lifecycle : \A j \in lifecycle : j <= i
  IN [head |-> IF Len(xs) = 0 THEN "none" ELSE IF changes = {} THEN "s0" ELSE xs[latest],
      pending |-> Cardinality(Positions(xs, "input")) - Cardinality(Positions(xs, "consume")),
      archived |-> IF lifecycle = {} THEN FALSE ELSE xs[lastLifecycle] # "unarchive",
      deleted |-> Positions(xs, "delete") # {}]

RECURSIVE Replay(_)
Replay(xs) == IF Len(xs) = 0 THEN Empty
              ELSE Apply(xs[Len(xs)], Replay(SubSeq(xs, 1, Len(xs)-1)))

Init == log = <<>> /\ cursor = 0 /\ projection = Empty

Commit(e) ==
  /\ Len(log) < MaxLogLen
  /\ IF log = <<>> THEN e = "create"
     ELSE /\ e # "create"
          /\ ~Reference(log).deleted
          /\ (Reference(log).archived => e \in {"unarchive", "delete"})
          /\ (e \in {"unarchive", "delete"} => Reference(log).archived)
          /\ (e = "consume" => Reference(log).pending > 0)
          /\ (e \in Heads => Positions(log, e) = {})
  /\ log' = Append(log, e)
  /\ UNCHANGED <<cursor, projection>>

Advance ==
  /\ cursor < Len(log) /\ cursor' = cursor + 1
  /\ projection' = Apply(log[cursor+1], projection)
  /\ UNCHANGED log

Discard ==
  /\ cursor > 0 /\ cursor' = 0 /\ projection' = Empty /\ UNCHANGED log

Rebuild ==
  /\ cursor' = Len(log) /\ projection' = Replay(log) /\ UNCHANGED log

Next == (\E e \in Events : Commit(e)) \/ Advance \/ Discard \/ Rebuild
TypeOK ==
  /\ log \in Seq(Events) /\ Len(log) <= MaxLogLen /\ cursor \in 0..Len(log)
  /\ projection.head \in Heads \cup {"none", "s0"}
  /\ projection.pending \in Nat
  /\ projection.archived \in BOOLEAN /\ projection.deleted \in BOOLEAN
PrefixEquivalent == projection = Reference(SubSeq(log, 1, cursor))
ArchivedBoundary == \A i \in 2..Len(log) :
  Reference(SubSeq(log, 1, i - 1)).archived =>
    log[i] \in {"unarchive", "delete"}
DeleteTerminal == \A i \in 2..Len(log) :
  ~Reference(SubSeq(log, 1, i - 1)).deleted
AppendOnly == [][SubSeq(log', 1, Len(log)) = log /\ Len(log') <= Len(log)+1]_vars
=============================================================================
