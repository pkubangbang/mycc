---- MODULE Tiny2 ----
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT Names
VARIABLE a, b
vars == <<a, b>>
Init == a = 0 /\ b = FALSE
A == /\ a' = a + 1 /\ b' = b \/ (a > 0) /\ UNCHANGED <<a>>
Spec == Init /\ [][A]_vars
====
