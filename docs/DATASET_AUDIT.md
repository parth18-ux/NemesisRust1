# Dataset audit: synthetic against real

Every dataset used in the project, whether its labels come from real events, and the closest real equivalent that is
publicly available. Results are in `research/out/`; the comparison of real and synthetic training data is
`research/real_vs_synthetic.py` (results in `research/out/real_vs_synthetic.json`).

The registry of every dataset is [payment_baseline.json](../research/out/payment_baseline.json): source, licence, recorded
hashes, split, when the label is known, and which parts were already read. `research/check_splits.py` uses it to reject a
split that leaks or reuses a test part ([RETRAINING.md](RETRAINING.md)).

## The constraint

Banks do not publish labelled transfer data: suspicious activity reports are confidential by law, and payment records
are personal data. No public dataset has real bank-to-bank transfers with real laundering or mule labels. Every public
AML transfer set is simulated. Real labels exist for card payments (e-commerce and in-store), crypto transactions, loans
and logins. The project therefore uses real data wherever a real equivalent exists, and keeps synthetic data only for
bank-transfer laundering, where none exists.

## Synthetic datasets and their closest real equivalents

| Synthetic dataset | What it simulates | Closest real equivalent | Real labels? | Status |
|---|---|---|---|---|
| IBM AMLworld HI/LI Small, Medium, Large | Bank transfers with laundering typologies | None public. Berka (real Czech bank transfers, no laundering labels); Elliptic (real Bitcoin, illicit labels) | No real equivalent | Kept: the served models are trained on it; flagged as synthetic everywhere |
| SAML-D (Oztas et al.) | UK bank transfers, 28 typologies | As above | No | Kept as a second generator for transfer tests |
| AMLgentex (Ostman et al.) | Swedish instant payments | As above | No | Kept as a third generator |
| PaySim | Mobile money (an African operator's logs, simulated) | None public for mobile money fraud | No | Kept for wallet coverage; balances dropped (label shortcut) |
| BankSim | Spanish card payments (from real aggregates) | **IEEE-CIS** (real card-not-present payments, Vesta), **ULB** (real European card payments) | Yes | **Replaced as the card benchmark by IEEE-CIS**; kept in the hybrid arm |
| Sparkov | US card payments | **IEEE-CIS**, **ULB** | Yes | Same |
| IBM TabFormer | US card payments | **IEEE-CIS**, **ULB** | Yes | Same |
| Feedzai BAF | Account-opening applications (from real data, privacy-preserving) | None public with real labels | No | Kept for the onboarding model |
| RBA logins (Wiefling et al.) | Logins, generated from real login statistics | None public with real takeover labels | Partly | Kept for account-takeover tests |

## Real-label datasets used

| Dataset | Domain | Size | Positives | Used for |
|---|---|---|---|---|
| IEEE-CIS (Vesta) | Card-not-present payments | 590,540 payments | 20,663 fraud | Real card benchmark through the engine features; unified training; real-vs-synthetic comparison |
| ULB (Dal Pozzolo et al.) | European card payments | 284,807 | 492 | Real card check (PCA features, no account ids, so not through the engine) |
| Elliptic and Elliptic++ | Bitcoin transactions and wallets | 46,564 labelled transactions; 367,472 wallet rows | 4,545 illicit transactions; 28,601 illicit wallet rows | Real crypto, graph features |
| BitcoinHeist (UCI 526) | Bitcoin addresses per day | 2,916,697 address-days | 41,413 ransomware | Real crypto ransomware, time split |
| Ethereum flagged addresses | Ethereum accounts | 9,816 addresses | 2,179 flagged | Real crypto accounts; collection artefact measured (see report) |
| DGraph-Fin | Loan platform user graph | 3.7M users | real default-fraud labels | Real credit graph |
| Berka (PKDD99) | Real Czech bank, transactions and loans | 1.06M transactions | 76 bad loans | Real bank behaviour (loan default, not fraud) |
| UCI SMS spam, Hinglish scam messages | Text messages | thousands | real spam and scams | Message screen |

"Card-not-present" for IEEE-CIS is a published description: the
[Fraud Dataset Benchmark paper](https://arxiv.org/html/2208.14417v3) calls it a card-not-present transaction fraud dataset provided by Vesta
Corporation (checked 27 December 2026). The Kaggle page itself was not readable, so the statement is not confirmed there.

## How real and synthetic are compared (controlled)

Same engine features (29, no format or currency code), same learner and settings, each dataset split by time 60/20/20,
and three arms: trained on real only (IEEE-CIS), on synthetic only (Sparkov, BankSim, TabFormer), and on both (hybrid).
The arm is chosen on IEEE-CIS validation before the test part is read; the hybrid wins only if it costs at most 0.01
validation PR-AUC on the real data and generalises better to the synthetic sets. Test metrics: PR-AUC, ROC-AUC, and
precision, recall, F1 and false-positive rate at each set's validation F1 threshold, plus an unseen-payer test on IEEE-CIS.

## Real card fraud and synthetic bank laundering: how the results fit together

IEEE-CIS is the only real payment set that goes through the engine. The bank-transfer sets are simulated. The two answer
different questions, so their numbers must not be averaged or compared as if they were one test.

| Model, scored on the test part | HI-Small (synthetic bank laundering) PR-AUC / ROC-AUC | IEEE-CIS (real card fraud) PR-AUC / ROC-AUC | Source |
|---|---|---|---|
| Served cascade, trained on synthetic bank data | 0.7094 / 0.983 | 0.0285 / 0.4333 | `unified_train.json` |
| Pooled model, all 13 datasets, 29 features | 0.7315 / 0.9906 | 0.0556 / 0.5981 | `unified_train.json` |
| Pooled recipe with 13 more indicators, trained without the tested dataset | 0.7244 / 0.9905 | 0.0356 / 0.435 | `unified_train.json` |
| Same 29 features, trained on IEEE-CIS only | not measured | 0.1003 / 0.7376 | `real_vs_synthetic.json` |
| Same 29 features, trained on synthetic cards only | not measured | 0.0394 / 0.5141 | `real_vs_synthetic.json` |
| IEEE-CIS's own transaction columns, not the engine features | not applicable | 0.4932 / 0.8914 | `other_ieee.json` |

- The high bank-transfer scores show that the model learns the simulator's laundering. They do not show that it finds real fraud.
  Leaving out HI-Small still leaves its five sibling AMLworld sets in training, so that row is not a new generator either.
- On real card fraud the served cascade ranks worse than chance (ROC-AUC below 0.5). It must not be used for card payments.
- Training on real cards helps, but the engine features stay far below the dataset's own columns. IEEE-CIS has no account ids:
  the converter builds payer and payee proxies (`research/card_convert.py`), so the account history features are weak there.
- The base rates differ: 4,064 of 118,108 test payments are fraud in IEEE-CIS, 1,797 of 1,015,669 are laundering in HI-Small.
  PR-AUC depends on this rate, so compare models inside one column only.
- Card fraud and laundering are different events. The weak card result does not prove that the model fails on real bank laundering,
  and no public data can show that it works. Only a bank's own labelled data can.

## What this cannot fix

The served transfer model still learns from synthetic laundering, because nothing real exists for it in public. The
honest next step is a shadow pilot on a bank's own labelled data (`docs/PILOT.md`).
