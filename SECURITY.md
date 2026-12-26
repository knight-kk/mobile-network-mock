# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 0.2.x   | Yes       |
| < 0.2.0 | No        |

## Reporting a Vulnerability

Please do **not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately through GitHub Security Advisories for this repository:
https://github.com/knight-kk/mobile-network-mock/security/advisories/new

Please include:
- A clear description of the vulnerability and potential impact.
- Reproduction steps or a minimal proof of concept.
- Your environment (OS, Node.js version, `mitmproxy` version).

## Security Notes

- This library is intended strictly for local development and automated testing.
- The local control plane binds exclusively to `127.0.0.1` on an ephemeral port.
- Never trust a development `mitmproxy` CA certificate on a production or personal daily-driver device.
- Request logs (`getRequestLog()` and `saveStreamFile`) are **not** redacted by default; avoid sharing captured logs or `.flow` files containing tokens, cookies, or personal data.
