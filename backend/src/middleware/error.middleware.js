function resolveStatusCode(err) {
  if (err?.type === "entity.parse.failed") {
    return 400;
  }
  const candidate = err?.statusCode ?? err?.status;
  if (Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) {
    return candidate;
  }
  return 500;
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  const statusCode = resolveStatusCode(err);
  const message =
    err?.type === "entity.parse.failed"
      ? "Invalid JSON payload"
      : statusCode === 503 && err?.exposeMessage === true
        ? err.message
        : statusCode >= 500
          ? "Internal server error"
          : err?.message || "Request failed";

  return res.status(statusCode).json({
    success: false,
    message,
  });
}