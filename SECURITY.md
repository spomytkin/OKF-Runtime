# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| `main` (unreleased) | ✅ |
| 0.3.x | ✅ |
| < 0.3 | ❌ |

OKF Runtime is a local, filesystem-first tool: it reads OKF bundles from disk
and has no network service, daemon, or database. The most relevant security
surface is therefore how it handles untrusted bundle content (frontmatter,
links, paths) and how its CLI/API behave on malformed input.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability
reporting for this repository: **Security → Report a vulnerability**
(https://github.com/spomytkin/OKF-Runtime/security/advisories/new).
If that option is not available to you, open a regular issue describing the
problem in general terms — without exploit details — and the maintainer will
follow up through a private channel.

Please include, where possible:

- the OKF Runtime version or commit,
- the command or API call involved,
- a minimal bundle or input that reproduces the issue,
- the impact you believe it has.

You can expect an acknowledgement and, for confirmed issues, a fix or a
documented mitigation in a subsequent release. Please give the maintainer a
reasonable chance to address the issue before disclosing it publicly.
