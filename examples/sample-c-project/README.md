# Sample C project

A minimal demo workspace with intentional clones in C. The bundled
`Makefile` triggers the extension's project-type detector to pre-fill
`c` as the language.

| File | Functions | Refactoring opportunity |
|---|---|---|
| `src/stats.c` | `sum_positive`, `sum_even` | Extract Method / Parameterise Method (function pointer or macro) |
| `src/math2.c` | `add`, `subtract` | Extract Method (shared `validate(a,b)` guard) |

> The same workspace is also a reasonable C++ test bed if you rename the
> sources to `.cpp` — NiCad uses its C extractor for both, so detection
> works (with reduced fidelity for templates / classes / namespaces).
