# Third-party notices

Files in this repository that come from another project. Cargo and npm packages are not listed here. CI checks their licences and
writes a list (SBOM) of the Cargo ones.

| What | Licence |
|---|---|
| Cytoscape.js, `service/static/assets/vendor/cytoscape.esm.min.js` | MIT: [cytoscape.LICENSE.txt](service/static/assets/vendor/cytoscape.LICENSE.txt) |
| Fonts in `service/static/assets/fonts/` | SIL Open Font License: [OFL.txt](service/static/assets/fonts/OFL.txt) |
| PRAMAAN, the account-takeover check | MIT: below |

## Data

Files made from data of others, and the licence of that data as its publisher states it. The registry of every data set used, with the page read and the
date, is `research/out/payment_baseline.json`.

| Data | Used in | Licence |
|---|---|---|
| IBM AMLworld (Altman et al., "Realistic Synthetic Financial Transactions for Anti-Money Laundering Models", NeurIPS 2023) | `service/models/demo_stream.csv.gz` holds a sample of its HI-Small payments and is shared under the same licence; the payment models learned from it | [CDLA-Sharing-1.0](https://cdla.dev/sharing-1-0/) |
| KeyRecs (Dias, Vitorino, Maia, Sousa and Praca, 2023, https://zenodo.org/records/7886743) | `service/models/typing_verifier.json` learned from it | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| SMS Spam Collection (Almeida and Gomez Hidalgo, 2011, UCI Machine Learning Repository, https://doi.org/10.24432/C5CC84) | `service/models/message_model.json` learned from it | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| PaySim (Lopez-Rojas, Elmir and Axelsson, 2016) | `service/models/hardening_xgb.json` learned from it, with others | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| Feedzai Bank Account Fraud (Jesus et al., NeurIPS 2022) | `service/models/l0_onboarding_lgbm.json` learned from it; `service/models/sample_applications.json` holds two of its made-up applications | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) |
| AMLgentex (MIT), Sparkov (CC0), IBM TabFormer (Apache-2.0) | `service/models/hardening_xgb.json` learned from them, with others | as named; TabFormer's is the licence of its repository, the data has no statement of its own |

**Not for commercial use.** Three served models learned from data whose licence forbids commercial use or is not confirmed, and must be replaced or switched off before RuseTect is
sold: `service/models/hardening_xgb.json` (SAML-D and BankSim are CC BY-NC-SA 4.0; the rules of IEEE-CIS are not confirmed), `service/models/auth_xgb.json` (HMOG, non-commercial
research only) and `service/models/l0_onboarding_lgbm.json` with its two sample applications (Feedzai Bank Account Fraud, CC BY-NC-SA 4.0). See `docs/decision.md` 8bc.

## PRAMAAN

The account-takeover check is a Rust port of PRAMAAN (github.com/abhinavtop1G/PayPal_AI_Hackathon_Pramaan) by Team
CaffeineEaters: Abhinav Saini, Vyom Khanna, Sanyam Ahuja and Parth Sharma. What comes from it:

- `crates/rusetect/src/account_takeover.rs`, ported from `ml/auth/{features,state,geo,model,policy,engine}.py`;
- `service/models/auth_xgb.json` and `service/models/auth_config.json`, exported from its trained model.

PRAMAAN is under the MIT licence:

> Copyright (c) Team CaffeineEaters
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
> files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
> modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software
> is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
> OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
> LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
> IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
