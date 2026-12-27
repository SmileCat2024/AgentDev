-------------------------- MODULE ThreadOwnedPersistence --------------------------
EXTENDS Naturals
\* Joint slice: two lanes, one fresh successor, one input and one recovery
\* per lane. A branch may reuse immutable content, never live references.
CONSTANT MaxGeneration
Threads == {"root", "branch"}
VARIABLES active, work, actor
vars == <<active, work, actor>>

Initial(t) == [id |-> t, head |-> 0, generation |-> 1, phase |-> "open",
               authority |-> {<<t, 1>>}, inbox |-> {}, consumed |-> {},
               version |-> <<t, 0>>]
Init ==
  /\ active = {"root"} /\ actor = "root"
  /\ work = [t \in Threads |-> Initial(t)]

Fork ==
  /\ active = {"root"} /\ work["root"].phase = "open"
  /\ actor' = "branch" /\ active' = Threads
  /\ work' = [work EXCEPT !["branch"] = Initial("branch")]

Put(t, v) == work' = [work EXCEPT ![t] = v]

Local(t, w) ==
  \/ /\ w.phase = "open" /\ w.head = 0
     /\ Put(t, [w EXCEPT !.phase = "preparing"])
  \/ /\ w.phase = "preparing" /\ Put(t, [w EXCEPT !.phase = "ready"])
  \/ /\ w.phase \in {"preparing", "ready"} /\ Put(t, [w EXCEPT !.phase = "open"])
  \/ /\ w.phase = "ready"
     /\ Put(t, [w EXCEPT !.phase = "open", !.head = 1, !.version = <<t, 1>>])
  \/ /\ w.phase # "down" /\ w.generation < MaxGeneration
     /\ Put(t, [w EXCEPT !.phase = "down", !.authority = {}])
  \/ /\ w.phase = "down" /\ w.generation < MaxGeneration
     /\ Put(t, [w EXCEPT !.phase = "open", !.generation = @ + 1,
                       !.authority = {<<t, w.generation+1>>}])
  \/ /\ w.inbox = {} /\ w.consumed = {}
     /\ Put(t, [w EXCEPT !.inbox = {t}])
  \/ /\ w.phase = "open" /\ w.inbox = {t}
     /\ Put(t, [w EXCEPT !.inbox = {}, !.consumed = {t}])

Step(t) == actor' = t /\ active' = active /\ Local(t, work[t])
Finished == active = Threads /\ \A t \in active :
  work[t].head = 1 /\ work[t].generation = MaxGeneration /\ work[t].consumed = {t}
Next == Fork \/ (\E t \in active : Step(t)) \/ (Finished /\ UNCHANGED vars)

TypeOK ==
  /\ active \subseteq Threads /\ actor \in active /\ "root" \in active
  /\ \A t \in active :
       /\ work[t].generation \in 1..MaxGeneration /\ work[t].head \in 0..1
       /\ work[t].phase \in {"open", "preparing", "ready", "down"}

Ownership == \A t \in active :
  LET w == work[t] IN
    /\ w.id = t /\ w.version = <<t, w.head>>
    /\ w.authority = (IF w.phase = "down" THEN {} ELSE {<<t, w.generation>>})
    /\ w.inbox \cup w.consumed \subseteq {t} /\ w.inbox \cap w.consumed = {}

Isolation == [][\A u \in active \ {actor'} : work'[u] = work[u]]_vars
Lifecycle == [][\A t \in active :
  LET a == work[t] b == work'[t] IN
    /\ (a.head # b.head => a.phase = "ready" /\ b.phase = "open" /\ a.head = 0)
    /\ b.generation = (IF a.phase = "down" /\ b.phase = "open"
                        THEN a.generation + 1 ELSE a.generation)
    /\ a.inbox \cup a.consumed \subseteq b.inbox \cup b.consumed
    /\ a.consumed \subseteq b.consumed
    /\ (a.consumed # b.consumed => a.phase = "open" /\ a.inbox = {t})]_vars
=============================================================================
