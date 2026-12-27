----------------------------- MODULE ToolOutcome -----------------------------
EXTENDS Naturals
CONSTANT Calls
\* effects is an external witness, not a recovery input. Only the provider
\* can turn an unknown into evidence via Reconcile.
VARIABLES status, effects, results, delivered
vars == <<status, effects, results, delivered>>
States == {"idle", "started", "unknown", "absent", "stored", "delivered"}

Init ==
  /\ status = [c \in Calls |-> "idle"] /\ effects = [c \in Calls |-> 0]
  /\ results = {} /\ delivered = {}

Start(c) ==
  /\ status[c] = "idle"
  /\ status' = [status EXCEPT ![c] = "started"]
  /\ UNCHANGED <<effects, results, delivered>>

Effect(c) ==
  /\ status[c] = "started" /\ effects[c] = 0
  /\ effects' = [effects EXCEPT ![c] = @ + 1]
  /\ UNCHANGED <<status, results, delivered>>

Persist(c) ==
  /\ status[c] = "started" /\ effects[c] = 1
  /\ status' = [status EXCEPT ![c] = "stored"]
  /\ results' = results \cup {c}
  /\ UNCHANGED <<effects, delivered>>

Crash ==
  /\ \E c \in Calls : status[c] = "started"
  /\ status' = [c \in Calls |-> IF status[c] = "started" THEN "unknown" ELSE status[c]]
  /\ UNCHANGED <<effects, results, delivered>>

Reconcile(c) ==
  /\ status[c] = "unknown"
  /\ status' = [status EXCEPT ![c] = IF effects[c] = 1 THEN "stored" ELSE "absent"]
  /\ results' = IF effects[c] = 1 THEN results \cup {c} ELSE results
  /\ UNCHANGED <<effects, delivered>>

Deliver(c) ==
  /\ status[c] = "stored"
  /\ status' = [status EXCEPT ![c] = "delivered"]
  /\ delivered' = delivered \cup {c}
  /\ UNCHANGED <<effects, results>>

Next ==
  \/ \E c \in Calls : Start(c) \/ Effect(c) \/ Persist(c) \/ Reconcile(c) \/ Deliver(c)
  \/ Crash
  \/ /\ \A c \in Calls : status[c] \in {"absent", "delivered", "unknown"}
     /\ UNCHANGED vars

TypeOK == status \in [Calls -> States] /\ effects \in [Calls -> Nat]
NoSilentRepeat == \A c \in Calls : effects[c] <= 1
Evidence ==
  /\ results = {c \in Calls : status[c] \in {"stored", "delivered"}}
  /\ delivered = {c \in Calls : status[c] = "delivered"}
  /\ \A c \in results : effects[c] = 1
  /\ \A c \in Calls : status[c] \in {"absent", "idle"} => effects[c] = 0

OutcomeBoundary == [][
  /\ results \subseteq results' /\ delivered \subseteq delivered'
  /\ delivered' \ delivered \subseteq results
  /\ \A c \in Calls :
       /\ effects[c]' >= effects[c]
       /\ (status[c] = "unknown" =>
            /\ effects[c]' = effects[c]
            /\ status'[c] \in {"unknown", "stored", "absent"})
       /\ (status[c] = "started" => status'[c] \in {"started", "unknown", "stored"})
]_vars
=============================================================================
