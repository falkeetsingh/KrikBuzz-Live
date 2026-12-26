import { authenticateToken } from "../modules/auth/auth.service.js";

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function unauthorized(next) {
  return next(createError("Authentication required", 401));
}

export async function authenticate(req, res, next) {
  const authorization = req.get("authorization");
  const match =
    typeof authorization === "string" &&
    /^Bearer\s+(\S+)$/i.exec(authorization.trim());

  if (!match) {
    return unauthorized(next);
  }

  try {
    const { user } = await authenticateToken(match[1]);
    req.user = user;
    return next();
  } catch (error) {
    return next(createError(error.message, error.statusCode ?? 500));
  }
}
