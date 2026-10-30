export const PRODUCTION_AUDIT_POLICY = Object.freeze({
  auditReportVersion: 2,
  command: Object.freeze({
    maxOutputBytes: 5 * 1024 * 1024,
    timeoutMs: 30_000,
    killGraceMs: 500,
  }),
});
