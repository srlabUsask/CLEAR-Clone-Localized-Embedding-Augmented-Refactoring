#include <stddef.h>

/* Two near-duplicate functions: each iterates an array and accumulates
 * conditionally. Extract Method (parameterise the predicate). */

int sum_positive(const int* xs, size_t n) {
    int s = 0;
    for (size_t i = 0; i < n; i++) {
        if (xs[i] > 0) {
            s += xs[i];
        }
    }
    return s;
}

int sum_even(const int* xs, size_t n) {
    int s = 0;
    for (size_t i = 0; i < n; i++) {
        if (xs[i] % 2 == 0) {
            s += xs[i];
        }
    }
    return s;
}
