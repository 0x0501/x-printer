---------------------------- MODULE SheetPlan ----------------------------
EXTENDS Naturals, Sequences
VARIABLES source, subset, copies, order, phase, pages, front, back
vars == <<source, subset, copies, order, phase, pages, front, back>>
options == <<source, subset, copies, order>>
\* Use original one-based page identities after merging files and sorting the range.
Init == /\ source \in {SubSeq(r, 1, n) :
             r \in {<<1,2,3,4,5,6>>, <<2,3,5,6,8,11>>}, n \in 1..6}
        /\ subset \in {"odd","even","all"} /\ copies \in 1..2
        /\ order \in {"same","reverse"} /\ phase = "input"
        /\ pages = <<>> /\ front = <<>> /\ back = <<>>

Select == /\ phase = "input"
          /\ pages' = SelectSeq(source, LAMBDA p: subset = "all" \/ p % 2 = (IF subset = "odd" THEN 1 ELSE 0))
          /\ phase' = CASE Len(pages') = 0 -> "empty"
                        [] Len(pages') = 1 -> "single"
                        [] OTHER -> "selected"
          /\ UNCHANGED <<options, front, back>>

PerCopy == (Len(pages) + 1) \div 2
Sheets == PerCopy * copies
Position(i) == 2 * ((i-1) % PerCopy) + 1
Split == /\ phase = "selected"
         /\ front' = [i \in 1..Sheets |-> pages[Position(i)]]
         /\ back' = [i \in 1..Sheets |->
               LET page == Position(IF order = "same" THEN i ELSE Sheets+1-i) + 1
               IN IF page > Len(pages) THEN 0 ELSE pages[page]]
         /\ phase' = "ready" /\ UNCHANGED <<options, pages>>
Done == /\ phase \in {"empty","single","ready"} /\ UNCHANGED vars
Next == Select \/ Split \/ Done

\* Check membership independently of the sequence selection and ordering.
Values(s) == {s[i] : i \in DOMAIN s}
CorrectSelection == phase # "input" =>
    /\ Values(pages) = {p \in Values(source) :
        subset = "all" \/ (subset = "odd" /\ p % 2 = 1) \/ (subset = "even" /\ p % 2 = 0)}
    /\ \A i,j \in DOMAIN pages : i < j => pages[i] < pages[j]
NoSpuriousReload == phase \in {"empty","single"} => (Len(pages) <= 1 /\ front = <<>> /\ back = <<>>)
\* Restore physical sheet order. Check every source position and the unused back of each odd copy.
BackAt(i) == IF order = "reverse" THEN back[Len(back)+1-i] ELSE back[i]
Paired == phase = "ready" =>
   /\ Len(pages) > 1 /\ Len(front) = Sheets /\ Len(back) = Sheets
   /\ \A c \in 0..(copies-1) :
       /\ \A p \in DOMAIN pages :
           LET sheet == c*PerCopy + (p+1) \div 2
           IN pages[p] = IF p % 2 = 1 THEN front[sheet] ELSE BackAt(sheet)
       /\ (Len(pages) % 2 = 1 => BackAt((c+1)*PerCopy) = 0)
=============================================================================
