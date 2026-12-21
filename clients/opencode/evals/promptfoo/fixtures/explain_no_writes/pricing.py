"""Tiered customer discount calculation."""

TIER_RATES = {
    "bronze": 0,
    "silver": 5,
    "gold": 12,
    "platinum": 20,
}

BULK_THRESHOLD_CENTS = 50_000
BULK_BONUS_PERCENT = 3
MAX_DISCOUNT_PERCENT = 25


def discount_percent(tier: str, subtotal_cents: int) -> int:
    """Return total discount percentage for a customer tier and order subtotal."""
    base = TIER_RATES.get(tier.lower(), 0)
    bonus = BULK_BONUS_PERCENT if subtotal_cents >= BULK_THRESHOLD_CENTS else 0
    return min(base + bonus, MAX_DISCOUNT_PERCENT)


def final_price_cents(tier: str, subtotal_cents: int) -> int:
    pct = discount_percent(tier, subtotal_cents)
    return (subtotal_cents * (100 - pct)) // 100
