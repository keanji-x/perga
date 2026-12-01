# Contributing

Follow the [development guidelines](AGENTS.md) and use the
[pull request template](.github/pull_request_template.md) for every PR,
including those opened through a CLI or API.

## PR titles

Write a short English title that tells reviewers what changes. Prefer
`type(scope): description` with a short scope for the affected area and a
description that starts with a verb. Use `type: description` when there is no
specific area to name.

- `fix(fe): preserve navigation history for nested Report documents`
- `docs: add pull request guidelines`

## PR descriptions

- Keep the PR focused on one outcome. Explain what changed and why, and link a
  related issue or design when available.
- Include the [review tier](AGENTS.md#review-depth) and list the checks you ran
  with their results. Explain any relevant checks you could not run.
- Describe any migration or operational impact and any steps needed to roll
  out the change.

## UI evidence

For user-visible UI or interaction changes, embed a real browser screenshot of
the changed interface in the PR description. Include before and after
screenshots when the comparison helps. If there is no visible UI change,
write `No visible UI change`.
