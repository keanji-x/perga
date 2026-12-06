import { expect, it } from 'vitest';
import { isLoopbackMailHost, mailLinkInstructions, mintDraftMailLink } from './track-mail-links.js';

it('provides authenticated send and cursor-based polling examples while keeping the token separate from URLs', () => {
  const endpoint = 'https://perga.example/api/v1/mail-links/mlink_example';
  const token = 'pgm_secret';
  const snippet = mailLinkInstructions(endpoint, token);
  expect(snippet).toContain(`MAIL_LINK_URL='${endpoint}'\nMAIL_LINK_TOKEN='${token}'`);
  expect(snippet).toContain('curl --fail-with-body -X POST "$MAIL_LINK_URL/messages"');
  expect(snippet).toContain("-H 'Idempotency-Key: <unique-key-per-message>'");
  expect(snippet).toContain('Use a fresh Idempotency-Key for each logical message and reuse that key only on retries of the same message.');
  expect(snippet).toContain('curl --fail-with-body --get "$MAIL_LINK_URL/messages"');
  expect(snippet.match(/Authorization: Bearer \$MAIL_LINK_TOKEN/g)).toHaveLength(2);
  expect(snippet).toContain('--data-urlencode "after=$MAIL_ID" --data-urlencode \'waitMs=25000\'');
  expect(snippet).toContain("Set MAIL_ID to that id");
  expect(snippet).toContain('replyToMailId');
  expect(snippet.match(/pgm_secret/g)).toHaveLength(1);
});

it.each([
  ['localhost', true],
  ['127.0.0.1', true],
  ['127.0.0.0', true],
  ['127.255.255.255', true],
  ['::1', true],
  ['[::1]', true],
  ['[::ffff:127.42.0.1]', true],
  ['::ffff:127.42.0.1', true],
  ['[::ffff:7f00:1]', true],
  ['[::FFFF:7FFF:FFFF]', true],
  ['localhost.example', false],
  ['127.0.0.256', false],
  ['127.0.0.1.example', false],
  ['128.0.0.1', false],
  ['[::2]', false],
  ['[::ffff:128.0.0.1]', false],
  ['[::ffff:8000:1]', false],
])('identifies loopback hosts (%s)', (host, loopback) => {
  expect(isLoopbackMailHost(host)).toBe(loopback);
});

it('mints valid pre-generated draft link IDs and 256-bit Bearer tokens', () => {
  const first = mintDraftMailLink();
  const second = mintDraftMailLink();
  expect(first.linkId).toMatch(/^mlink_[0-9a-f]{32}$/);
  expect(first.token).toMatch(/^pgm_[A-Za-z0-9_-]{43}$/);
  expect(first.endpointPath).toBe(`/api/v1/mail-links/${first.linkId}`);
  expect(first.linkId).not.toBe(second.linkId);
  expect(first.token).not.toBe(second.token);
});
