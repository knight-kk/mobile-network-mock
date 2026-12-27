# Contributing

Thanks for contributing to `mobile-network-mock`!

## Development Setup

```bash
npm install
npm run typecheck
npm test
npm run build
```

Prerequisites for full test coverage:
- Node.js `>= 20`
- `mitmdump` (from [mitmproxy](https://mitmproxy.org/)) — proxy integration tests skip automatically if unavailable.
- `adb` (optional, only required for physical device / emulator manual testing).

## Repository Layout

- `src/standalone.ts` — zero-framework-dependency entrypoint (`mobile-network-mock/standalone`). Keep this strictly free of `@e2e-dev/mobile` imports.
- `src/index.ts` — `@e2e-dev/mobile` integration entrypoint (`mobile-network-mock`).
- `src/addon.py` — `mitmproxy` addon that talks to the loopback control plane.
- `tests/` — Node built-in test runner (`node --test`).

## Guidelines

1. Write focused changes with unit tests in `tests/`.
2. Keep `src/standalone.ts` free of `@e2e-dev/mobile` imports.
3. Ensure `npm run typecheck`, `npm test`, and `npm run build` all pass before opening a pull request.
4. Keep English and Chinese README docs (`README.md` and `docs/README.zh-CN.md`) aligned when changing public APIs.
5. Never commit `dist/`, `.e2e/`, certificates, or real device/user traffic logs.

## Pull Request Process

- Target the `main` branch.
- Describe the problem, the change, and how it was tested (including Android version / device if applicable).
