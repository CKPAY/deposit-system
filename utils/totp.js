const crypto = require('crypto');
const QRCode = require('qrcode');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/=+$/g, '')
    .replace(/[^A-Z2-7]/g, '');

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

function generateTotpSecret(byteLength = 20) {
  return base32Encode(crypto.randomBytes(byteLength));
}

function formatManualKey(secret) {
  const clean = String(secret || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  return clean.match(/.{1,4}/g)?.join(' ') || clean;
}

function generateHotp(secret, counter) {
  const key = base32Decode(secret);
  const counterBuf = Buffer.alloc(8);
  let tmp = BigInt(counter);
  for (let i = 7; i >= 0; i--) {
    counterBuf[i] = Number(tmp & 0xffn);
    tmp >>= 8n;
  }

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % 1000000;
  return String(otp).padStart(6, '0');
}

function verifyTotp(secret, token, window = 1, timestampMs = Date.now()) {
  if (!secret || !token) return false;
  const cleanToken = String(token).replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;

  const currentStep = Math.floor(timestampMs / 1000 / 30);
  const tokenBuf = Buffer.from(cleanToken, 'utf8');

  for (let offset = -window; offset <= window; offset++) {
    const expected = generateHotp(secret, currentStep + offset);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (expectedBuf.length === tokenBuf.length && crypto.timingSafeEqual(expectedBuf, tokenBuf)) {
      return true;
    }
  }
  return false;
}

function buildOtpAuthUri({ secret, accountName, issuer = 'CK-PAY' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(String(accountName || 'user'))}`;
  const params = new URLSearchParams({
    secret: String(secret || '').toUpperCase(),
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

async function generateQrDataUrl({ secret, accountName, issuer = 'CK-PAY' }) {
  const uri = buildOtpAuthUri({ secret, accountName, issuer });
  return QRCode.toDataURL(uri, {
    width: 220,
    margin: 2,
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
  });
}

module.exports = {
  generateTotpSecret,
  formatManualKey,
  generateHotp,
  verifyTotp,
  buildOtpAuthUri,
  generateQrDataUrl,
};
