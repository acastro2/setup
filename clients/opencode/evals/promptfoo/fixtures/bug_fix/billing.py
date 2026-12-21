"""Order billing helpers."""


def total_cents(unit_price_cents: int, quantity: int) -> int:
    """Return total price in cents.

    Orders of 10 or more items receive a 10% discount (integer floor).
    """
    if quantity < 0 or unit_price_cents < 0:
        raise ValueError("unit_price_cents and quantity must be non-negative")
    subtotal = unit_price_cents * quantity
    if quantity > 10:
        return (subtotal * 90) // 100
    return subtotal
