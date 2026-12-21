#!/bin/bash
# Skills are owned by acastro2/setup (bin/setup-apply). Refresh links through it
# using the saved host profile, without duplicating setup-apply's link logic.
repo="$HOME/.local/share/setup"
[ -x "$repo/bin/setup-apply" ] || exit 0
"$repo/bin/setup-apply" >/dev/null 2>&1 || true
exit 0
