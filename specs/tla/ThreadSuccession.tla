---------------------------- MODULE ThreadSuccession ----------------------------
EXTENDS Naturals
CONSTANTS Sessions, Inputs
VARIABLES thread, generation, head, writers, history, phase, candidate,
          accepted, inbox, consumed
vars == <<thread, generation, head, writers, history, phase, candidate,
          accepted, inbox, consumed>>

Init ==
  /\ thread = "t0" /\ generation = 1
  /\ head = "s0" /\ writers = {head} /\ history = {}
  /\ phase = "open" /\ candidate = "none"
  /\ accepted = {} /\ inbox = {} /\ consumed = {}

Admit(i) ==
  /\ i \notin accepted
  /\ accepted' = accepted \cup {i}
  /\ inbox' = inbox \cup {i}
  /\ UNCHANGED <<head, writers, history, phase, candidate, consumed>>

Begin(s) ==
  /\ phase = "open" /\ s # head /\ s \notin history
  /\ phase' = "preparing" /\ candidate' = s /\ writers' = {}
  /\ UNCHANGED <<head, history, accepted, inbox, consumed>>

Ready ==
  /\ phase = "preparing" /\ phase' = "ready"
  /\ UNCHANGED <<candidate, head, writers, history, accepted, inbox, consumed>>

Abort ==
  /\ phase # "open" /\ phase' = "open" /\ candidate' = "none"
  /\ writers' = {head}
  /\ UNCHANGED <<head, history, accepted, inbox, consumed>>

Commit ==
  /\ phase = "ready"
  /\ head' = candidate /\ writers' = {candidate}
  /\ history' = history \cup {head}
  /\ phase' = "open" /\ candidate' = "none"
  /\ UNCHANGED <<accepted, inbox, consumed>>

Consume(i) ==
  /\ head \in writers /\ i \in inbox
  /\ inbox' = inbox \ {i} /\ consumed' = consumed \cup {i}
  /\ UNCHANGED <<head, writers, history, phase, candidate, accepted>>

Next ==
  /\ UNCHANGED <<thread, generation>>
  /\ \/ \E i \in Inputs : Admit(i) \/ Consume(i)
     \/ \E s \in Sessions : Begin(s)
     \/ Ready \/ Abort \/ Commit
     \/ /\ history \cup {head} = Sessions /\ consumed = Inputs
        /\ UNCHANGED vars

TypeOK ==
  /\ head \in Sessions /\ history \subseteq Sessions /\ writers \subseteq Sessions
  /\ phase \in {"open", "preparing", "ready"}
  /\ candidate \in Sessions \cup {"none"}
  /\ accepted \subseteq Inputs /\ inbox \subseteq Inputs /\ consumed \subseteq Inputs

SingleHead ==
  /\ head \notin history
  /\ writers = (IF phase = "open" THEN {head} ELSE {})
  /\ IF phase = "open" THEN candidate = "none"
     ELSE candidate \in Sessions \ (history \cup {head})

NoInputLoss == accepted = inbox \cup consumed /\ inbox \cap consumed = {}

CommitBoundary == [][
  /\ UNCHANGED <<thread, generation>>
  /\ IF head' # head
     THEN phase = "ready" /\ head' = candidate /\ phase' = "open"
          /\ history' = history \cup {head}
     ELSE history' = history
  /\ accepted \subseteq accepted' /\ consumed \subseteq consumed'
  /\ (consumed' # consumed => phase = "open" /\ consumed' \ consumed \subseteq inbox)
]_vars
=============================================================================
