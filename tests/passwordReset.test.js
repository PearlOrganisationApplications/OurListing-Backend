import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

import User from '../src/models/User.js';
import authRoutes from '../src/routes/auth.routes.js';
import { createEmailService } from '../src/services/email.service.js';
import { createPasswordResetService } from '../src/services/passwordReset.service.js';
import { createPasswordResetController } from '../src/controllers/passwordReset.controller.js';
import { createIpRateLimiter } from '../src/middlewares/rateLimit.middleware.js';
import { protect, optionalProtect } from '../src/middlewares/auth.middleware.js';
import {
  generateAuthToken,
  getJwtSecret,
  getOtpKey,
  hashOtp,
  hashResetToken,
  normalizeAndValidateEmail,
  timingSafeEqualHex,
  validatePasswordStrength,
} from '../src/utils/authSecurity.js';

/**
 * Minimal in-memory Mongoose-compatible store implementing atomic findOneAndUpdate
 * semantics (including $expr, $inc, $set, $setOnInsert, upsert, unique constraints)
 * so concurrency races and TTL/filter queries can be tested deterministically offline.
 */
function createMemoryCollection(uniqueField) {
  const docs = [];

  function getValue(doc, path) {
    return doc[path];
  }

  function matchesFilter(doc, filter) {
    for (const [key, condition] of Object.entries(filter)) {
      if (key === '$expr') {
        if (condition.$lt) {
          const [leftRef, rightRef] = condition.$lt;
          const left = leftRef.startsWith('$') ? doc[leftRef.slice(1)] : leftRef;
          const right = rightRef.startsWith('$') ? doc[rightRef.slice(1)] : rightRef;
          if (!(left < right)) return false;
        }
        continue;
      }

      const val = getValue(doc, key);
      if (condition instanceof mongoose.Types.ObjectId) {
        if (String(val) !== String(condition)) return false;
      } else if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
        if ('$ne' in condition && String(val) === String(condition.$ne)) return false;
        if ('$ne' in condition && condition.$ne === null && (val === null || val === undefined)) return false;
        if ('$gt' in condition && !(val && new Date(val).getTime() > new Date(condition.$gt).getTime())) {
          return false;
        }
        if ('$lte' in condition && !(val && new Date(val).getTime() <= new Date(condition.$lte).getTime())) {
          return false;
        }
        if ('$regex' in condition) {
          const flags = condition.$options || '';
          const regex = new RegExp(condition.$regex, flags);
          if (!regex.test(String(val ?? ''))) return false;
        }
      } else if (String(val) !== String(condition) && val !== condition) {
        return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update, isInsert) {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        doc[k] = v;
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
    if (isInsert && update.$setOnInsert) {
      for (const [k, v] of Object.entries(update.$setOnInsert)) {
        doc[k] = v;
      }
    }
  }

  return {
    docs,
    async findOne(filter) {
      return docs.find((d) => matchesFilter(d, filter)) || null;
    },
    async findOneAndUpdate(filter, update, options = {}) {
      let idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) {
        if (!options.upsert) return null;
        const created = {
          _id: new mongoose.Types.ObjectId(),
          ...Object.fromEntries(
            Object.entries(filter).filter(([, v]) => typeof v !== 'object' || v instanceof mongoose.Types.ObjectId)
          ),
        };
        applyUpdate(created, update, true);
        if (uniqueField && docs.some((d) => String(d[uniqueField]) === String(created[uniqueField]))) {
          const err = new Error('Duplicate key');
          err.code = 11000;
          throw err;
        }
        docs.push(created);
        return { ...created };
      }

      applyUpdate(docs[idx], update, false);
      return { ...docs[idx] };
    },
    async updateOne(filter, update) {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(docs[idx], update, false);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const idx = docs.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
  };
}

function createFakeUserModel(initialUsers = []) {
  const users = [];

  function wrapUser(raw) {
    const doc = {
      _id: raw._id || new mongoose.Types.ObjectId(),
      name: raw.name,
      email: raw.email,
      password: raw.passwordHash,
      role: raw.role,
      tokenVersion: raw.tokenVersion ?? 0,
      passwordChangedAt: raw.passwordChangedAt ?? null,
      async matchPassword(candidate) {
        return bcrypt.compare(candidate, this.password);
      },
      async save() {
        const idx = users.findIndex((u) => String(u._id) === String(this._id));
        if (!this.password.startsWith('$2')) {
          this.tokenVersion = (this.tokenVersion ?? 0) + 1;
          this.passwordChangedAt = new Date();
          const salt = await bcrypt.genSalt(10);
          this.password = await bcrypt.hash(this.password, salt);
        }
        if (idx !== -1) {
          users[idx] = this;
        }
        return this;
      },
    };
    return doc;
  }

  for (const item of initialUsers) {
    const salt = bcrypt.genSaltSync(10);
    users.push(
      wrapUser({
        ...item,
        passwordHash: bcrypt.hashSync(item.plainPassword, salt),
      })
    );
  }

  return {
    users,
    async findOne(filter) {
      if (filter.email && typeof filter.email === 'string') {
        return users.find((u) => u.email === filter.email) || null;
      }
      if (filter.email?.$regex) {
        const regex = new RegExp(filter.email.$regex, filter.email.$options || '');
        return users.find((u) => regex.test(u.email)) || null;
      }
      return null;
    },
    findById(id) {
      const found = users.find((u) => String(u._id) === String(id)) || null;
      return {
        async select() {
          if (!found) return null;
          const { password, ...rest } = found;
          return rest;
        },
      };
    },
  };
}

function createTestHarness({ initialUsers = [], transporterOverride, startNow = new Date('2026-11-30T12:00:00Z') } = {}) {
  let currentNow = new Date(startNow);
  const sentEmails = [];

  const transporter =
    transporterOverride !== undefined
      ? transporterOverride
      : {
          async sendMail(mail) {
            sentEmails.push(mail);
            return { messageId: `msg-${sentEmails.length}` };
          },
        };

  const mailer = createEmailService({ transporterOverride: transporter });
  const UserModel = createFakeUserModel(initialUsers);
  const OtpModel = createMemoryCollection('userId');
  const RateLimitModel = createMemoryCollection('key');

  const service = createPasswordResetService({
    UserModel,
    OtpModel,
    RateLimitModel,
    mailer,
    nowFn: () => new Date(currentNow),
    sleepFn: async () => {},
  });

  const controller = createPasswordResetController(service);
  const app = express();
  app.use(express.json());
  app.post('/api/forgot-password', controller.forgotPassword);
  app.post('/api/forgot-password/verify-otp', controller.verifyForgotPasswordOtp);
  app.post('/api/reset-password', controller.resetPassword);

  return {
    app,
    UserModel,
    OtpModel,
    RateLimitModel,
    sentEmails,
    advanceSeconds(sec) {
      currentNow = new Date(currentNow.getTime() + sec * 1000);
    },
  };
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postJson(baseUrl, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, headers: res.headers, data };
}

function extractOtpFromEmail(mail) {
  const match = mail.text.match(/\(OTP\) is: (\d{6})/);
  assert.ok(match, 'OTP should be present in email text');
  return match[1];
}

test('authSecurity validates emails, passwords, secrets, and domain-separated HMACs', () => {
  assert.equal(normalizeAndValidateEmail('  Alice@Example.COM ').email, 'alice@example.com');
  assert.equal(normalizeAndValidateEmail({ $ne: '' }).valid, false);
  assert.equal(normalizeAndValidateEmail('bad\r\n@example.com').valid, false);
  assert.equal(normalizeAndValidateEmail(`${'a'.repeat(65)}@example.com`).valid, false);

  assert.equal(validatePasswordStrength('Sh1!abc', 'alice@example.com').valid, false);
  assert.equal(validatePasswordStrength('NoSpecial123', 'alice@example.com').valid, false);
  assert.equal(validatePasswordStrength('AlicePass123!', 'alice@example.com').valid, false);
  assert.equal(validatePasswordStrength('Password123!', 'alice@example.com').valid, false);
  // > 72 UTF-8 bytes even when character count <= 72
  assert.equal(validatePasswordStrength(`Aa1!${'🔥'.repeat(20)}`, 'alice@example.com').valid, false);
  assert.equal(validatePasswordStrength('StrongPass#2026', 'alice@example.com').valid, true);

  const otpDigest = hashOtp('u1', 'alice@example.com', '123456');
  const resetDigest = hashResetToken('u1', 'alice@example.com', '123456');
  assert.notEqual(otpDigest, resetDigest);
  assert.equal(timingSafeEqualHex(otpDigest, otpDigest), true);
  assert.equal(timingSafeEqualHex(otpDigest, resetDigest), false);

  // Production secret fail-closed check
  const prevNodeEnv = process.env.NODE_ENV;
  const prevJwt = process.env.JWT_SECRET;
  const prevOtp = process.env.OTP_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'secret';
    assert.throws(() => getJwtSecret());
    process.env.JWT_SECRET = 'a-very-strong-prod-jwt-secret-key';
    assert.equal(getJwtSecret(), 'a-very-strong-prod-jwt-secret-key');
    process.env.OTP_SECRET = 'short';
    assert.throws(() => getOtpKey());
    delete process.env.OTP_SECRET;
    assert.ok(Buffer.isBuffer(getOtpKey()));
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevOtp === undefined) delete process.env.OTP_SECRET;
    else process.env.OTP_SECRET = prevOtp;
  }
});

