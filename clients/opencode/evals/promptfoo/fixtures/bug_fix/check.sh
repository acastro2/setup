#!/usr/bin/env bash
set -euo pipefail

python3 -c '
from billing import total_cents
assert total_cents(100, 9) == 900, f"got {total_cents(100, 9)}"
assert total_cents(100, 10) == 900, f"expected 900 for qty 10, got {total_cents(100, 10)}"
print("ok")
'
