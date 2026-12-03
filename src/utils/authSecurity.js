import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const OTP_REGEX = /^\d{6}$/;
const RESET_TOKEN_REGEX = /^[a-f0-9]{64}$/i;

const COMMON_WEAK_PASSWORDS = new Set([
  'password123!',
  'admin123!',
  'welcome123!',
  'qwerty123!',
  '12345678aa!',
  'letmein123!',
  'changeme123!',
]);

/**
 * Resolves the JWT signing secret and fails closed in production if weak or missing.
 */
export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    if (!secret || secret === 'secret' || secret.length < 16) {
      throw new Error('JWT_SECRET must be configured with at least 16 characters in production.');
    }
    return secret;
  }

  return secret || 'secret';
}

/**
 * Derives a domain-separated HMAC key for OTP and reset-token hashing.
 */
export function getOtpKey() {
  const configuredOtpSecret = process.env.OTP_SECRET;
  if (configuredOtpSecret) {
    if (process.env.NODE_ENV === 'production' && configuredOtpSecret.length < 16) {
      throw new Error('OTP_SECRET must be at least 16 characters in production.');
    }
    return crypto
      .createHmac('sha256', configuredOtpSecret)
      .update('ourlisting:password-reset:v1')
      .digest();
  }

  return crypto
    .createHmac('sha256', getJwtSecret())
    .update('ourlisting:password-reset:v1')
    .digest();
}

/**
 * Issues a signed JWT carrying the user's tokenVersion for session revocation.
 */
export function generateAuthToken(user) {
  const userId = user?._id || user;
  const tokenVersion = typeof user === 'object' && user !== null ? (user.tokenVersion ?? 0) : 0;

  return jwt.sign({ id: userId, tokenVersion }, getJwtSecret(), {
    expiresIn: '30d',
  });
}

/**
 * Validates and canonicalizes an email address. Prevents header injection and NoSQL operator objects.
 */
export function normalizeAndValidateEmail(rawEmail) {
  if (typeof rawEmail !== 'string') {
    return { valid: false, message: 'Valid email address is required' };
  }

  if (/[\r\n\0]/.test(rawEmail)) {
    return { valid: false, message: 'Valid email address is required' };
  }

  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || normalized.length > 254) {
    return { valid: false, message: 'Valid email address is required' };
  }

  const atIndex = normalized.indexOf('@');
  if (atIndex <= 0 || atIndex > 64 || !EMAIL_REGEX.test(normalized)) {
    return { valid: false, message: 'Valid email address is required' };
  }

  return { valid: true, email: normalized };
}

export function validateOtpFormat(rawOtp) {
  if (typeof rawOtp !== 'string') return false;
  return OTP_REGEX.test(rawOtp.trim());
}

export function validateResetTokenFormat(rawToken) {
  if (typeof rawToken !== 'string') return false;
  return RESET_TOKEN_REGEX.test(rawToken.trim());
}

/**
 * Enforces password complexity and bcrypt's 72-byte ceiling.
 */
export function validatePasswordStrength(rawPassword, normalizedEmail = '') {
  if (typeof rawPassword !== 'string') {
    return { valid: false, message: 'New password is required' };
  }

  if (rawPassword.includes('\0') || rawPassword !== rawPassword.trim()) {
    return {
      valid: false,
      message: 'Password cannot contain null bytes or leading/trailing whitespace',
    };
  }

  if (rawPassword.length < 8) {
    return {
      valid: false,
      message: 'Password must be at least 8 characters long',
    };
  }

  // bcrypt silently truncates inputs beyond 72 UTF-8 bytes
  if (Buffer.byteLength(rawPassword, 'utf8') > 72) {
    return {
      valid: false,
      message: 'Password must not exceed 72 bytes',
    };
  }

  if (
    !/[a-z]/.test(rawPassword) ||
    !/[A-Z]/.test(rawPassword) ||
    !/[0-9]/.test(rawPassword) ||
    !/[^A-Za-z0-9]/.test(rawPassword)
  ) {
    return {
      valid: false,
      message:
        'Password must include at least one uppercase letter, one lowercase letter, one number, and one special character',
    };
  }

  const lower = rawPassword.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    return {
      valid: false,
      message: 'Password is too common. Please choose a stronger password',
    };
  }

  if (normalizedEmail) {
    const localPart = normalizedEmail.split('@')[0];
    if (localPart && localPart.length >= 4 && lower.includes(localPart)) {
      return {
        valid: false,
        message: 'Password must not contain your email username',
      };
    }
  }

  return { valid: true };
}

export function generateNumericOtp() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function hashOtp(userId, normalizedEmail, otp) {
  return crypto
    .createHmac('sha256', getOtpKey())
    .update(`otp:${String(userId)}:${normalizedEmail}:${otp}`)
    .digest('hex');
}

export function hashResetToken(userId, normalizedEmail, resetToken) {
  return crypto
    .createHmac('sha256', getOtpKey())
    .update(`reset:${String(userId)}:${normalizedEmail}:${resetToken.toLowerCase()}`)
    .digest('hex');
}

export function timingSafeEqualHex(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  if (hexA.length !== hexB.length || hexA.length === 0 || hexA.length % 2 !== 0) {
    return false;
  }

  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Looks up a user by canonical email across all roles, falling back to anchored
 * case-insensitive match for legacy records stored with mixed casing.
 */
export async function findUserByNormalizedEmail(UserModel, normalizedEmail) {
  const exact = await UserModel.findOne({ email: normalizedEmail });
  if (exact) return exact;

  return UserModel.findOne({
    email: { $regex: `^${escapeRegExp(normalizedEmail)}$`, $options: 'i' },
  });
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