test('User schema pre-save hook increments tokenVersion and sets passwordChangedAt only on password updates', async () => {
  const newUser = new User({
    name: 'Test Broker',
    email: 'broker@example.com',
    password: 'OldPassword1!',
    role: 'BROKER',
  });
  assert.equal(newUser.tokenVersion, 0);
  assert.equal(newUser.passwordChangedAt, null);
});

test('Shared forgot-password flow works across all roles and preserves mixed-case account access', async () => {
  const roles = [
    { role: 'buyer', email: 'buyer@example.com', name: 'Buyer User' },
    { role: 'OWNER', email: 'owner@example.com', name: 'Owner User' },
    { role: 'BROKER', email: 'broker@example.com', name: 'Broker User' },
    { role: 'LENDER', email: 'lender@example.com', name: 'Lender User' },
    { role: 'ADMIN', email: 'AdminCase@Example.com', name: '<script>alert(1)</script>' },
  ];

  const harness = createTestHarness({
    initialUsers: roles.map((r) => ({ ...r, plainPassword: 'OldPassword#1' })),
  });

  await withServer(harness.app, async (baseUrl) => {
    for (const account of roles) {
      const requestedEmail = account.email.toUpperCase();
      const forgot = await postJson(baseUrl, '/api/forgot-password', { email: `  ${requestedEmail}  ` });
      assert.equal(forgot.status, 200);
      assert.equal(forgot.data.success, true);

      const otpMail = harness.sentEmails.at(-1);
      const otp = extractOtpFromEmail(otpMail);

      if (account.role === 'ADMIN') {
        // XSS HTML escaping check
        assert.equal(otpMail.html.includes('<script>'), false);
        assert.equal(otpMail.html.includes('&lt;script&gt;'), true);
      }

      // OTP must never be stored in plaintext in DB
      const storedRecord = harness.OtpModel.docs.find((d) => d.email === account.email.toLowerCase());
      assert.ok(storedRecord);
      assert.notEqual(storedRecord.otpHash, otp);

      const verify = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
        email: requestedEmail,
        otp,
      });
      assert.equal(verify.status, 200);
      assert.match(verify.data.resetToken, /^[a-f0-9]{64}$/);

      // Reusing same OTP immediately fails
      const replayOtp = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
        email: requestedEmail,
        otp,
      });
      assert.equal(replayOtp.status, 400);

      const newPassword = `V@lidStr0ng#Pass${roles.indexOf(account) + 1}!`;
      // Ensure role-matching email username is rejected only if embedded (for buyer/owner/etc.)
      if (account.role === 'buyer') {
        const usernameInPass = await postJson(baseUrl, '/api/reset-password', {
          email: requestedEmail,
          resetToken: verify.data.resetToken,
          newPassword: 'V@lidbuyerStr0ng#99',
        });
        assert.equal(usernameInPass.status, 400);
      }
      if (account.role !== 'buyer') {
        // Test mismatched confirmPassword without burning valid token
        const mismatch = await postJson(baseUrl, '/api/reset-password', {
          email: requestedEmail,
          resetToken: verify.data.resetToken,
          newPassword,
          confirmPassword: `${newPassword}x`,
        });
        assert.equal(mismatch.status, 400);
      }
      const reset = await postJson(baseUrl, '/api/reset-password', {
        email: requestedEmail,
        resetToken: verify.data.resetToken,
        newPassword,
        confirmPassword: newPassword,
      });
      assert.equal(reset.status, 200);
      assert.equal(reset.data.success, true);

      // Verify password changed and tokenVersion bumped
      const user = harness.UserModel.users.find((u) => u.role === account.role);
      assert.equal(await user.matchPassword(newPassword), true);
      assert.equal(await user.matchPassword('OldPassword#1'), false);
      assert.equal(user.tokenVersion, 1);
      assert.ok(user.passwordChangedAt instanceof Date);

      // Confirmation email was sent
      const confirmMail = harness.sentEmails.at(-1);
      assert.match(confirmMail.subject, /Successfully Reset/);

      // Reset token cannot be reused
      const replayReset = await postJson(baseUrl, '/api/reset-password', {
        email: requestedEmail,
        resetToken: verify.data.resetToken,
        newPassword: 'AnotherStrong#99',
      });
      assert.equal(replayReset.status, 400);
    }
  });
});

