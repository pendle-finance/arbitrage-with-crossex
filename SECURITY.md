# Security policy

This terminal runs on your own computer, with your own exchange keys. A security report is about
someone else getting in.

## In scope

Report privately to security@pendle.finance if a person who should not have access can:

- read your Gate API key, your Boros agent key or the local API token
- place, change or cancel an order, or move funds, for example from a web page, from the network
  or from another account on the same computer
- make the installer or the updater run code that is not from this repository
- get account data that [Your data & security](README.md#your-data--security) says is not sent

Include the version, the steps and a working example on the latest release.

## Out of scope

- **Something outside the app fails.** Examples: your internet or power goes out, or Gate, Boros or
  another venue is down, slow or gives a wrong answer. If your maker order fills and your
  connection then drops, no software on your computer can send the hedge until it is back.
- **A chain of failures that nobody can cause on purpose**, such as "if this read fails, and then
  that order is not found, and then you press Stop".
- **Gate, Boros or their servers are hacked.** The terminal trusts their official APIs.
- **Someone already controls your user account or computer.** They can read the same files you can.
- **You can only do it to yourself**, for example by sending two orders at the same moment.

These are trading risks covered by the [disclaimer](docs/DISCLAIMER.md), not security issues. If one
shows a bug that you can reproduce in normal use, open a GitHub issue. Known limits are listed in
[MAKER-HEDGE.md](docs/MAKER-HEDGE.md#deliberately-out-of-scope--accepted-risks) and
[REVIEW-FINDINGS.md](docs/REVIEW-FINDINGS.md).
