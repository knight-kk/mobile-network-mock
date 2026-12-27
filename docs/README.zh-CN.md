# mobile-network-mock

[English](../README.md) | 简体中文

[![CI](https://github.com/knight-kk/mobile-network-mock/actions/workflows/ci.yml/badge.svg)](https://github.com/knight-kk/mobile-network-mock/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/mobile-network-mock.svg)](https://www.npmjs.com/package/mobile-network-mock)
[![license](https://img.shields.io/npm/l/mobile-network-mock.svg)](../LICENSE)
[![node](https://img.shields.io/node/v/mobile-network-mock.svg)](../package.json)

面向移动端端到端（E2E）测试的声明式网络 Mock 与请求拦截库，基于 `mitmproxy` 与本地回环 HTTP 控制面实现。

> **平台支持说明**：当前为 **Android 优先（Android-first）**，免 Root 支持 Android 真机与模拟器。iOS 模拟器支持已列入 [Roadmap](#roadmap)。

## 核心特性

- **类 Playwright 路由 API**：`network.route(pattern, handler)`，支持 `route.fulfill()`、`route.continue()`、`route.abort()`、`route.fallback()`。
- **双入口架构**：
  - `mobile-network-mock`：开箱即用适配 `@e2e-dev/mobile`（提供 `test`、`createMobileTest`、`onRequestLog`）。
  - `mobile-network-mock/standalone`：**零框架依赖**，可直接用于纯 Node.js、Appium、Maestro 或自定义测试框架。
- **响应等待与全量请求记录**：`network.waitForResponse(pattern, { timeout })` 与 `network.getRequestLog()`（mock 合成的响应自动附带 `x-mock: hit` 响应头）。
- **内置请求体解析**：导出 `parseMultipart()`（无损保留二进制 `Buffer`、支持 RFC 5987 `filename*` 与首行 boundary 回退推断）和 `parseFormUrlEncoded()`。
- **免 Root 运行**：通过 `adb reverse` 与全局 `http_proxy` 接管流量，无需 Root 即可在生产镜像上使用。
- **交互式 CA 证书辅助**：本地交互终端（未设置 `CI`）检测到设备拒绝证书时，自动暂停、在设备上打开 `http://mitm.it` 并引导一次性安装。
- **多设备精确匹配**：支持按序列号（`serial` / `ANDROID_SERIAL`）或设备型号（`device` / `E2E_ANDROID_DEVICE`）选定目标设备，与 `@e2e-dev/mobile` 对齐。
- **不泄漏设备全局代理**：通过 worker 级 fixture 自动收尾（在 `e2e` 调用 `process.exit()` 前执行）、信号拦截（`SIGINT`/`SIGTERM`/`SIGHUP`）、`beforeExit`、陈旧死代理自愈，以及 `resetDeviceProxy()` 显式清理当前活跃回环隧道。

## 架构概览

```text
+----------------------+             +---------------------+
|   Mobile Test Run    |             |   Android Device    |
| (mobile-network-mock)|             |   (真机 / 模拟器)    |
+----------+-----------+             +----------+----------+
           |                                    |
           | HTTP 控制面 (127.0.0.1)             | HTTP/HTTPS 流量
           v                                    v
+----------+------------------------------------+----------+
|                  mitmproxy (mitmdump)                    |
|                      + addon.py                          |
+----------------------------------------------------------+
```

## 环境要求

- **Node.js** `>= 20`
- **mitmproxy**：`PATH` 中存在 `mitmdump`，或通过环境变量 `E2E_MITMDUMP` 指定路径。
- **adb**：`PATH` 中存在 `adb`，或通过环境变量 `ADB` 指定路径。
- **Android 设备 / 模拟器**：已开启 USB 调试（无需 Root）。
- **CA 证书（一次性手动信任）**：本库不会自动安装证书，默认复用 `~/.mitmproxy`，信任一次即可覆盖所有项目：
  1. 启动代理后在设备上打开 `http://mitm.it` 安装 Android 证书（或用 `adb push ~/.mitmproxy/mitmproxy-ca-cert.cer` 推送并在系统设置中安装）。
  2. Android 7+（API 24+）应用默认不信任用户 CA，需被测包通过 `networkSecurityConfig` 允许（debug 包通常已开启）。
  3. 被测包需关闭证书固定（Certificate Pinning）。

## 安装

```bash
npm install -D mobile-network-mock
```

若使用 `@e2e-dev/mobile` 集成入口，请一并安装 `@e2e-dev/mobile` 与 `e2e`（均为可选 peerDependencies，使用 `mobile-network-mock/standalone` 时无需安装）。

## 快速上手

### 1. 搭配 `@e2e-dev/mobile` 使用

```ts
import { test } from 'mobile-network-mock';
import { expect } from 'e2e';

test('结账页展示 mock 余额', { platforms: ['android'] }, async ({ app, screen, network }) => {
  await network.route('**/api/user/balance', async (route) => {
    await route.fulfill({
      status: 200,
      json: { balance: 999.0, currency: 'USD' },
    });
  });

  // 必须在打开或重启 App 前注册路由
  await app.open();

  await expect(screen.getByText('$999.00')).toBeVisible();
});
```

#### 使用 `createMobileTest` 定制请求日志导出

```ts
import { createMobileTest } from 'mobile-network-mock';
import { writeFile } from 'node:fs/promises';

export const test = createMobileTest({
  device: process.env.E2E_ANDROID_DEVICE, // 匹配 adb devices -l 的 model 字段
  saveStreamFile: '.e2e/logs/traffic.flow',
  async onRequestLog(entries, { startedAt, finishedAt }) {
    try {
      await writeFile(
        '.e2e/request-log.json',
        JSON.stringify({ startedAt, finishedAt, entries }, null, 2),
      );
    } catch (error) {
      console.warn('写入请求日志失败：', error);
    }
  },
});

export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
```

### 2. 独立模式（零 `@e2e-dev/mobile` 依赖）

```ts
import { startProxy } from 'mobile-network-mock/standalone';

const session = await startProxy({
  device: process.env.E2E_ANDROID_DEVICE,
});

try {
  await session.prepareDevice();
  const network = session.createNetwork();

  try {
    await network.route('**/api/quote', async (route) => {
      await route.fulfill({ status: 200, json: { cents: 4200 } });
    });

    const responsePromise = network.waitForResponse('**/api/quote', { timeout: 15_000 });
    // 通过 Appium、Maestro、adb 等触发 App 请求
    const response = await responsePromise;
    console.log(response.status, await response.json());
    console.log('捕获请求数：', network.getRequestLog().length);
  } finally {
    await network.close();
  }
} finally {
  await session.stop();
}
```

## API 参考

### 入口与导出

- **主入口（`mobile-network-mock`）**：导出 `mobile-network-mock/standalone` 的全部内容，外加 `test`、`describe`、`beforeEach`、`afterEach`、`beforeAll`、`afterAll`、`createMobileTest`、`mobileNetwork`、`androidNetwork`（兼容别名）和 `stopProxy`。
- **独立入口（`mobile-network-mock/standalone`）**：`startProxy`、`createNetwork`、`RouteTable`、`parseMultipart`、`parseFormUrlEncoded`、`parseAdbDevices`、`inspectDeviceProxy`、`readDeviceProxyState`、`clearDeviceProxy`、`resetDeviceProxy`、`MobileMockError`、`AndroidMockError`（兼容别名）。

### 请求体解析

`MobileRequest` 对无损 UTF-8 请求体暴露 `postData`，对二进制请求体（如 multipart 图片上传）暴露 `postDataBase64`。

```ts
import { parseFormUrlEncoded, parseMultipart } from 'mobile-network-mock/standalone';

await network.route('**/upload', async (route) => {
  const parts = parseMultipart(route.request);
  const meta = JSON.parse(parts.find((p) => p.name === 'data')?.text() ?? '{}');
  const photo = parts.find((p) => p.filename !== undefined);
  console.log(meta, photo?.filename, photo?.body.length);
  await route.fulfill({ json: { ok: true } });
});

await network.route('**/submit', async (route) => {
  const form = parseFormUrlEncoded(route.request);
  console.log(form);
  await route.fulfill({ json: { ok: true } });
});
```

### 多设备选择优先级

1. 显式传入的 `serial`
2. 环境变量 `ANDROID_SERIAL`
3. 显式传入的 `device`（匹配 `adb devices -l` 中的 `model:<name>`）
4. 环境变量 `E2E_ANDROID_DEVICE`
5. 当前唯一在线的 Android 设备

存在多台设备且未匹配时，报错信息会列出每台设备的 `serial (model)`。

### 请求日志（`getRequestLog()`）

`network.getRequestLog()` 返回 `RequestLogEntry[]` 的独立快照（按时间升序，最多保留 2000 条）：

- 超过 4 KB 的请求/响应体会被截断，并标记 `requestBodyTruncated` / `responseBodyTruncated`。
- 非 UTF-8 或非文本内容会标记 `requestBodyIsBinary` / `responseBodyIsBinary`。
- `multipart/form-data` 请求体会在截断前从完整字节中解析出 `requestBodyParts` 摘要。
- mock 命中的响应默认注入 `x-mock: hit` 头（handler 显式设置 `x-mock` 时以 handler 为准）。
- 设置 `saveStreamFile: '.e2e/logs/traffic.flow'` 可保存完整原始流量，供 `mitmdump -nr <file>` 回放。

### 命名兼容说明

文档主推平台无关的 `Mobile*` 命名（`MobileNetwork`、`MobileRequest`、`MobileResponse`、`MobileRoute`、`MobileMockError`、`mobileNetwork`），同时保留 `Android*` 兼容导出以免破坏现有调用方。

## 常见问题排查

- **HTTPS 请求未被拦截 / `waitForResponse` 超时**：先检查设备是否已信任 mitmproxy CA，以及被测包是否允许用户 CA 且关闭了证书固定。
- **完全收不到请求**：确认设备处于亮屏唤醒状态（息屏 Doze 会暂停应用网络请求），并确保 `network.route()` 在 `app.open()` **之前**注册。
- **进程被 `SIGKILL` 强制终止导致手机断网**：`SIGKILL` 无法被任何进程捕获，可调用 `resetDeviceProxy()` 或手动清理：

  ```bash
  adb -s <serial> shell settings delete global http_proxy
  adb -s <serial> shell settings delete global global_http_proxy_host
  adb -s <serial> shell settings delete global global_http_proxy_port
  adb -s <serial> shell settings delete global global_http_proxy_exclusion_list
  adb -s <serial> reverse --remove-all
  ```

## Roadmap

- iOS 模拟器代理自动化（`xcrun simctl` / 系统代理与 CA 引导）
- 内置响应延迟/弱网模拟辅助函数
- 命令行工具（`inspect` / `reset` 设备代理状态）

## 示例

- [`examples/e2e-mobile.ts`](../examples/e2e-mobile.ts) — 结合 `@e2e-dev/mobile` 使用 `createMobileTest`、`onRequestLog` 与请求体解析
- [`examples/standalone.ts`](../examples/standalone.ts) — 零 `@e2e-dev/mobile` 依赖的独立用法

## 参与贡献

请查阅 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 安全说明

请查阅 [SECURITY.md](../SECURITY.md)。

## 开源协议

[MIT](../LICENSE) © knight-kk