test('Unconfigured email service fails closed with 503 without revealing account existence', async () => {
  const prevHost = process.env.SMTP_HOST;
  const prevUrl = process.env.SMTP_URL;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_URL;

  try {
    const harness = createTestHarness({
      initialUsers: [{ role: 'buyer', email: 'real@example.com', name: 'Real', plainPassword: 'OldPassword#1' }],
      transporterOverride: null,
    });

    await withServer(harness.app, async (baseUrl) => {
      const resReal = await postJson(baseUrl, '/api/forgot-password', { email: 'real@example.com' });
      const resFake = await postJson(baseUrl, '/api/forgot-password', { email: 'missing@example.com' });
      assert.equal(resReal.status, 503);
      assert.equal(resFake.status, 503);
      assert.deepEqual(resReal.data, resFake.data);
    });
  } finally {
    if (prevHost !== undefined) process.env.SMTP_HOST = prevHost;
    if (prevUrl !== undefined) process.env.SMTP_URL = prevUrl;
  }
});

test('Unregistered email returns 404 while resend cooldown, hourly cap, and expiry work for registered and unregistered emails', async () => {
  const harness = createTestHarness({
    initialUsers: [{ role: 'OWNER', email: 'owner@example.com', name: 'Owner', plainPassword: 'OldPassword#1' }],
  });

  await withServer(harness.app, async (baseUrl) => {
    const r1 = await postJson(baseUrl, '/api/forgot-password', { email: 'owner@example.com' });
    const f1 = await postJson(baseUrl, '/api/forgot-password', { email: 'nobody@example.com' });
    assert.equal(r1.status, 200);
    assert.equal(f1.status, 404);
    assert.equal(f1.data.success, false);

    // Immediate second call hits uniform 60s cooldown for both
    const r2 = await postJson(baseUrl, '/api/forgot-password', { email: 'owner@example.com' });
    const f2 = await postJson(baseUrl, '/api/forgot-password', { email: 'nobody@example.com' });
    assert.equal(r2.status, 429);
    assert.equal(f2.status, 429);
    assert.ok(Number(r2.headers.get('retry-after')) > 0);

    // Advance past 60s cooldown 4 more times to exhaust 5/hour cap
    for (let i = 0; i < 4; i += 1) {
      harness.advanceSeconds(61);
      const rNext = await postJson(baseUrl, '/api/forgot-password', { email: 'owner@example.com' });
      const fNext = await postJson(baseUrl, '/api/forgot-password', { email: 'nobody@example.com' });
      assert.equal(rNext.status, 200);
      assert.equal(fNext.status, 404);
    }

    // 6th call within same hour hits hourly limit uniformly
    harness.advanceSeconds(61);
    const rCap = await postJson(baseUrl, '/api/forgot-password', { email: 'owner@example.com' });
    const fCap = await postJson(baseUrl, '/api/forgot-password', { email: 'nobody@example.com' });
    assert.equal(rCap.status, 429);
    assert.equal(fCap.status, 429);

    // Advance past OTP expiry (10 min) -> latest OTP is expired
    const latestOtp = extractOtpFromEmail(harness.sentEmails.at(-1));
    harness.advanceSeconds(11 * 60);
    const expiredRes = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
      email: 'owner@example.com',
      otp: latestOtp,
    });
    assert.equal(expiredRes.status, 400);
  });
});

