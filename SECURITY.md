# Security policy

RuseTect is a prototype. It has had no external security test ([security review](docs/SECURITY_REVIEW.md)).

## Supported version

Only the newest commit on `main`. There are no releases and no fixes for older commits.

## Report a weakness

Do not write details in a public issue, pull request or discussion.

1. Open the **Security** tab of this repository and choose **Report a vulnerability**
   ([GitHub's guide](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/privately-reporting-a-security-vulnerability)).
   Only you and the maintainer can read the report.
2. If that button is missing, the maintainer has not switched on private reporting yet. Open a public issue that says only "please open
   a private channel for a security report". Name no file, route or weakness in it.

Tell us the commit, what an attacker can do, and the smallest steps that show it on your own copy. Send no real customer data, keys or
passwords.

## What happens then

The maintainer reads the report, tries to repeat it, and tells you in the same private report what was found. No response time is agreed,
so none is promised. There is no paid reward. If you want your name in the published advisory, say so.

## Scope

In scope: the code in this repository, its build and CI files, and the configuration in `deploy/`.

Known already, so please do not report them again:

- The public demo publishes its analyst keys, so anybody can use its routes. It refuses the payment webhook and the batch upload. This is on purpose
  ([security review, section 12](docs/SECURITY_REVIEW.md#12-public-demo-exposure)).
- The open rows of the [threat register](docs/THREAT_MODEL.md#6-threat-register). A new way to use one of them is welcome.

Out of scope: weaknesses in the services of GitHub, Vercel, Upstash, Cloudflare or an AI provider. Report those to that company.

## Safe testing

- Test on your own copy, on your own machine ([how to run it](README.md#quick-start)).
- On the public demo: no load tests, no automatic scanners, no attempt to stop it or to fill its memory.
- Never enter real payments, names, account numbers, messages or files, also not your own. Everything in the demo is public.
- If you see data that looks real, stop, keep no copy, and report it.
- Do not test against a bank, its staff or its customers.

This page gives no licence to the code and no legal permission beyond these rules ([copyright](README.md#copyright)).
