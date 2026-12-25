import express from 'express';
import cookieUtils from '../../lib/cookieUtils.js';
import authService, { AuthError, AUTH_ERROR_CODES } from '../../services/authService.js';

const router = express.Router();

const REFRESH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const REFRESH_COOKIE_PATH = '/api/v1/auth';

function refreshCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Strict',
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_COOKIE_MAX_AGE,
  };
}

function extractRefreshToken(req) {
  return (
    cookieUtils.getRefreshTokenFromCookie(req) ||
    req.body?.refreshToken ||
    null
  );
}

function getClientIp(req) {
  return req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ?? req.socket?.remoteAddress ?? null;
}

function requestContext(req) {
  return {
    ipAddress: getClientIp(req),
    userAgent: req.headers?.['user-agent'] ?? null,
  };
}

function handleError(res, error) {
  if (error instanceof AuthError) {
    return res.status(error.statusCode || 401).json({
      error: error.code,
      code: error.code,
      message: error.message,
    });
  }
  return res.status(500).json({ error: 'INTERNAL_ERROR', message: error.message });
}

router.post('/login', async (req, res) => {
  try {
    const user = req.user ?? {
      id: req.body?.userId ?? req.body?.id,
      tenantId: req.body?.tenantId ?? req.headers['x-tenant-id'],
    };
    if (user.id === undefined || user.id === null) {
      return res.status(400).json({ error: 'USER_REQUIRED' });
    }

    const result = await authService.login(user, requestContext(req));
    res.cookie('refreshToken', result.refreshToken, refreshCookieOptions());
    return res.json(result);
  } catch (error) {
    return handleError(res, error);
  }
});

router.post('/refresh', async (req, res) => {
  try {
    const token = extractRefreshToken(req);
    if (!token) {
      return res.status(401).json({
        error: AUTH_ERROR_CODES.MISSING_TOKEN,
        code: AUTH_ERROR_CODES.MISSING_TOKEN,
        message: 'Refresh token required',
      });
    }

    const result = await authService.rotateRefreshToken(token, requestContext(req));
    res.cookie('refreshToken', result.refreshToken, refreshCookieOptions());
    return res.json(result);
  } catch (error) {
    if (error instanceof AuthError && error.code === AUTH_ERROR_CODES.TOKEN_REUSE_DETECTED) {
      res.clearCookie('refreshToken', refreshCookieOptions());
    }
    return handleError(res, error);
  }
});

router.post('/logout', async (req, res) => {
  try {
    const token = extractRefreshToken(req);
    await authService.logout(token);
    res.clearCookie('refreshToken', refreshCookieOptions());
    return res.json({ ok: true });
  } catch (error) {
    return handleError(res, error);
  }
});

export default router;
