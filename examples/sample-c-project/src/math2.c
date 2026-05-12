#include <stdio.h>

/* Identical pre-condition checks duplicated across two arithmetic helpers.
 * Extract Method (a `validate(a, b)` helper) is the obvious refactoring. */

int add(int a, int b) {
    if (a < 0 || b < 0) {
        fprintf(stderr, "non-negative only\n");
        return -1;
    }
    int result = a + b;
    return result;
}

int subtract(int a, int b) {
    if (a < 0 || b < 0) {
        fprintf(stderr, "non-negative only\n");
        return -1;
    }
    int result = a - b;
    return result;
}
