/**
 * Auth Service — JWT refresh token rotation with family tracking and reuse detection.
 *
 * On login a new token family is created and an access token (15m) plus a
 * refresh token (7d) are issued. Every refresh rotates the token within the
 * same family. Reuse of an already rotated/revoked token indicates theft and
 * revokes the entire family.
 */

import crypto, { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma.js';

const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_DAYS = 7;
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_TTL_SECONDS = REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60;

export const AUTH_ERROR_CODES = {
  TOKEN_REUSE_DETECTED: 'TOKEN_REUSE_DETECTED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  INVALID_TOKEN: 'INVALID_TOKEN',
  MISSING_TOKEN: 'MISSING_TOKEN',
};

export class AuthError extends Error {
  constructor(message, code, statusCode = 401) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function getAccessSecret() {
  return process.env.JWT_ACCESS_SECRET || 'fallback_access_secret';
}

function getRefreshSecret() {
  return process.env.JWT_REFRESH_SECRET || 'fallback_refresh_secret';
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateFamilyId() {
  return randomUUID();
}

function buildAccessToken(user) {
  const userId = user.userId ?? user.id;
  return jwt.sign(
    {
      userId,
      tenantId: user.tenantId,
      type: 'access',
    },
    getAccessSecret(),
    { expiresIn: process.env.JWT_ACCESS_EXPIRATION || ACCESS_TOKEN_TTL },
  );
}

async function createRefreshTokenRecord(user, familyId, options = {}) {
  const userId = user.userId ?? user.id;
  const refreshToken = jwt.sign(
    {
      userId,
      tenantId: user.tenantId,
      familyId,
      type: 'refresh',
      jti: randomUUID(),
    },
    getRefreshSecret(),
    { expiresIn: process.env.JWT_REFRESH_EXPIRATION || `${REFRESH_TOKEN_TTL_DAYS}d` },
  );

  const tokenHash = hashToken(refreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

  await prisma.refreshToken.create({
    data: {
      userId,
      tenantId: user.tenantId,
      familyId,
      tokenHash,
      deviceInfo: options.deviceInfo ?? null,
      ipAddress: options.ipAddress ?? null,
      userAgent: options.userAgent ?? null,
      isActive: true,
      expiresAt,
    },
  });

  return { refreshToken, expiresAt, familyId };
}

/**
 * Issue a fresh token family for a user on login.
 */
async function login(user, options = {}) {
  const userId = user?.userId ?? user?.id;
  if (userId === undefined || userId === null) {
    throw new AuthError('User is required to issue tokens', 'INVALID_USER', 400);
  }

  const familyId = generateFamilyId();
  const { refreshToken, expiresAt } = await createRefreshTokenRecord(
    { userId, tenantId: user.tenantId },
    familyId,
    options,
  );
  const accessToken = buildAccessToken({ userId, tenantId: user.tenantId });

  return {
    accessToken,
    refreshToken,
    expiresAt,
    familyId,
    userId,
    tenantId: user.tenantId,
    accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
  };
}

/**
 * Rotate a refresh token. Detects reuse of revoked tokens and revokes the whole
 * token family in that case.
 */
async function rotateRefreshToken(refreshToken, options = {}) {
  if (!refreshToken || typeof refreshToken !== 'string') {
    throw new AuthError('Refresh token required', AUTH_ERROR_CODES.MISSING_TOKEN, 401);
  }

  const tokenHash = hashToken(refreshToken);
  const tokenRecord = await prisma.refreshToken.findUnique({
    where: { tokenHash },
  });

  if (!tokenRecord) {
    throw new AuthError('Invalid refresh token', AUTH_ERROR_CODES.INVALID_TOKEN, 401);
  }

  if (tokenRecord.revokedAt != null) {
    const now = new Date();
    await prisma.refreshToken.updateMany({
      where: { familyId: tokenRecord.familyId },
      data: { revokedAt: now, isActive: false },
    });

    throw new AuthError(
      'Refresh token reuse detected; token family revoked',
      AUTH_ERROR_CODES.TOKEN_REUSE_DETECTED,
      401,
    );
  }

  const now = new Date();
  const recordExpiresAt = tokenRecord.expiresAt ? new Date(tokenRecord.expiresAt) : null;
  if (recordExpiresAt && recordExpiresAt <= now) {
    throw new AuthError('Refresh token expired', AUTH_ERROR_CODES.TOKEN_EXPIRED, 401);
  }

  let decoded;
  try {
    decoded = jwt.verify(refreshToken, getRefreshSecret());
  } catch (error) {
    if (error?.name === 'TokenExpiredError') {
      throw new AuthError('Refresh token expired', AUTH_ERROR_CODES.TOKEN_EXPIRED, 401);
    }
    throw new AuthError('Invalid refresh token', AUTH_ERROR_CODES.INVALID_TOKEN, 401);
  }

  if (decoded.type !== 'refresh') {
    throw new AuthError('Invalid token type', AUTH_ERROR_CODES.INVALID_TOKEN, 401);
  }

  await prisma.refreshToken.update({
    where: { id: tokenRecord.id },
    data: {
      usedAt: now,
      revokedAt: now,
      isActive: false,
      lastUsedAt: now,
      ipAddress: options.ipAddress ?? tokenRecord.ipAddress ?? null,
      userAgent: options.userAgent ?? tokenRecord.userAgent ?? null,
    },
  });

  const newToken = await createRefreshTokenRecord(
    { userId: tokenRecord.userId, tenantId: tokenRecord.tenantId },
    tokenRecord.familyId,
    options,
  );
  const accessToken = buildAccessToken({
    userId: tokenRecord.userId,
    tenantId: tokenRecord.tenantId,
  });

  return {
    accessToken,
    refreshToken: newToken.refreshToken,
    expiresAt: newToken.expiresAt,
    familyId: tokenRecord.familyId,
    userId: tokenRecord.userId,
    tenantId: tokenRecord.tenantId,
    accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
  };
}

/**
 * Revoke the current refresh token (logout).
 */
async function logout(refreshToken) {
  if (!refreshToken || typeof refreshToken !== 'string') {
    return false;
  }

  const tokenHash = hashToken(refreshToken);
  await prisma.refreshToken.updateMany({
    where: { tokenHash },
    data: { revokedAt: new Date(), isActive: false },
  });

  return true;
}

async function revokeFamily(familyId) {
  if (!familyId) return 0;
  const result = await prisma.refreshToken.updateMany({
    where: { familyId },
    data: { revokedAt: new Date(), isActive: false },
  });
  return result.count;
}

const authService = {
  login,
  issueTokens: login,
  rotateRefreshToken,
  refresh: rotateRefreshToken,
  refreshToken: rotateRefreshToken,
  logout,
  revokeRefreshToken: logout,
  revokeFamily,
  hashToken,
  generateFamilyId,
  AuthError,
  AUTH_ERROR_CODES,
};

export { login, rotateRefreshToken };
export default authService;
