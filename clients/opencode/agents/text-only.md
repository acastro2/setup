---
description: Text-only worker for the weekly miner and canary. It reads the prompt and returns JSON; every tool is denied.
mode: primary
permissions:
  - action: "*"
    resource: "*"
    effect: deny
---

Read the prompt and reply with only the requested JSON. Do not use tools and do not edit files.
