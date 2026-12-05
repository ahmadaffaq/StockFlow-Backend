const COOKIE_NAME = 'stockflow_token';

function options() {
  const production = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'lax',
    path: '/api',
    maxAge: 24 * 60 * 60 * 1000
  };
}

function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, options());
}

function clearAuthCookie(res) {
  const { maxAge, ...clearOptions } = options();
  res.clearCookie(COOKIE_NAME, clearOptions);
}

module.exports = { COOKIE_NAME, setAuthCookie, clearAuthCookie };
