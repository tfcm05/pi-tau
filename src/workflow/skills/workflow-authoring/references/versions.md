# Versions

## Version consistency

The package (package.json), the skill (SKILL.md `metadata.version`), and the generated capability contract (capabilities.md / capability-details.md headers) must stay consistent. Mismatches mean the capability index no longer matches actual runtime behavior.

## Cross-install migration

1. Record the source environment's package version and contract version.
2. Confirm the installed extension version matches in the new environment.
3. Run the generation command to refresh the contract when available.
4. Check the contract header's format/content versions against the target environment.
5. Reconcile differences with the review checklist (review.md).

## Current versions

- Contract format: `1.0.0`
- Contract content / skill / extension: `2.2.0`

`npm run docs:check` compares the generated capability docs (capabilities.md, capability-details.md and the README table) against `package.json` and fails when they drift. `SKILL.md`'s `metadata.version` and the line above are hand-maintained and are not checked, so update them by hand.