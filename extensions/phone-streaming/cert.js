/**
 * A self-signed TLS certificate for the phone web app, made with Node's own
 * crypto (no packages): an EC P-256 key and an X.509 v3 certificate written
 * out in DER by hand. Browsers only give the Gamepad API and Screen Wake Lock
 * to secure pages, so the phone page has to be HTTPS; the phone shows a
 * warning once, which the user accepts.
 *
 * The certificate names this PC's network addresses and its .local name.
 * Apple refuses server certificates valid for more than 825 days, so it's
 * valid for 800 and made again when it's near the end, or when this PC has a
 * network address the certificate doesn't name (the phone then warns again).
 */
const crypto = require('crypto');

// ---------- DER ----------

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const explicit = (n, body) => tlv(0xa0 | n, body);
const octets = body => tlv(0x04, body);
const bitString = body => tlv(0x03, Buffer.concat([Buffer.from([0]), body]));
const utf8 = text => tlv(0x0c, Buffer.from(text, 'utf8'));
const bool = v => tlv(0x01, Buffer.from([v ? 0xff : 0]));

function integer(buf) {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(text) {
  const parts = text.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const chunk = [];
    let v = p;
    do { chunk.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i] |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/** UTCTime for years before 2050, GeneralizedTime after (RFC 5280). */
function time(date) {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHMMSS
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`));
}

function ipBytes(address) {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  return v4 ? Buffer.from(v4.slice(1).map(Number)) : null;
}

// ---------- certificate ----------

const VALID_DAYS = 800;
const RENEW_BEFORE_DAYS = 30;
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

/**
 * @param {{ commonName: string, dnsNames: string[], addresses: string[] }} names
 * @returns {{ keyPem: string, certPem: string, fingerprint: string, notAfter: number, addresses: string[], dnsNames: string[] }}
 */
function createCertificate({ commonName, dnsNames, addresses }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000); // a phone whose clock is a little behind
  const notAfter = new Date(now + VALID_DAYS * 24 * 3600 * 1000);
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;

  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName.slice(0, 64)))));
  const altNames = [
    ...dnsNames.map(d => tlv(0x82, Buffer.from(d, 'ascii'))),
    ...addresses.map(ipBytes).filter(Boolean).map(b => tlv(0x87, b)),
  ];
  const extensions = [
    seq(oid('2.5.29.19'), bool(true), octets(seq())),                                      // basicConstraints: not a CA
    seq(oid('2.5.29.15'), bool(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))),        // keyUsage: digitalSignature
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))),                           // extKeyUsage: serverAuth
    seq(oid('2.5.29.17'), octets(seq(...altNames))),                                         // subjectAltName
  ];
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))), // v3
    integer(serial),
    ECDSA_SHA256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, seq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  const der = seq(tbs, ECDSA_SHA256, bitString(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return {
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    certPem,
    fingerprint: fingerprintOf(der),
    notAfter: notAfter.getTime(),
    addresses: [...addresses],
    dnsNames: [...dnsNames],
  };
}

/** SHA-256 of the certificate, as browsers show it (AB:CD:...). */
function fingerprintOf(der) {
  return crypto.createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');
}

/** True when a saved certificate should be made again. */
function needsRenewal(saved, { dnsNames, addresses }) {
  if (!saved || !saved.certPem || !saved.keyPem) return true;
  if (!(saved.notAfter > Date.now() + RENEW_BEFORE_DAYS * 24 * 3600 * 1000)) return true;
  const named = new Set([...(saved.addresses || []), ...(saved.dnsNames || [])]);
  return [...addresses, ...dnsNames].some(a => !named.has(a));
}

module.exports = { createCertificate, needsRenewal };
