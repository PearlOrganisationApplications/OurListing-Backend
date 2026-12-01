import crypto from 'node:crypto';
import User from '../models/User.js';
import PasswordResetOtp from '../models/PasswordResetOtp.js';
import RateLimitBucket from '../models/RateLimitBucket.js';
import emailService from './email.service.js';
import { consumeRateLimit, refundRateLimit } from '../middlewares/rateLimit.middleware.js';
import {
  findUserByNormalizedEmail,
  generateNumericOtp,
  generateResetToken,
  hashOtp,
  hashResetToken,
  normalizeAndValidateEmail,
  timingSafeEqualHex,
  validateOtpFormat,
  validatePasswordStrength,
  validateResetTokenFormat,
} from '../utils/authSecurity.js';

function clampInt(rawValue, defaultValue, min, max) {
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(max, Math.max(min, parsed));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPasswordResetService({
  UserModel = User,
  OtpModel = PasswordResetOtp,
  RateLimitModel = RateLimitBucket,
  mailer = emailService,
  nowFn = () => new Date(),
  sleepFn = defaultSleep,
  env = process.env,
} = {}) {
  const otpExpiryMinutes = clampInt(env.OTP_EXPIRY_MINUTES, 10, 3, 30);
  const resetTokenExpiryMinutes = clampInt(env.RESET_TOKEN_EXPIRY_MINUTES, 15, 5, 30);
  const otpMaxAttempts = clampInt(env.OTP_MAX_ATTEMPTS, 5, 3, 10);
  const resendCooldownSeconds = clampInt(env.OTP_RESEND_COOLDOWN_SECONDS, 60, 10, 300);

  const otpTtlMs = otpExpiryMinutes * 60 * 1000;
  const resetTokenTtlMs = resetTokenExpiryMinutes * 60 * 1000;
  const cooldownMs = resendCooldownSeconds * 1000;
  const hourlyWindowMs = 60 * 60 * 1000;
  const verifyWindowMs = 15 * 60 * 1000;
  const resetWindowMs = 15 * 60 * 1000;

  async function requestPasswordReset({ email }) {
    const emailCheck = normalizeAndValidateEmail(email);
    if (!emailCheck.valid) {
      return {
        status: 400,
        body: { success: false, message: emailCheck.message },
      };
    }

    // Fail closed before user lookup so unconfigured SMTP never reveals account existence
    if (!mailer.isConfigured()) {
      return {
        status: 503,
        body: {
          success: false,
          message: 'Password reset email service is not configured. Please contact support.',
        },
      };
    }

    const normalizedEmail = emailCheck.email;
    const now = nowFn();
    const cooldownKey = `forgot:cooldown:${normalizedEmail}`;
    const hourlyKey = `forgot:hour:${normalizedEmail}`;

    // Rate-limit uniformly regardless of whether an account exists to prevent email enumeration
    const cooldownCheck = await consumeRateLimit({
      RateLimitModel,
      key: cooldownKey,
      limit: 1,
      windowMs: cooldownMs,
      now,
    });

    if (!cooldownCheck.allowed) {
      return {
        status: 429,
        headers: { 'Retry-After': String(cooldownCheck.retryAfterSeconds) },
        body: {
          success: false,
          message: `Please wait ${cooldownCheck.retryAfterSeconds} seconds before requesting another OTP.`,
        },
      };
    }

    const hourlyCheck = await consumeRateLimit({
      RateLimitModel,
      key: hourlyKey,
      limit: 5,
      windowMs: hourlyWindowMs,
      now,
    });

    if (!hourlyCheck.allowed) {
      return {
        status: 429,
        headers: { 'Retry-After': String(hourlyCheck.retryAfterSeconds) },
        body: {
          success: false,
          message: 'Too many password reset requests for this email. Please try again later.',
        },
      };
    }

    const startedAt = Date.now();
    const user = await findUserByNormalizedEmail(UserModel, normalizedEmail);

    if (!user) {
      // Mitigate timing side-channel differences between registered and unregistered emails
      hashOtp('000000000000000000000000', normalizedEmail, '000000');
      const targetFloorMs = 200 + crypto.randomInt(0, 120);
      const elapsed = Date.now() - startedAt;
      if (elapsed < targetFloorMs) {
        await sleepFn(targetFloorMs - elapsed);
      }

      return {
        status: 200,
        body: {
          success: true,
          message: 'If an account with that email exists, a verification OTP has been sent.',
        },
      };
    }

    const otp = generateNumericOtp();
    const otpHash = hashOtp(user._id, normalizedEmail, otp);
    const otpExpiresAt = new Date(now.getTime() + otpTtlMs);

    await OtpModel.findOneAndUpdate(
      { userId: user._id },
      {
        $set: {
          userId: user._id,
          email: normalizedEmail,
          otpHash,
          attempts: 0,
          maxAttempts: otpMaxAttempts,
          locked: false,
          otpExpiresAt,
          verifiedAt: null,
          resetTokenHash: null,
          resetTokenExpiresAt: null,
          consumedAt: null,
          expiresAt: otpExpiresAt,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    try {
      await mailer.sendPasswordResetOtp({
        to: user.email.trim(),
        name: user.name,
        otp,
        expiryMinutes: otpExpiryMinutes,
      });
    } catch (error) {
      console.error('[ForgotPassword] Failed to send OTP email:', error.message);
      await OtpModel.deleteOne({ userId: user._id, otpHash }).catch(() => { });
      await refundRateLimit({ RateLimitModel, key: cooldownKey }).catch(() => { });
    }

    return {
      status: 200,
      body: {
        success: true,
        message: 'If an account with that email exists, a verification OTP has been sent.',
      },
    };
  }

  async function verifyPasswordResetOtp({ email, otp }) {
    const emailCheck = normalizeAndValidateEmail(email);
    if (!emailCheck.valid) {
      return {
        status: 400,
        body: { success: false, message: emailCheck.message },
      };
    }

    if (!validateOtpFormat(otp)) {
      return {
        status: 400,
        body: { success: false, message: 'A valid 6-digit OTP is required' },
      };
    }

    const normalizedEmail = emailCheck.email;
    const cleanOtp = otp.trim();
    const now = nowFn();

    const verifyLimit = await consumeRateLimit({
      RateLimitModel,
      key: `verify:email:${normalizedEmail}`,
      limit: 10,
      windowMs: verifyWindowMs,
      now,
    });

    if (!verifyLimit.allowed) {
      return {
        status: 429,
        headers: { 'Retry-After': String(verifyLimit.retryAfterSeconds) },
        body: {
          success: false,
          message: 'Too many OTP verification attempts. Please request a new OTP later.',
        },
      };
    }

    const user = await findUserByNormalizedEmail(UserModel, normalizedEmail);
    if (!user) {
      timingSafeEqualHex(
        hashOtp('000000000000000000000000', normalizedEmail, cleanOtp),
        '0'.repeat(64)
      );
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired OTP' },
      };
    }

    // Atomically reserve an attempt slot so concurrent requests cannot bypass maxAttempts
    const record = await OtpModel.findOneAndUpdate(
      {
        userId: user._id,
        email: normalizedEmail,
        verifiedAt: null,
        consumedAt: null,
        locked: false,
        otpHash: { $ne: null },
        otpExpiresAt: { $gt: now },
        $expr: { $lt: ['$attempts', '$maxAttempts'] },
      },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' }
    );

    if (!record) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired OTP' },
      };
    }

    const candidateHash = hashOtp(user._id, normalizedEmail, cleanOtp);
    const isMatch = timingSafeEqualHex(record.otpHash, candidateHash);

    if (!isMatch) {
      if (record.attempts >= record.maxAttempts) {
        await OtpModel.updateOne(
          { _id: record._id, verifiedAt: null },
          { $set: { locked: true, otpHash: null } }
        );
      }

      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired OTP' },
      };
    }

    const resetToken = generateResetToken();
    const resetTokenHash = hashResetToken(user._id, normalizedEmail, resetToken);
    const resetTokenExpiresAt = new Date(now.getTime() + resetTokenTtlMs);

    // Atomically consume the OTP hash so concurrent winning requests cannot mint multiple tokens
    const verifiedRecord = await OtpModel.findOneAndUpdate(
      {
        _id: record._id,
        verifiedAt: null,
        consumedAt: null,
        locked: false,
        otpHash: record.otpHash,
      },
      {
        $set: {
          verifiedAt: now,
          otpHash: null,
          resetTokenHash,
          resetTokenExpiresAt,
          expiresAt: resetTokenExpiresAt,
        },
      },
      { returnDocument: 'after' }
    );

    if (!verifiedRecord) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired OTP' },
      };
    }

    return {
      status: 200,
      body: {
        success: true,
        message: 'OTP verified successfully',
        resetToken,
        expiresInMinutes: resetTokenExpiryMinutes,
      },
    };
  }

  async function resetPasswordWithToken({
    email,
    resetToken,
    newPassword,
    confirmPassword,
    password,
  }) {
    const emailCheck = normalizeAndValidateEmail(email);
    if (!emailCheck.valid) {
      return {
        status: 400,
        body: { success: false, message: emailCheck.message },
      };
    }

    if (!validateResetTokenFormat(resetToken)) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired reset token' },
      };
    }

    if (newPassword !== undefined && password !== undefined && newPassword !== password) {
      return {
        status: 400,
        body: { success: false, message: 'Conflicting password fields provided' },
      };
    }

    const resolvedPassword = newPassword !== undefined ? newPassword : password;
    const normalizedEmail = emailCheck.email;

    const passwordCheck = validatePasswordStrength(resolvedPassword, normalizedEmail);
    if (!passwordCheck.valid) {
      return {
        status: 400,
        body: { success: false, message: passwordCheck.message },
      };
    }

    if (confirmPassword !== undefined && confirmPassword !== resolvedPassword) {
      return {
        status: 400,
        body: { success: false, message: 'Passwords do not match' },
      };
    }

    const now = nowFn();
    const resetLimit = await consumeRateLimit({
      RateLimitModel,
      key: `reset:email:${normalizedEmail}`,
      limit: 10,
      windowMs: resetWindowMs,
      now,
    });

    if (!resetLimit.allowed) {
      return {
        status: 429,
        headers: { 'Retry-After': String(resetLimit.retryAfterSeconds) },
        body: {
          success: false,
          message: 'Too many password reset attempts. Please try again later.',
        },
      };
    }

    const user = await findUserByNormalizedEmail(UserModel, normalizedEmail);
    if (!user) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired reset token' },
      };
    }

    const cleanToken = resetToken.trim();
    const candidateTokenHash = hashResetToken(user._id, normalizedEmail, cleanToken);

    const activeRecord = await OtpModel.findOne({
      userId: user._id,
      email: normalizedEmail,
      resetTokenHash: candidateTokenHash,
      verifiedAt: { $ne: null },
      consumedAt: null,
      resetTokenExpiresAt: { $gt: now },
    });

    if (!activeRecord || !timingSafeEqualHex(activeRecord.resetTokenHash, candidateTokenHash)) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired reset token' },
      };
    }

    const isSamePassword = await user.matchPassword(resolvedPassword);
    if (isSamePassword) {
      return {
        status: 400,
        body: {
          success: false,
          message: 'New password must be different from your current password',
        },
      };
    }

    const consumed = await OtpModel.findOneAndUpdate(
      {
        _id: activeRecord._id,
        userId: user._id,
        resetTokenHash: candidateTokenHash,
        verifiedAt: { $ne: null },
        consumedAt: null,
        resetTokenExpiresAt: { $gt: nowFn() },
      },
      {
        $set: {
          consumedAt: nowFn(),
          resetTokenHash: null,
        },
      },
      { returnDocument: 'after' }
    );

    if (!consumed) {
      return {
        status: 400,
        body: { success: false, message: 'Invalid or expired reset token' },
      };
    }

    try {
      user.password = resolvedPassword;
      await user.save();
    } catch (error) {
      await OtpModel.updateOne(
        { _id: consumed._id },
        { $set: { consumedAt: null, resetTokenHash: candidateTokenHash } }
      ).catch(() => { });
      throw error;
    }

    await OtpModel.deleteOne({ _id: consumed._id }).catch(() => { });

    if (mailer.isConfigured()) {
      try {
        await mailer.sendPasswordResetConfirmation({
          to: user.email.trim(),
          name: user.name,
        });
      } catch (error) {
        console.error('[ResetPassword] Failed to send confirmation email:', error.message);
      }
    }

    return {
      status: 200,
      body: {
        success: true,
        message: 'Password reset successfully. Please log in with your new password.',
      },
    };
  }

  return {
    requestPasswordReset,
    verifyPasswordResetOtp,
    resetPasswordWithToken,
  };
}

const passwordResetService = createPasswordResetService();

export default passwordResetService;
