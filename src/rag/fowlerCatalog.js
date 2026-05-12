// Refactoring catalog used as the taxonomy for the RAG-augmented refactoring
// loop. Mostly drawn from Fowler's "Refactoring: Improving the Design of
// Existing Code" (2nd ed., 2018), augmented with a small set of modern
// refactorings that the 2018 edition under-covers (functional pipelines,
// strategy/polymorphism patterns, encapsulation moves) and that are
// commonly recommended in the post-2018 literature
// (Mens & Tourwé, Kerievsky's "Refactoring to Patterns", current Sonar/
// IntelliJ inspections).
//
// The list is intentionally narrow — only refactorings that resolve
// duplication or routinely improve clone-class clarity. Not the full
// ~70-entry book.
//
// The catalog has three uses:
//   1. Injected into the LLM system prompt so the model picks one and
//      labels its output (`refactoringKind`).
//   2. Stored on each accepted/rejected KB record so retrieval can show
//      "3 past Extract Method acceptances" rather than an opaque "3 past
//      acceptances".
//   3. Rendered in the UI alongside each suggestion so the developer sees
//      the refactoring move being proposed in textbook terms.
//
// References:
//   Fowler, M. (2018) Refactoring: Improving the Design of Existing Code
//     (2nd ed.), Addison-Wesley.
//   Kerievsky, J. (2004) Refactoring to Patterns, Addison-Wesley.
//   Mens, T. & Tourwé, T. (2004) "A Survey of Software Refactoring",
//     IEEE TSE 30(2).

const FOWLER_REFACTORINGS = [
  {
    id: 'extract-method',
    name: 'Extract Method',
    chapter: '6.1',
    summary: 'Pull a duplicated block of code into a new method. Each former occurrence calls the new method.',
    cue: 'Same body appears in multiple methods, possibly across classes.'
  },
  {
    id: 'pull-up-method',
    name: 'Pull Up Method',
    chapter: '12.1',
    summary: 'Move an identical method from sibling subclasses into their common superclass.',
    cue: 'The clones live in classes that share a parent.'
  },
  {
    id: 'parameterize-method',
    name: 'Parameterize Method',
    chapter: '11.10',
    summary: 'Combine methods that differ only in literal values by adding a parameter.',
    cue: 'The clones differ only in a small set of constants or names.'
  },
  {
    id: 'form-template-method',
    name: 'Form Template Method',
    chapter: '12.7',
    summary: 'Move identical scaffolding to a superclass and let subclasses override the varying steps.',
    cue: 'The clones share an outer structure but differ on one or two inner operations.'
  },
  {
    id: 'replace-conditional-with-polymorphism',
    name: 'Replace Conditional with Polymorphism',
    chapter: '10.4',
    summary: 'Replace a switch / type-tag conditional with subclasses (or strategy objects) that override the varying branch.',
    cue: 'The clones are switches over the same kind/type field with similar branch shapes.'
  },
  {
    id: 'replace-algorithm',
    name: 'Substitute Algorithm',
    chapter: '7.7',
    summary: 'Two methods compute the same result with different algorithms — keep the simpler one.',
    cue: 'Clones produce equivalent output but their bodies differ structurally.'
  },
  {
    id: 'extract-class',
    name: 'Extract Class',
    chapter: '7.5',
    summary: 'Group duplicated state and behaviour into a new class that the originals delegate to.',
    cue: 'The clones manipulate the same group of fields across multiple host classes.'
  },
  {
    id: 'replace-method-with-method-object',
    name: 'Replace Method with Method Object',
    chapter: '6.9',
    summary: 'Long, parameter-heavy clones become a class whose instance variables hold what used to be parameters.',
    cue: 'The clones are long methods sharing the same parameter list and locals.'
  },
  // Modern additions — covered briefly in Fowler 2018 but more central in
  // current language idiom (Java 8+ streams, Kotlin/Swift collections,
  // Python comprehensions / itertools).
  {
    id: 'replace-loop-with-pipeline',
    name: 'Replace Loop with Pipeline',
    chapter: '8.8',
    summary: 'Replace an imperative for/while loop that builds, filters, or aggregates a collection with a functional pipeline (.stream/.map/.filter/.reduce or list/dict/set comprehension).',
    cue: 'The clones are imperative loops over a collection that all do "filter X, map Y, accumulate Z".'
  },
  {
    id: 'replace-conditional-with-strategy',
    name: 'Replace Conditional with Strategy',
    chapter: 'Kerievsky §11',
    summary: 'Lift a switch/if-chain over an enum or type-tag into named Strategy objects (one class per branch) and dispatch via a polymorphic call. Distinct from Replace Conditional with Polymorphism in that the strategies are *peers* rather than subclasses of the host.',
    cue: 'The clones contain the same switch over a small set of named cases, where each case is a self-contained algorithm.'
  },
  {
    id: 'combine-functions-into-transform',
    name: 'Combine Functions into Transform',
    chapter: '6.10',
    summary: 'When several derived values are computed by separate near-duplicate functions over the same input, fold them into a single transform that returns a record/object with all the derived fields at once.',
    cue: 'The clones each compute one of several attributes from the same input data and are called together at every site.'
  },
  {
    id: 'encapsulate-variable',
    name: 'Encapsulate Variable',
    chapter: '6.6',
    summary: 'When clones all read/write the same exposed field directly, replace direct access with a getter/setter pair so the access logic lives in one place.',
    cue: 'The clones repeatedly access the same field with the same null/range/format guards inline.'
  },
  {
    id: 'encapsulate-collection',
    name: 'Encapsulate Collection',
    chapter: '7.2',
    summary: 'When clones all manipulate the same exposed collection (add/remove/iterate with shared invariants), wrap the collection in a class that exposes only the safe operations.',
    cue: 'The clones all do "for-each over list with same null check / dup check / sort" on a shared collection field.'
  }
];

/** Just the names — useful when you need a short list for prompts/UI. */
function refactoringNames() {
  return FOWLER_REFACTORINGS.map(r => r.name);
}

/** A compact prompt block listing each refactoring with its cue. */
function asPromptBlock() {
  const lines = ['You may use any of the following Fowler refactorings (Refactoring, 2nd ed., 2018):'];
  for (const r of FOWLER_REFACTORINGS) {
    lines.push(`- ${r.name} (Fowler §${r.chapter}): ${r.summary} Cue: ${r.cue}`);
  }
  lines.push('');
  lines.push('When you produce a suggestion, set the field "refactoringKind" to the exact name of the refactoring you applied (e.g., "Extract Method"). If none apply cleanly, use "Other" and explain.');
  return lines.join('\n');
}

/** Lookup a catalog entry by name, case-insensitive. Returns null if unknown. */
function lookup(name) {
  if (!name) return null;
  const norm = String(name).trim().toLowerCase();
  return FOWLER_REFACTORINGS.find(r => r.name.toLowerCase() === norm) || null;
}

/**
 * Validate / normalise a refactoringKind label coming back from the LLM.
 * - exact match → return canonical name
 * - close match (case / whitespace) → canonical name
 * - else → 'Other'
 */
function canonicalize(name) {
  const hit = lookup(name);
  if (hit) return hit.name;
  return 'Other';
}

module.exports = {
  FOWLER_REFACTORINGS,
  refactoringNames,
  asPromptBlock,
  lookup,
  canonicalize
};
