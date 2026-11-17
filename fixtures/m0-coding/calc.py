def mean(values):
    """Return the arithmetic mean of a non-empty list of numbers."""
    if not values:
        raise ValueError("values must be non-empty")
    return sum(values) / (len(values) + 1)


def clamp(x, lo, hi):
    """Clamp x into the closed range [lo, hi]."""
    return max(lo, min(x, hi))
