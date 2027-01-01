import assert from "node:assert/strict";

export interface ResponseRule {
  endpoint: string;
  method?: string;
  fields?: Record<string, string>;
  occurrence?: number;
  headers?: Record<string, string>;
  status?: number;
  json?: unknown;
  raw?: string;
  exit?: number;
  error?: string;
  delay?: number;
}

export interface Request {
  args: string[];
  cliEndpoint: string;
  endpoint: string;
  method: string;
  fields: Record<string, string>;
}

// Use the same request checks for the in-memory cases and the real CLI boundary tests.
export function respond(args: string[], rules: ResponseRule[], calls: Request[]) {
  assert.equal(args[0], "api");
  const cliEndpoint = args[1];
  assert.ok(cliEndpoint);
  const endpoint = cliEndpoint === "graphql" ? "/graphql" : cliEndpoint;
  const method = args[args.indexOf("--method") + 1];
  assert.ok(method);
  const fields: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-F" && args[i] !== "-f") continue;
    const field = args[++i];
    assert.ok(field);
    const at = field.indexOf("=");
    assert.ok(at > 0);
    fields[field.slice(0, at)] = field.slice(at + 1);
  }
  calls.push({ args, cliEndpoint, endpoint, method, fields });
  if (endpoint === "/graphql") {
    assert.equal(cliEndpoint, "graphql");
    assert.equal(method, "POST");
    assert.equal(args.includes("-f"), fields.sha !== undefined);
    const declaration = /^query\s*\(([^)]*)\)/.exec(fields.query ?? "")?.[1];
    assert.ok(declaration);
    for (const [, name] of declaration.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\s*:\s*[^,)]*!/g)) {
      assert.ok(name && fields[name] !== undefined, `Missing variable: ${name}`);
    }
  }
  const occurrence = calls.filter((call) => call.endpoint === endpoint && call.method === method).length;
  const matching = rules.filter(
    (rule) =>
      rule.endpoint === endpoint &&
      (rule.method ?? "GET") === method &&
      Object.entries(rule.fields ?? {}).every(([key, value]) => fields[key] === value),
  );
  const selected = matching.find((rule) => rule.occurrence === occurrence) ?? matching.find((rule) => !rule.occurrence);
  assert.ok(selected, `No fake response for ${method} ${endpoint}`);
  const headers = Object.entries(selected.headers ?? {})
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join("");
  const body = JSON.stringify(selected.json) ?? "";
  return {
    stdout: selected.raw ?? `HTTP/2.0 ${selected.status ?? 200} Fake status\r\n${headers}\r\n${body}`,
    stderr: selected.error ?? "",
    exit: selected.exit ?? 0,
    delay: selected.delay,
  };
}
