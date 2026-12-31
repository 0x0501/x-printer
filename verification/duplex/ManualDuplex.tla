------------------------- MODULE ManualDuplex -------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT Limit
VARIABLES state, side, attempt, generation, packet, receipts, reloads, sent, following
vars == <<state, side, attempt, generation, packet, receipts, reloads, sent, following>>

\* The selected PDF has three pages. Each copy uses two sheets.
\* 0 is a blank back. Passes are pre-expanded and sent in simplex mode.
Front == <<1,3,1,3>>
Back == <<0,2,0,2>>
Terminal == {"completed", "cancelled", "failed"}
Init == /\ state = "queued" /\ side = "front" /\ attempt = 0 /\ generation = 0
        /\ packet = <<>> /\ receipts = {} /\ reloads = 0 /\ sent = <<>> /\ following = FALSE

\* queue.claim under the device lock and the job row lock
Claim == /\ state = "queued" /\ attempt < Limit
         /\ state' = "leased" /\ attempt' = attempt + 1
         /\ packet' = <<IF side = "back" THEN Back ELSE Front, FALSE, 1>>
         /\ UNCHANGED <<side, generation, receipts, reloads, sent, following>>

Approve == /\ state = "leased" /\ state' = "printing"
           /\ UNCHANGED <<side, attempt, generation, packet, receipts, reloads, sent, following>>

\* store.submitting reserves this execution before StartDoc.
Reserved == generation \in {sent[i] : i \in DOMAIN sent}
Handoff == /\ state = "printing" /\ ~Reserved /\ sent' = Append(sent, generation)
           /\ UNCHANGED <<state, side, attempt, generation, packet, receipts, reloads, following>>

\* Blocked or definitely unsubmitted. A possible handoff instead needs review.
Retry == /\ state \in {"leased","printing"} /\ ~Reserved
         /\ state' = "queued" /\ packet' = <<>>
         /\ UNCHANGED <<side, attempt, generation, receipts, reloads, sent, following>>
Uncertain == /\ state \in {"leased","printing"} /\ state' = "review"
             /\ UNCHANGED <<side, attempt, generation, packet, receipts, reloads, sent, following>>

\* Matching device completion (including late receipt in review) or explicit mark_printed.
PassDone == /\ state' = IF side = "front" THEN "awaiting_reload" ELSE "completed"
            /\ receipts' = receipts \cup {side} /\ packet' = <<>>
            /\ UNCHANGED <<side, attempt, generation, reloads, sent, following>>
Receipt == /\ state \in {"printing","review"} /\ Reserved /\ PassDone
MarkPrinted == /\ state = "review" /\ PassDone

\* confirmReload and applyDecision lock and recheck the observed attempt.
\* Wrong owner, stale lease/attempt, restart and dismissal leave state unchanged.
Decide == /\ state' = "queued" /\ generation' = generation + 1 /\ packet' = <<>>
          /\ UNCHANGED <<attempt, receipts, sent, following>>
Reload == /\ state = "awaiting_reload" /\ side' = "back"
          /\ reloads' = reloads + 1 /\ Decide
Requeue == /\ state = "review" /\ Decide /\ UNCHANGED <<side, reloads>>
EndJob == /\ state \in {"queued","leased","awaiting_reload","review","printing"}
          /\ state' = IF state = "printing" THEN "failed" ELSE "cancelled"
          /\ packet' = <<>>
          /\ UNCHANGED <<side, attempt, generation, receipts, reloads, sent, following>>
OtherClaim == /\ state \notin {"queued","leased","printing","review","awaiting_reload"}
              /\ ~following /\ following' = TRUE
              /\ UNCHANGED <<state, side, attempt, generation, packet, receipts, reloads, sent>>
Stop == /\ (state \in Terminal \/ (state = "queued" /\ attempt = Limit)) /\ UNCHANGED vars

Next == Claim \/ Approve \/ Handoff \/ Retry \/ Uncertain \/ Receipt \/ MarkPrinted
        \/ Reload \/ Requeue \/ EndJob \/ OtherClaim \/ Stop

OneReload == /\ reloads <= 1 /\ (side = "back" <=> reloads = 1)
             /\ (reloads = 1 => "front" \in receipts)
FrontBarrier == state = "awaiting_reload" =>
                 /\ receipts = {"front"} /\ side = "front" /\ reloads = 0 /\ packet = <<>>
NoEarlyCompletion == state = "completed" => (receipts = {"front","back"} /\ reloads = 1)
PrinterReserved == following => state \in Terminal
SingleHandoff == Cardinality({sent[i] : i \in DOMAIN sent}) = Len(sent)
CorrectPayload == IF state \in {"leased","printing","review"}
                  THEN /\ packet[2] = FALSE /\ packet[3] = 1
                       /\ packet[1] = IF reloads = 0 THEN <<1,3,1,3>> ELSE <<0,2,0,2>>
                  ELSE packet = <<>>
=============================================================================
