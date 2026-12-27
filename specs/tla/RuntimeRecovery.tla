---------------------------- MODULE RuntimeRecovery ----------------------------
EXTENDS Naturals
CONSTANT MaxGeneration
VARIABLES thread, head, generation, phase, authority, pending, receipt
vars == <<thread, head, generation, phase, authority, pending, receipt>>

Init ==
  /\ thread = "t0" /\ head = "s0" /\ generation = 1
  /\ phase = "running" /\ authority = {1}
  /\ pending = 0 /\ receipt = "none"

Stop(reason) ==
  /\ phase = "running" /\ generation < MaxGeneration
  /\ phase' = reason /\ authority' = {}
  /\ UNCHANGED <<thread, head, generation, pending, receipt>>

Restart ==
  /\ phase # "running" /\ generation < MaxGeneration
  /\ phase' = "running" /\ generation' = generation + 1
  /\ authority' = {generation'}
  /\ UNCHANGED <<thread, head, pending, receipt>>

Send ==
  /\ phase = "running" /\ pending = 0
  /\ pending' = generation /\ receipt' = "none"
  /\ UNCHANGED <<thread, head, generation, phase, authority>>

Receive ==
  /\ pending # 0
  /\ receipt' = IF pending \in authority THEN "accepted" ELSE "rejected"
  /\ pending' = 0
  /\ UNCHANGED <<thread, head, generation, phase, authority>>

Next == Stop("crashed") \/ Stop("stopped") \/ Restart \/ Send \/ Receive

TypeOK ==
  /\ phase \in {"running", "crashed", "stopped"}
  /\ generation \in 1..MaxGeneration /\ pending \in 0..generation
  /\ receipt \in {"none", "accepted", "rejected"}

SingleAuthority == authority = (IF phase = "running" THEN {generation} ELSE {})

RecoveryBoundary == [][
  /\ UNCHANGED <<thread, head>>
  /\ generation' = (IF phase # "running" /\ phase' = "running"
                    THEN generation + 1 ELSE generation)
  /\ (phase' # phase => pending' = pending)
]_vars

Fence == [][(pending # 0 /\ pending' = 0) =>
  receipt' = (IF phase = "running" /\ pending = generation
              THEN "accepted" ELSE "rejected")]_vars
=============================================================================
