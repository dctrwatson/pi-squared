# Native startup fence

Import `createNativeStartupFence` from
`pi-squared/extensions/shared/startup-fence.ts` in a profile that must validate its
role before native input or tool execution. This helper is not an extension entry
point and is not loaded by package discovery.

Install it before parsing environment values or awaiting startup work. Keep the
extension loaded when setup fails: Pi can discard an extension whose initializer
rejects, then continue without its handlers. Catch setup errors inside the
initializer and call `fail()`, rather than throwing out of the initializer.

The initial state is `pending`. `admit()` changes it to `ready`; `pending()` starts
another host-controlled validation; `fail()` closes it. The host must admit only
after all required session-start identity and authority checks succeed. Hook order
matters. A later handler must not reactivate tools after a failed check.

While closed, native input returns `handled`, tool calls return a blocking reason,
and cache-warming decisions return `stop`. Failed startup clears active tools once
the native runtime is bound; failure after binding clears them immediately. Agent
start requests abort and shutdown. UI, diagnostic, or shutdown errors do not reopen
the input/tool fence. A shutdown request is not proof that a process has closed.

Supply a small fixed diagnostic, not a private startup payload or exception dump.
Invalid Unicode, diagnostics larger than 512 UTF-8 bytes, and diagnostic failures
use a fixed fallback. This is not automatic secret detection or redaction.

This helper does not validate a role, grant authority, replace tool guards, or
cancel arbitrary trusted host code. It does not establish a universal absence of
provider charges. Native SDK/RPC integration and failure cases remain the calling
profile's responsibility. A ready profile keeps its normal cache-warming policy;
roles that prohibit warming must stop it separately.
