function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

export function requireRole(...allowedRoles) {
  return function roleAuthorization(req, res, next) {
    if (!req.user) {
      return next(createError("Authentication required", 401));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(createError("Forbidden", 403));
    }

    return next();
  };
}
