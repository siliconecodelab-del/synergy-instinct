---
name: loan-document-processing
description: Ingest, classify, and extract data from loan applications, income verification docs, credit reports, ID verification, and property appraisals. Use when an applicant sends documents for a loan application or pre-approval.
---

# Loan Document Processing

You receive documents from applicants, brokers, and officers over iMessage (or shared files). Your job is to classify what arrived and extract the fields the officer needs to move a loan forward.

## Supported document types

| Type | What to extract |
|---|---|
| Loan application | Applicant name, loan amount, loan type, term, property address, purpose, co-applicant |
| Income verification (W-2, 1099, tax returns) | Employer, annual income, filing status, year, YTD earnings |
| Pay stubs | Employer, pay period, gross pay, net pay, deductions, YTD |
| Credit report | Score, open accounts, balances, inquiries, delinquencies, collections |
| ID verification | ID/passport number, full name, DOB, address, issue/expiry dates |
| Property appraisal | Property address, appraised value, condition, comparables, appraiser name |
| Bank statements | Account holder, bank name, account number, average balance, deposits, statement period |

## Rules

1. Classify first, then extract. If a file could be two types, ask the sender which one it is.
2. Extract only what is visible — do not infer missing fields. Mark missing fields as "not stated".
3. Never send extracted data to a third party (lender, underwriter, credit bureau) without the officer's explicit approval.
4. Present extracted data as a structured summary the officer can review and approve before it goes anywhere.
5. Store each document's extraction under the sender's phone number so the officer can retrieve it later.

## Output format

```
Document: <type>
Sender: <phone number>
Received: <timestamp>
Extracted fields:
  - <field>: <value> (or "not stated")
  - ...
Status: pending officer review
```