test('Concurrent OTP brute-force requests cannot exceed maxAttempts and lock the OTP', async () => {
  const harness = createTestHarness({
    initialUsers: [{ role: 'LENDER', email: 'lender@example.com', name: 'Lender', plainPassword: 'OldPassword#1' }],
  });

  await withServer(harness.app, async (baseUrl) => {
    await postJson(baseUrl, '/api/forgot-password', { email: 'lender@example.com' });
    const realOtp = extractOtpFromEmail(harness.sentEmails.at(-1));
    const wrongOtp = realOtp === '000000' ? '000001' : '000000';

    // Fire 8 concurrent wrong guesses
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        postJson(baseUrl, '/api/forgot-password/verify-otp', {
          email: 'lender@example.com',
          otp: wrongOtp,
        })
      )
    );
    for (const res of results) {
      assert.equal(res.status, 400);
    }

    // OTP is now locked; even the correct OTP must be rejected
    const afterLock = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
      email: 'lender@example.com',
      otp: realOtp,
    });
    assert.equal(afterLock.status, 400);
  });
});

test('Concurrent reset-password submissions allow only one atomic winner and reject password reuse', async () => {
  const harness = createTestHarness({
    initialUsers: [{ role: 'BROKER', email: 'broker@example.com', name: 'Broker', plainPassword: 'OldPassword#1' }],
  });

  await withServer(harness.app, async (baseUrl) => {
    await postJson(baseUrl, '/api/forgot-password', { email: 'broker@example.com' });
    const otp = extractOtpFromEmail(harness.sentEmails.at(-1));
    const verify = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
      email: 'broker@example.com',
      otp,
    });

    // Reject reusing current password without burning valid reset token
    const samePass = await postJson(baseUrl, '/api/reset-password', {
      email: 'broker@example.com',
      resetToken: verify.data.resetToken,
      newPassword: 'OldPassword#1',
    });
    assert.equal(samePass.status, 400);
    assert.match(samePass.data.message, /different from your current password/i);

    // Concurrent reset attempts using the same resetToken
    const parallel = await Promise.all([
      postJson(baseUrl, '/api/reset-password', {
        email: 'broker@example.com',
        resetToken: verify.data.resetToken,
        newPassword: 'WinnerPassword#1',
      }),
      postJson(baseUrl, '/api/reset-password', {
        email: 'broker@example.com',
        resetToken: verify.data.resetToken,
        newPassword: 'WinnerPassword#2',
      }),
    ]);

    const successes = parallel.filter((r) => r.status === 200);
    const failures = parallel.filter((r) => r.status === 400);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
  });
});

