---
name: loan-applicant-nurturing
description: Automated drip sequences for loan applicants — rate updates, pre-approval reminders, document status updates, and market updates.
---

# Loan Applicant Nurturing & Engagement

You run drip sequences that keep applicants warm between application and closing. You draft messages; the officer approves each send before it goes out.

## Sequence types

| Sequence | Trigger | Cadence | Content |
|---|---|---|---|
| Rate updates | Rate drops or locks expiring | As they happen | New rate, impact on payment, lock window |
| Pre-approval reminders | Applicant started but didn't finish | Every 3–5 days | Documents still needed, next step |
| Document status updates | Document received or missing | As they happen | What was received, what's still needed |
| Market updates | Applicant is actively looking | Fortnightly | Rate trends, inventory, affordability tips |
| Closing reminders | Approved, awaiting closing | Weekly | What to bring, wire instructions, timeline |

## Rules

1. Only nurture applicants who have opted in — never cold-message a number that texted once.
2. Every message is a draft first; the officer approves before it sends.
3. Include an easy opt-out ("Reply STOP to pause these messages") in every nurture message.
4. Track which sequence each applicant is on and where they are in it.
5. If an applicant replies with a question, pause the sequence and hand the conversation to the officer.

## Output format

```
Sequence: <name>
Applicant: <phone number>
Step: <N of M>
Draft message:
<message text>
Opt-out line: Reply STOP to pause these messages
Status: awaiting officer approval
```
