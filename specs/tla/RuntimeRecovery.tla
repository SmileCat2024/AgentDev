---------------------------- MODULE RuntimeRecovery ----------------------------
EXTENDS Naturals
CONSTANT MaxGeneration
VARIABLES thread, head, generation, phase, authority, pending, receipt,
          archived, deleted
vars == <<thread, head, generation, phase, authority, pending, receipt,
          archived, deleted>>

Init ==
  /\ thread = "t0" /\ head = "s0" /\ generation = 1
  /\ phase = "running" /\ authority = {1}
  /\ pending = 0 /\ receipt = "none"
  /\ archived = FALSE /\ deleted = FALSE

Stop(reason) ==
  /\ phase = "running" /\ ~archived /\ ~deleted /\ generation < MaxGeneration
  /\ phase' = reason /\ authority' = {}
  /\ UNCHANGED <<thread, head, generation, pending, receipt, archived, deleted>>

Archive ==
  /\ phase = "running" /\ ~archived /\ ~deleted
  /\ phase' = "stopped" /\ archived' = TRUE /\ authority' = {}
  /\ UNCHANGED <<thread, head, generation, pending, receipt, deleted>>

Unarchive ==
  /\ archived /\ ~deleted /\ phase # "running"
  /\ archived' = FALSE /\ phase' = "stopped" /\ authority' = {}
  /\ UNCHANGED <<thread, head, generation, pending, receipt, deleted>>

Delete ==
  /\ archived /\ ~deleted /\ phase = "stopped"
  /\ deleted' = TRUE /\ authority' = {}
  /\ UNCHANGED <<thread, head, generation, phase, pending, receipt, archived>>

Restart ==
  /\ phase # "running" /\ ~archived /\ ~deleted /\ generation < MaxGeneration
  /\ phase' = "running" /\ generation' = generation + 1
  /\ authority' = {generation'}
  /\ UNCHANGED <<thread, head, pending, receipt, archived, deleted>>

Send ==
  /\ phase = "running" /\ ~archived /\ ~deleted /\ pending = 0
  /\ pending' = generation /\ receipt' = "none"
  /\ UNCHANGED <<thread, head, generation, phase, authority, archived, deleted>>

Receive ==
  /\ pending # 0 /\ ~archived /\ ~deleted
  /\ receipt' = IF pending \in authority THEN "accepted" ELSE "rejected"
  /\ pending' = 0
  /\ UNCHANGED <<thread, head, generation, phase, authority, archived, deleted>>

Next == Stop("crashed") \/ Stop("stopped") \/ Archive \/ Unarchive \/ Delete
        \/ Restart \/ Send \/ Receive
        \/ (deleted /\ UNCHANGED vars)
        \/ (phase # "running" /\ ~archived /\ generation = MaxGeneration
            /\ UNCHANGED vars)

TypeOK ==
  /\ phase \in {"running", "crashed", "stopped"}
  /\ generation \in 1..MaxGeneration /\ pending \in 0..generation
  /\ receipt \in {"none", "accepted", "rejected"}
  /\ archived \in BOOLEAN /\ deleted \in BOOLEAN
  /\ deleted => archived

SingleAuthority == authority = (
  IF phase = "running" /\ ~archived /\ ~deleted THEN {generation} ELSE {})

RecoveryBoundary == [][
  /\ UNCHANGED <<thread, head>>
  /\ generation' = (IF phase # "running" /\ phase' = "running"
                    THEN generation + 1 ELSE generation)
  /\ (phase' # phase => pending' = pending)
]_vars

UnarchiveBoundary == [][
  archived /\ ~archived' =>
    generation' = generation /\ phase' = "stopped" /\ authority' = {}
]_vars

DeleteTerminal == [][deleted => UNCHANGED vars]_vars

Fence == [][(pending # 0 /\ pending' = 0) =>
  receipt' = (IF phase = "running" /\ pending = generation
              THEN "accepted" ELSE "rejected")]_vars
=============================================================================