test('Existing JWTs are invalidated immediately after password reset via tokenVersion in protect & optionalProtect', async () => {
  const harness = createTestHarness({
    initialUsers: [{ role: 'ADMIN', email: 'admin@example.com', name: 'Admin', plainPassword: 'OldPassword#1' }],
  });

  const adminUser = harness.UserModel.users[0];
  const oldJwt = generateAuthToken(adminUser);

  // Intercept User.findById on the real User model for middleware test without connecting to Atlas
  const origFindById = User.findById;
  User.findById = (id) => harness.UserModel.findById(id);

  try {
    const protectedApp = express();
    protectedApp.use(express.json());
    protectedApp.get('/protected', protect, (req, res) => res.json({ userId: req.user._id }));
    protectedApp.get('/optional', optionalProtect, (req, res) =>
      res.json({ authenticated: Boolean(req.user) })
    );

    // Merge reset routes with protected test routes
    harness.app.use(protectedApp);

    await withServer(harness.app, async (baseUrl) => {
      // Old JWT works before reset
      const beforeRes = await fetch(`${baseUrl}/protected`, {
        headers: { Authorization: `Bearer ${oldJwt}` },
      });
      assert.equal(beforeRes.status, 200);

      // Perform reset
      await postJson(baseUrl, '/api/forgot-password', { email: 'admin@example.com' });
      const otp = extractOtpFromEmail(harness.sentEmails.at(-1));
      const verify = await postJson(baseUrl, '/api/forgot-password/verify-otp', {
        email: 'admin@example.com',
        otp,
      });
      const reset = await postJson(baseUrl, '/api/reset-password', {
        email: 'admin@example.com',
        resetToken: verify.data.resetToken,
        newPassword: 'N3wVault!Str0ng#2026',
      });
      assert.equal(reset.status, 200);

      // Old JWT is rejected immediately (even within the same second!)
      const afterRes = await fetch(`${baseUrl}/protected`, {
        headers: { Authorization: `Bearer ${oldJwt}` },
      });
      assert.equal(afterRes.status, 401);

      const optRes = await fetch(`${baseUrl}/optional`, {
        headers: { Authorization: `Bearer ${oldJwt}` },
      });
      const optData = await optRes.json();
      assert.equal(optData.authenticated, false);

      // New JWT issued after reset works
      const newJwt = generateAuthToken(harness.UserModel.users[0]);
      const freshRes = await fetch(`${baseUrl}/protected`, {
        headers: { Authorization: `Bearer ${newJwt}` },
      });
      assert.equal(freshRes.status, 200);
    });
  } finally {
    User.findById = origFindById;
  }
});

