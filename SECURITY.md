# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them privately through
[GitHub's private vulnerability reporting](https://github.com/suhaanm/liquid/security/advisories/new) for this repository.

Include what you found, how to reproduce it, and what an attacker could do with it. You should hear back within a week. Once a
fix is released, the advisory is published with credit to you (unless you'd rather stay anonymous).

## Supported versions

Liquid is in 0.x. Security fixes go into the latest release only, so please upgrade before reporting.

## Scope

Particularly interesting:

- One person's change or data reaching another person, or a non-owner gaining owner powers.
- Escaping the server-function sandbox, reaching hosts outside `functions.allowHosts`, or reading secrets.
- Data connectors returning rows, columns or tables the rules should hide, or writing where they shouldn't.
- The AI reading secret files, or being steered by page content into something the person didn't ask for.
- API keys saved in the dashboard leaking through any endpoint, log or file.

By design, a person's own change runs with the page's privileges in that person's browser; see the
[safety model](docs/security.md) for what Liquid does and doesn't promise.
