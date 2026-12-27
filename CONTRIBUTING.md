# Contributing

## Developer Certificate of Origin

Every commit of a contributor carries a sign-off. There is no contributor licence agreement.

Sign off with `git commit -s`. The trailer states that you agree to the [Developer Certificate of Origin 1.1](https://developercertificate.org/):

```text
Signed-off-by: Your Name <you@example.com>
```

CI rejects a pull request with an unsigned commit. Contributions are licensed under Apache-2.0, the licence of this repository.

Commits the maintainers make with their automation carry a `Co-Authored-By` line. They are not signed and carry no `Signed-off-by`. The Developer Certificate of Origin and its CI check apply to pull requests from contributors.

## Changing the repository

1. Run `npm ci`.
2. Make the change.
3. Run the repository's checks, `node scripts/validate.mjs` and `npm test`. Both must exit 0.
4. Read [STYLE.md](STYLE.md). It is the bar for every public line.
5. Open a pull request with three sections: changed, deliberately unchanged, verified.

Commit messages use the imperative mood and say what changed and why.

## Rules

- A published release directory is never edited. A change is a new release.
- Prices are decimal strings, never JSON numbers.
- Every price row carries its source URL, retrieval date and page hash.
- The maintainers keep the fetched pages of each release privately.
- A price not on the provider's page is omitted and named in the report. Never fill from memory.
- A disagreement with a cross-check is a finding, never the source of a price.
- No platform code enters this repository.