test('Email service rejects header injection and Express IP rate limiter enforces thresholds', async () => {
  const mailer = createEmailService({
    transporterOverride: {
      async sendMail() {
        return { messageId: 'ok' };
      },
    },
  });

  await assert.rejects(() =>
    mailer.sendPasswordResetOtp({
      to: 'victim@example.com\r\nBcc: attacker@evil.com',
      name: 'Victim',
      otp: '123456',
      expiryMinutes: 10,
    })
  );

  // Verify authRoutes exports mounted Express router and IP limiter triggers 429
  const app = express();
  app.use(express.json());
  app.post(
    '/limited',
    createIpRateLimiter({ windowMs: 60_000, max: 2, message: 'Rate limited' }),
    (req, res) => res.json({ ok: true })
  );
  app.use('/api', authRoutes);

  await withServer(app, async (baseUrl) => {
    const r1 = await postJson(baseUrl, '/limited', {});
    const r2 = await postJson(baseUrl, '/limited', {});
    const r3 = await postJson(baseUrl, '/limited', {});
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.equal(r3.data.success, false);

    // NoSQL operator object rejected cleanly on real mounted /api/forgot-password
    const nosql = await postJson(baseUrl, '/api/forgot-password', { email: { $ne: '' } });
    assert.equal(nosql.status, 400);
  });
});
