"""
Two near-duplicate functions: each iterates a list and accumulates with a
condition. Classic Extract Method opportunity (parameterise the predicate).
"""


def sum_positive(xs):
    s = 0
    for x in xs:
        if x > 0:
            s += x
    return s


def sum_even(xs):
    s = 0
    for x in xs:
        if x % 2 == 0:
            s += x
    return s
