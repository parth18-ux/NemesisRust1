# Third-party notices

Files in this repository that come from another project. Cargo and npm packages are not listed here. CI checks their licences and
writes a list (SBOM) of the Cargo ones.

| What | Licence |
|---|---|
| Cytoscape.js, `service/static/assets/vendor/cytoscape.esm.min.js` | MIT: [cytoscape.LICENSE.txt](service/static/assets/vendor/cytoscape.LICENSE.txt) |
| Fonts in `service/static/assets/fonts/` | SIL Open Font License: [OFL.txt](service/static/assets/fonts/OFL.txt) |
| PRAMAAN, the account-takeover check | MIT: below |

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
