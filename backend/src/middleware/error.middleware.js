export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  const statusCode = err.statusCode ?? 500;
  const message =
    statusCode === 503 && err.exposeMessage === true
      ? err.message
      : statusCode >= 500
        ? "Internal server error"
        : err.message;

  return res.status(statusCode).json({
    success: false,
    message,
  });
}