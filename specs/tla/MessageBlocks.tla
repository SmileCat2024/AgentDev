------------------------- MODULE MessageBlocks -------------------------
EXTENDS Naturals, Sequences, FiniteSets
\* One thread, three epochs. Symbols stand for immutable typed bodies.
\* The event history is durable. live is disposable; audit is test-only:
\* it observes the exact request BEFORE any later event or receipt.
VARIABLES log, live, proposal, flight, audit
vars == <<log, live, proposal, flight, audit>>
ABC == <<"A","B","C">>
ADC == <<"A","D","C">>
Plans == {ABC, ADC, <<"C","A">>, <<"A","C">>}
Seed(ids, fresh, sources) == [op |-> "seed", ids |-> ids, fresh |-> fresh, sources |-> sources]
Initial == Seed(ABC, {"A","B","C"}, {})
Epoch(xs) == Cardinality({i \in DOMAIN xs : xs[i].op = "seed"})
Library(xs) == UNION {xs[k].fresh : k \in DOMAIN xs}
\* Replay only the last seed within the selected prefix and its local tail.
\* There is at most one bounded append, either a fresh block E or reusing an
\* omitted historical block B with the same immutable identity.
Replay(xs, n) ==
  LET seeds == {i \in 1..n : xs[i].op = "seed"}
      start == CHOOSE i \in seeds : \A j \in seeds : j <= i
      base == xs[start].ids
      appends == {i \in start..n : xs[i].op = "append"}
  IN IF appends = {} THEN base
     ELSE Append(base, xs[CHOOSE i \in appends : TRUE].add)
Current == Replay(log,Len(log))
Seen(op) == \E k \in DOMAIN log : log[k].op = op
Init ==
  /\ log = <<Initial>> /\ live = ABC /\ proposal = <<>>
  /\ flight = 0 /\ audit = <<>>
Grow(b) ==
  /\ proposal = <<>> /\ ~Seen("append")
  /\ b \in {"B","E"} /\ b \notin {live[i] : i \in DOMAIN live}
  /\ log' = Append(log,[op |-> "append", add |-> b,
                         fresh |-> IF b = "E" THEN {"E"} ELSE {}])
  /\ live' = Append(live,b)
  /\ UNCHANGED <<proposal,flight,audit>>
\* Admission is independent of the model-visible append, including mid-flight.
Admit ==
  /\ ~Seen("input")
  /\ log' = Append(log,[op |-> "input", fresh |-> {}])
  /\ UNCHANGED <<live,proposal,flight,audit>>
Prepare(ids) ==
  /\ proposal = <<>> /\ flight = 0 /\ Epoch(log) < 3
  /\ ids \in (IF Epoch(log) = 1 THEN Plans ELSE {ABC, <<"B","C">>})
  /\ proposal' = ids
  /\ UNCHANGED <<log,live,flight,audit>>
Cancel ==
  /\ proposal # <<>> /\ proposal' = <<>>
  /\ UNCHANGED <<log,live,flight,audit>>
PublishedIds == proposal
Publish ==
  /\ proposal # <<>>
  /\ LET folded == PublishedIds = ADC
         fresh == IF folded THEN {"D"} ELSE {}
         parents == IF folded THEN {"B"} ELSE {}
     IN log' = Append(log,Seed(PublishedIds,fresh,parents))
  /\ live' = PublishedIds /\ proposal' = <<>>
  /\ UNCHANGED <<flight,audit>>
Send ==
  /\ proposal = <<>> /\ flight = 0 /\ audit = <<>>
  /\ flight' = Len(log) /\ audit' = <<Epoch(log),live>>
  /\ UNCHANGED <<log,live,proposal>>
Finish ==
  /\ flight # 0
  /\ log' = Append(log,[op |-> "decision", fresh |-> {}, at |-> flight])
  /\ flight' = 0
  /\ UNCHANGED <<live,proposal,audit>>
\* Reopen with no cache. Unpublished work can be abandoned; a successful
\* decision is never inferred from an interrupted request.
Restart ==
  /\ live' = Current /\ flight' = 0 /\ proposal' = <<>>
  /\ UNCHANGED <<log,audit>>
Next ==
  \/ (\E b \in {"B","E"} : Grow(b))
  \/ Admit \/ Cancel \/ Publish \/ Send \/ Finish \/ Restart
  \/ (\E ids \in Plans \cup {<<"B","C">>} : Prepare(ids))
StableIdentity ==
  \A i \in DOMAIN log : log[i].fresh \cap Library(SubSeq(log,1,i-1)) = {}
OriginAcyclic ==
  \A i \in DOMAIN log : log[i].op = "seed" =>
    /\ log[i].sources \subseteq Library(SubSeq(log,1,i-1))
    /\ ("D" \in log[i].fresh => log[i].sources = {"B"})
    /\ \A k \in DOMAIN log[i].ids : log[i].ids[k] \in Library(SubSeq(log,1,i))
NoDuplicateSessionBlocks ==
  \A i, j \in DOMAIN live : live[i] = live[j] => i = j
ReplayExact == live = Current
Historical(n) == Replay(log,n)
DecisionReconstructible ==
  \A i \in DOMAIN log : log[i].op = "decision" =>
    LET n == log[i].at IN
      /\ n \in 1..(i-1)
      /\ <<Epoch(SubSeq(log,1,n)),Historical(n)>> = audit
\* The observed call, not the eventual receipt, fixes the cut even when
\* an intervening input is invisible to both arrangements.
RequestCut == [][(flight # 0 /\ ~Seen("decision") /\ Len(log') > Len(log)
                   /\ log'[Len(log')].op = "decision") => log'[Len(log')].at = flight]_vars
Arrangement == [][
  /\ SubSeq(log',1,Len(log)) = log
  /\ IF Epoch(log') = Epoch(log)
     THEN IF Seen("append") = (Seen("append"))'
          THEN live' = live
          ELSE LET k == CHOOSE k \in 1..Len(log') : log'[k].op = "append"
               IN live' = Append(live,log'[k].add)
     ELSE /\ proposal # <<>> /\ live' = proposal
          /\ log'[Len(log')].ids = proposal /\ proposal' = <<>>
]_vars
=============================================================================
