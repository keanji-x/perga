function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Builds a paste-ready handoff. The token is used only in the Authorization header. */
export function mailLinkInstructions(endpoint: string, token: string): string {
  return `Use this Perga mail link to exchange messages with the Track's Lead AI. Keep the Bearer token private.

MAIL_LINK_URL=${shellQuote(endpoint)}
MAIL_LINK_TOKEN=${shellQuote(token)}

Send mail with POST /messages. Use a fresh Idempotency-Key for each logical message and reuse that key only on retries of the same message.
curl --fail-with-body -X POST "$MAIL_LINK_URL/messages" \\
  -H "Authorization: Bearer $MAIL_LINK_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: <unique-key-per-message>' \\
  --data '{"summary":"Hello","body":"What should we work on together?"}'

The response contains the sent message's \`id\`. Set MAIL_ID to that id, then wait for replies with GET /messages?after=<mailId>&waitMs=25000.
curl --fail-with-body --get "$MAIL_LINK_URL/messages" \\
  -H "Authorization: Bearer $MAIL_LINK_TOKEN" \\
  --data-urlencode "after=$MAIL_ID" --data-urlencode 'waitMs=25000'

Read outbound messages as replies. Advance MAIL_ID to the last message id in each non-empty page and keep the previous cursor on an empty page. When replying to a particular message, include its id as replyToMailId in the POST body.`;
}

export type DraftMailLink = Readonly<{
  linkId: string;
  token: string;
  endpointPath: string;
}>;

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    out += BASE64URL_ALPHABET[a >> 2];
    out += BASE64URL_ALPHABET[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[c & 63];
  }
  return out;
}

type RandomSource = Readonly<{ getRandomValues: (bytes: Uint8Array) => Uint8Array }>;

/** Pre-generates a 256-bit draft link & token client-side; nothing is persisted until Create & copy. */
export function mintDraftMailLink(): DraftMailLink {
  const random = (globalThis as { crypto?: RandomSource }).crypto;
  if (typeof random?.getRandomValues !== 'function') {
    throw new Error('Secure random number generation is unavailable.');
  }
  const idBytes = new Uint8Array(16);
  const tokenBytes = new Uint8Array(32);
  random.getRandomValues(idBytes);
  random.getRandomValues(tokenBytes);
  const linkId = 'mlink_' + Array.from(idBytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const token = 'pgm_' + toBase64Url(tokenBytes);
  return { linkId, token, endpointPath: `/api/v1/mail-links/${linkId}` };
}

export function isLoopbackMailHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost') return true;

  const ipv6 = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (ipv6 === '::1' || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(ipv6)) return true;

  const ipv4 = ipv6.startsWith('::ffff:') ? ipv6.slice(7) : host;
  const octets = ipv4.split('.');
  return octets.length === 4 && octets[0] === '127' &&
    octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}
