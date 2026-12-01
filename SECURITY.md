# Security policy

## Supported versions

Use the latest patch of the supported release line across all installed `@ketvietlab/ketjs*` packages
and `@ketvietlab/create-view`. The [support policy](https://ketjs.dev/docs/support-policy/) covers
runtime and platform compatibility.

| Release line | Security support |
| --- | --- |
| Latest stable 1.x minor, once released | Security fixes are released on this line. |
| Earlier 1.x minors | Upgrade to the latest 1.x minor for security fixes. |
| 0.x previews and prereleases | Reports are welcome. Fixes may ship in a subsequent release without a backport. |

## Production HTTP endpoints

Keep `KET_DEV` unset in production. `/_ket/agent` and `/_ket/manifest` are enabled only with
`KET_DEV=1`. In production, `/_ket/health` returns only `{ "ok": true }`. Use `/_ket/health/live`
and `/_ket/health/ready` for liveness and readiness.

## Reporting a vulnerability

Use [Report a vulnerability](https://github.com/ketvietlab/ketjs/security/advisories/new) on
`ketvietlab/ketjs`. Keep the report and follow-up in GitHub's private vulnerability reporting thread.
Keep vulnerability details out of public issues, pull requests, and discussions.

Include the affected packages and versions, Node.js version, relevant configuration, expected and
observed behavior, and impact. Use a minimal, sanitized reproduction and remove credentials and
personal data from any attachments.

Maintainers aim to acknowledge reports within seven calendar days. They will use the private thread
to request details, share triage and remediation updates, and coordinate disclosure with the reporter.
Fix timing depends on severity and complexity. For confirmed vulnerabilities, the advisory will list
affected versions, available mitigations, and fixed versions when those are known.
