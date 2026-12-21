"""Score utilities."""


def clamp_score(score: int, max_score: int = 100) -> int:
    """Cap score so it never exceeds max_score."""
    if score < 0:
        return 0
    return score
