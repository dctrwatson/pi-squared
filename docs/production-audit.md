# Production audit gate

Run `npm run audit:prod` to check production dependencies. The command runs
`npm audit --omit=dev --json`. The gate prints a short result, not the audit JSON.

## Acceptance requirements

The gate requires zero production vulnerabilities. There are no exceptions,
package waivers, or severity exclusions. Every vulnerability finding causes failure,
even when npm reports no available fix.

The gate accepts only npm audit report version 2. It checks the report fields,
metadata structure, and vulnerability counts. All metadata counts must be
non-negative safe integers. Vulnerability counts must match the findings.
Dependency counts are not fixed to a specific installation. npm dependency
categories can overlap, so their sum need not equal the dependency total.

The npm command must exit with code 0 and no signal. Exit code 1 does not pass,
even if the report contains no findings. Invalid JSON, malformed reports,
inconsistent vulnerability metadata, and command errors cause failure.

## Process limits

The gate starts npm without a shell and ignores standard input. It limits combined
standard output and standard error to 5 MiB and command time to 30 seconds.
After a timeout or output overflow, it sends `SIGTERM`, then sends `SIGKILL`
after 500 milliseconds if needed. It waits for process close before it returns
the failure. It removes process listeners and clears timers on completion.

Resolve production findings before the gate can pass. Do not add vulnerability
exceptions.
