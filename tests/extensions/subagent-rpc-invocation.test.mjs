import test from "node:test";
import assert from "node:assert/strict";
import { getPiInvocation, getSubagentRpcInvocation } from "../../extensions/subagents/rpc.ts";

test("RPC launch keeps an explicit invocation unchanged", () => {
  const invocation = { command: "/pinned/pi", args: ["--mode", "rpc", "literal '$value'"] };
  assert.equal(getSubagentRpcInvocation({ args: [], invocation }), invocation);
  assert.equal(getSubagentRpcInvocation({ args: [], env: {}, invocation }), invocation);
});

test("RPC launch uses Pi directly without changing the policy environment", () => {
  const args = ["--mode", "rpc", "--name", "auth-fix"];
  assert.deepEqual(getSubagentRpcInvocation({ args }), getPiInvocation(args));
  const env = { POLICY_SECRET: "not-for-argv" };
  assert.deepEqual(getSubagentRpcInvocation({ args, env }), getPiInvocation(args));
  assert.deepEqual(env, { POLICY_SECRET: "not-for-argv" });
});
