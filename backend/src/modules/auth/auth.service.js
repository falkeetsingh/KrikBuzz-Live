import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import prisma from "../../config/database.js";

const SALT_ROUNDS = 12;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;
const MAX_NAME_LENGTH = 80;
const JWT_ALGORITHM = "HS256";
const INVALID_CREDENTIALS_MESSAGE = "Invalid email or password";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

function validateSignupInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createError("Request body must be an object", 400);
  }

  if (typeof body.name !== "string" || body.name.trim().length === 0) {
    throw createError("Name is required", 400);
  }

  if (body.name.trim().length > MAX_NAME_LENGTH) {
    throw createError(`Name must not exceed ${MAX_NAME_LENGTH} characters`, 400);
  }

  if (
    typeof body.email !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(body.email))
  ) {
    throw createError("A valid email is required", 400);
  }

  if (
    typeof body.password !== "string" ||
    body.password.length < MIN_PASSWORD_LENGTH
  ) {
    throw createError(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      400,
    );
  }

  if (Buffer.byteLength(body.password, "utf8") > MAX_PASSWORD_BYTES) {
    throw createError(
      `Password must not exceed ${MAX_PASSWORD_BYTES} bytes`,
      400,
    );
  }

  return {
    name: body.name.trim(),
    email: normalizeEmail(body.email),
    password: body.password,
  };
}

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is required to sign authentication tokens");
  }

  return process.env.JWT_SECRET;
}

function authenticationError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

export async function authenticateToken(token) {
  if (typeof token !== "string" || token.length === 0) {
    throw authenticationError("Authentication required", 401);
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw authenticationError("Authentication service is not configured", 500);
  }

  let payload;
  try {
    payload = jwt.verify(token, secret, { algorithms: [JWT_ALGORITHM] });
  } catch {
    throw authenticationError("Authentication required", 401);
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof payload.sub !== "string" ||
    !UUID_PATTERN.test(payload.sub)
  ) {
    throw authenticationError("Authentication required", 401);
  }

  let user;
  try {
    user = await prisma.appUser.findUnique({
      where: { id: payload.sub.toLowerCase() },
      select: { id: true, name: true, email: true, role: true },
    });
  } catch {
    throw authenticationError("Authentication service is unavailable", 500);
  }

  if (!user) {
    throw authenticationError("Authentication required", 401);
  }

  return {
    user,
    expiresAt:
      typeof payload.exp === "number" ? payload.exp * 1_000 : null,
  };
}

function createToken(userId) {
  const secret = getJwtSecret();
  const expiresIn = process.env.JWT_EXPIRES_IN || "1h";

  return jwt.sign({}, secret, {
    algorithm: JWT_ALGORITHM,
    subject: userId,
    expiresIn,
  });
}

function toAuthResponse(user, token) {
  return {
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
  };
}

export async function signupUser(body) {
  const input = validateSignupInput(body);
  getJwtSecret();

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);

  try {
    const user = await prisma.appUser.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
        role: "fan",
      },
    });

    return toAuthResponse(user, createToken(user.id));
  } catch (error) {
    if (error.code === "P2002" || error.code === "23505") {
      throw createError("An account with this email already exists", 409);
    }

    throw error;
  }
}

export async function loginUser(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createError(INVALID_CREDENTIALS_MESSAGE, 401);
  }

  const email =
    typeof body.email === "string" ? normalizeEmail(body.email) : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!email || !password) {
    throw createError(INVALID_CREDENTIALS_MESSAGE, 401);
  }

  getJwtSecret();

  const user = await prisma.appUser.findFirst({
    where: {
      email: {
        equals: email,
        mode: "insensitive",
      },
    },
  });

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw createError(INVALID_CREDENTIALS_MESSAGE, 401);
  }

  return toAuthResponse(user, createToken(user.id));
}
