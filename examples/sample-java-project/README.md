# Sample Java project

A tiny demo workspace with intentional clones across three files. Open this
folder in VS Code with the CLEAR extension installed and hit **Detect
Clones** — you should see three clone classes ranked by refactor priority.

The clones are designed to surface different refactoring patterns:

| File | Method | Refactoring opportunity |
|---|---|---|
| `src/Stats.java::sumPositive` | sum + positivity guard | Extract Method |
| `src/Stats.java::sumEven` | sum + even-number guard | Extract Method |
| `src/Math2.java::add` / `Math2.java::subtract` | identical 5-line shape | Pull Up / parametrize |
| `src/Validation.java::validateUser` / `validateAccount` | identical guards | Extract Method or shared helper |

These are deliberately small (≤ 15 lines each) so the demo runs fast.
