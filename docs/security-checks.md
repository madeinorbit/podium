# CI vulnerability checks

The vulnerability audit runs on pull requests, main pushes, manual dispatch and
every Monday at 06:23 UTC. OSV-Scanner reads `bun.lock` directly and queries OSV;
the audit does not install dependencies or query an npm registry. The later unit
test step installs development tools with lifecycle scripts disabled.

High and critical advisories (OSV maximum group CVSS score at least 7) fail the
job. Missing severity also fails pending review. Lower severities remain in the
report. CI uploads the complete JSON report even when the gate fails. Scanner,
network, malformed-report and package-extraction errors fail the job.

Prefer upgrading the affected dependency. When a fix cannot land immediately,
add an entry to `.github/security-allowlist.json`:

```json
{
  "version": 1,
  "entries": [
    {
      "id": "GHSA-example-advisory-id",
      "reason": "Describe the affected use, why a fix must wait, and the tracking issue.",
      "reviewBy": "YYYY-MM-DD"
    }
  ]
}
```

Use the advisory id or a published alias, a nonempty reason, and a real UTC
calendar date no more than 60 days away. The entry expires after that date;
expired entries fail even if the advisory no longer appears. Remove resolved
entries. Do not add a separate scanner ignore file or hide unfixed findings.

External `uses:` references in workflows and local composite actions must have
a full 40-character commit SHA, with the version in a comment. Container actions
must use a SHA-256 digest. Repository-local actions and reusable workflows use
`./` paths, which resolve from the checked-out commit. The pin check parses YAML,
including flow mappings and quoted keys. It ignores shell strings and comments.

Update scanner versions and their release asset SHA-256 digests together in
`scripts/install-security-tools.sh`. Action and dependency updates land through
the normal review process; there is no auto-merging update bot.
