import jwt from "jsonwebtoken";
import prisma from "../config/database.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return next(createError("Authentication service is not configured", 500));
  }

  let payload;
  try {
    payload = jwt.verify(match[1], secret);
  } catch {
    return unauthorized(next);
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof payload.sub !== "string" ||
    !UUID_PATTERN.test(payload.sub)
  ) {
    return unauthorized(next);
  }

  let user;
  try {
    user = await prisma.appUser.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });
  } catch {
    return next(createError("Authentication service is unavailable", 500));
  }

  if (!user) {
    return unauthorized(next);
  }

  req.user = user;
  return next();
}
