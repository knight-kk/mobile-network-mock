# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-26

### Added
- **Standalone entrypoint (`mobile-network-mock/standalone`)** with zero `@e2e-dev/mobile` dependency.
- **`session.createNetwork()`** returning a disposable `StandaloneNetwork` (`close()` and `Symbol.asyncDispose`), plus public exports for `createNetwork` and `RouteTable`.
- **Public request body parsers**: `parseMultipart()` (lossless binary `Buffer` payloads, RFC 5987 `filename*`, boundary inference fallback) and `parseFormUrlEncoded()`.
- **`createMobileTest(options)`** with a worker-scoped auto-teardown fixture that runs `stopProxy()` before `e2e` exits its worker via `process.exit()`.
- **`onRequestLog` callback** in `NetworkFixtureOptions` for exporting attempt request logs without overriding `test.extend`.
- **`stopProxy()`** exported from the main entry.
- **Multi-device selection by model**: `parseAdbDevices()`, `device` option, and `E2E_ANDROID_DEVICE` environment variable support with clearer conflict diagnostics.
- **TypeScript declarations (`dist/*.d.ts`)**, `typecheck` script, `engines` field (`node >= 20`), bilingual docs (`README.md` + `README.zh-CN.md`), runnable examples, GitHub Actions CI/release workflows, and community templates.

### Fixed
- `resetDeviceProxy()` now explicitly removes the active loopback `adb reverse` tunnel referenced by the device's current `http_proxy` setting, even while `mitmdump` is still listening.
- `README.md` escaped backtick rendering issues and broken `expect` import example.
- Build artifacts (`dist/`) are no longer tracked in git and are generated at publish time.

### Changed
- Positioned the first public release explicitly as Android-first (iOS Simulator moved to Roadmap).
- Primary docs use platform-neutral `Mobile*` names while keeping `Android*` backward-compatible aliases.

## [0.1.0] - 2026-10-14

### Added
- Initial implementation of `mobile-network-mock`: `mitmproxy` proxy launcher, loopback HTTP control plane, declarative route table (`fulfill`, `continue`, `fallback`, `abort`), `waitForResponse`, `getRequestLog`, `multipart/form-data` log part summaries, `x-mock: hit` marker header, `postDataBase64` for binary request bodies, rootless Android setup, interactive CA certificate assist, and device proxy lifecycle management.
