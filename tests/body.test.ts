import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseFormUrlEncoded, parseMultipart } from '../src/multipart.ts';
import type { MobileRequest } from '../src/types.ts';

test('parseMultipart extracts JSON and binary JPEG parts losslessly from MobileRequest', () => {
  const boundary = 'test-boundary-abc';
  const jsonBytes = Buffer.from(JSON.stringify({ resource_id: 'rid-1', waybill_no: '9890001112223' }), 'utf8');
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);

  const raw = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="data"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
      'utf8',
    ),
    jsonBytes,
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename*=UTF-8''%E6%B5%8B%E8%AF%95.jpg\r\nContent-Type: image/jpeg\r\n\r\n`,
      'utf8',
    ),
    jpegBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);

  const request: MobileRequest = {
    url: 'https://api.example.com/upload',
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary="${boundary}"` },
    postDataBase64: raw.toString('base64'),
  };

  const parts = parseMultipart(request);
  assert.equal(parts.length, 2);
  assert.equal(parts[0]!.name, 'data');
  assert.deepEqual(JSON.parse(parts[0]!.text()), { resource_id: 'rid-1', waybill_no: '9890001112223' });
  assert.equal(parts[1]!.name, 'photo');
  assert.equal(parts[1]!.filename, '测试.jpg');
  assert.equal(parts[1]!.contentType, 'image/jpeg');
  assert.equal(parts[1]!.headers['content-type'], 'image/jpeg');
  assert.ok(parts[1]!.body.equals(jpegBytes));
});

test('parseMultipart infers boundary from first line when content-type is absent', () => {
  const raw = Buffer.from(
    '--okhttp-b\r\nContent-Disposition: form-data; name="field"\r\n\r\nhello\r\n--okhttp-b--\r\n',
    'utf8',
  );
  const parts = parseMultipart(raw);
  assert.equal(parts.length, 1);
  assert.equal(parts[0]!.name, 'field');
  assert.equal(parts[0]!.text(), 'hello');
});

test('parseMultipart accepts UTF-8 string and rejects invalid payloads', () => {
  const body = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--b--\r\n';
  assert.equal(parseMultipart(body)[0]!.text(), '1');

  assert.throws(() => parseMultipart('not multipart'), /missing boundary/);
  assert.throws(() => parseMultipart('--b\r\nno closing', 'multipart/form-data; boundary=b'), /invalid boundary/);
  assert.throws(
    () =>
      parseMultipart({
        url: 'https://api.example.com/upload',
        method: 'POST',
        headers: {},
      }),
    /no body/,
  );
});

test('parseFormUrlEncoded decodes strings and MobileRequest bodies', () => {
  const payload = { note: '物业 代收', count: 2 };
  const encoded = `data=${encodeURIComponent(JSON.stringify(payload)).replace(/%20/g, '+')}&extra=a+b&&flag`;

  assert.deepEqual(JSON.parse(parseFormUrlEncoded(encoded).data!), payload);
  assert.equal(parseFormUrlEncoded(encoded).extra, 'a b');
  assert.equal(parseFormUrlEncoded(encoded).flag, '');

  const request: MobileRequest = {
    url: 'https://api.example.com/form',
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    postData: encoded,
  };
  assert.equal(parseFormUrlEncoded(request).extra, 'a b');
});
