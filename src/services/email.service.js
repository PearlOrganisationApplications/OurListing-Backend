import nodemailer from 'nodemailer';
import { escapeHtml } from '../utils/authSecurity.js';

function assertSafeHeaderValue(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid email header value for ${label}`);
  }
  return value.trim();
}

export function isEmailConfigured(env = process.env) {
  if (env.SMTP_URL && env.SMTP_URL.trim()) {
    return true;
  }

  const hasHost = Boolean(env.SMTP_HOST && env.SMTP_HOST.trim());
  if (!hasHost) {
    return false;
  }

  const hasAuth = Boolean(env.SMTP_USER && env.SMTP_USER.trim() && env.SMTP_PASS);
  const allowUnauthenticated = env.SMTP_ALLOW_UNAUTHENTICATED === 'true';
  return hasAuth || allowUnauthenticated;
}

function buildTransportOptions(env = process.env) {
  const timeouts = {
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  };

  if (env.SMTP_URL && env.SMTP_URL.trim()) {
    return {
      url: env.SMTP_URL.trim(),
      options: {
        ...timeouts,
        tls: { minVersion: 'TLSv1.2' },
      },
    };
  }

  const port = Number(env.SMTP_PORT || 587);
  const secure = env.SMTP_SECURE === 'true' || port === 465;

  const config = {
    host: env.SMTP_HOST.trim(),
    port,
    secure,
    pool: true,
    maxConnections: 5,
    maxMessages: 100,
    ...timeouts,
    tls: {
      minVersion: 'TLSv1.2',
    },
  };

  if (env.SMTP_USER && env.SMTP_USER.trim()) {
    config.auth = {
      user: env.SMTP_USER.trim(),
      pass: env.SMTP_PASS,
    };
  }

  return { url: null, options: config };
}

export function createEmailService({ transporterOverride = null, env = process.env } = {}) {
  let cachedTransporter = transporterOverride;
  let cachedSignature = null;

  const getSignature = () =>
    JSON.stringify([
      env.SMTP_URL || '',
      env.SMTP_HOST || '',
      env.SMTP_PORT || '',
      env.SMTP_SECURE || '',
      env.SMTP_USER || '',
      env.SMTP_PASS ? 'set' : '',
      env.SMTP_ALLOW_UNAUTHENTICATED || '',
    ]);

  const getTransporter = () => {
    if (transporterOverride) {
      return transporterOverride;
    }

    if (!isEmailConfigured(env)) {
      throw new Error('Email service is not configured.');
    }

    const signature = getSignature();
    if (!cachedTransporter || cachedSignature !== signature) {
      const { url, options } = buildTransportOptions(env);
      cachedTransporter = url
        ? nodemailer.createTransport(url, options)
        : nodemailer.createTransport(options);
      cachedSignature = signature;
    }

    return cachedTransporter;
  };

  const getFromAddress = () => {
    const rawFrom =
      (env.SMTP_FROM && env.SMTP_FROM.trim()) ||
      (env.SMTP_USER && env.SMTP_USER.trim()) ||
      'no-reply@ourlisting.local';
    return assertSafeHeaderValue(rawFrom, 'from');
  };

  const sendMailSafe = async ({ to, subject, text, html }) => {
    const safeTo = assertSafeHeaderValue(to, 'to');
    const safeSubject = assertSafeHeaderValue(subject, 'subject');
    const safeFrom = getFromAddress();
    const transporter = getTransporter();

    return transporter.sendMail({
      from: safeFrom,
      to: safeTo,
      subject: safeSubject,
      text,
      html,
    });
  };

  const sendPasswordResetOtp = async ({ to, name, otp, expiryMinutes }) => {
    const safeName = escapeHtml(name || 'User');
    const plainName = String(name || 'User').replace(/[\r\n\0]/g, ' ').trim();
    const subject = 'OurListing Password Reset Verification Code';

    const text = [
      `Hello ${plainName},`,
      '',
      'We received a request to reset the password for your OurListing account.',
      `Your one-time verification code (OTP) is: ${otp}`,
      '',
      `This code expires in ${expiryMinutes} minutes and can only be used once.`,
      'Do not share this code with anyone. OurListing support will never ask you for this code.',
      '',
      'If you did not request a password reset, you can safely ignore this email.',
    ].join('\n');

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; color: #1f2937; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="margin-top: 0; color: #111827;">Password Reset Verification</h2>
        <p>Hello ${safeName},</p>
        <p>We received a request to reset the password for your OurListing account. Use the verification code below to continue:</p>
        <div style="margin: 24px 0; padding: 16px; background-color: #f3f4f6; border-radius: 6px; text-align: center;">
          <span style="font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #111827;">${escapeHtml(otp)}</span>
        </div>
        <p>This code expires in <strong>${Number(expiryMinutes)} minutes</strong> and can only be used once.</p>
        <p style="font-size: 13px; color: #4b5563;">For your security, never share this code with anyone. If you did not request a password reset, you can safely ignore this email.</p>
      </div>
    `;

    return sendMailSafe({ to, subject, text, html });
  };

  const sendPasswordResetConfirmation = async ({ to, name }) => {
    const safeName = escapeHtml(name || 'User');
    const plainName = String(name || 'User').replace(/[\r\n\0]/g, ' ').trim();
    const subject = 'OurListing Password Successfully Reset';

    const text = [
      `Hello ${plainName},`,
      '',
      'Your OurListing account password was just reset, and all active sessions have been signed out.',
      'If you did not perform this change, please contact support immediately.',
    ].join('\n');

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; color: #1f2937; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 8px;">
        <h2 style="margin-top: 0; color: #111827;">Password Reset Confirmed</h2>
        <p>Hello ${safeName},</p>
        <p>Your OurListing account password has been updated, and any previously active sessions have been invalidated.</p>
        <p style="font-size: 13px; color: #4b5563;">If you did not perform this action, please contact support immediately.</p>
      </div>
    `;

    return sendMailSafe({ to, subject, text, html });
  };

  return {
    isConfigured: () => Boolean(transporterOverride) || isEmailConfigured(env),
    sendPasswordResetOtp,
    sendPasswordResetConfirmation,
  };
}

const emailService = createEmailService();

export default emailService;
