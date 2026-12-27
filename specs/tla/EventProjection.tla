--------------------------- MODULE EventProjection ---------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT MaxLogLen
VARIABLES log, cursor, projection
vars == <<log, cursor, projection>>
Heads == {"s1", "s2"}
Events == Heads \cup {"create", "input", "consume", "archive"}
Empty == [head |-> "none", pending |-> 0, archived |-> FALSE]

Apply(e, p) ==
  CASE e = "create" -> [p EXCEPT !.head = "s0"]
    [] e \in Heads -> [p EXCEPT !.head = e]
    [] e = "input" -> [p EXCEPT !.pending = @ + 1]
    [] e = "consume" -> [p EXCEPT !.pending = @ - 1]
    [] e = "archive" -> [p EXCEPT !.archived = TRUE]

\* Independent prefix oracle: latest head by position, balance by counts.
Positions(xs, kind) == {i \in DOMAIN xs : xs[i] = kind}
Reference(xs) ==
  LET changes == {i \in DOMAIN xs : xs[i] \in Heads}
      latest == CHOOSE i \in changes : \A j \in changes : j <= i
  IN [head |-> IF Len(xs) = 0 THEN "none" ELSE IF changes = {} THEN "s0" ELSE xs[latest],
      pending |-> Cardinality(Positions(xs, "input")) - Cardinality(Positions(xs, "consume")),
      archived |-> Positions(xs, "archive") # {}]

RECURSIVE Replay(_)
Replay(xs) == IF Len(xs) = 0 THEN Empty
              ELSE Apply(xs[Len(xs)], Replay(SubSeq(xs, 1, Len(xs)-1)))

Init == log = <<>> /\ cursor = 0 /\ projection = Empty

Commit(e) ==
  /\ Len(log) < MaxLogLen
  /\ IF log = <<>> THEN e = "create"
     ELSE /\ e # "create" /\ ~Reference(log).archived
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
  /\ projection.pending \in Nat /\ projection.archived \in BOOLEAN
PrefixEquivalent == projection = Reference(SubSeq(log, 1, cursor))
AppendOnly == [][SubSeq(log', 1, Len(log)) = log /\ Len(log') <= Len(log)+1]_vars
=============================================================================
