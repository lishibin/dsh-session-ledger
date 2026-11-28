# L5 startup repair

The registry's check on commit `be13ff1` passed installation, Web boot, and
HTTP serving, but reported the ledger plugin as failed in runtime inventory:
https://www.dsh.so/artifact/dsh-session-ledger/

Reproduction with DSH 0.2.2-rc.5 and an isolated Web profile, without
`DSH_SESSION_LEDGER_SECRET`, produced:

```text
ValidationError: invalid config:
  - $.confirmationSecret missing required value (at confirmationSecret)
```

The configuration is now optional. When absent or empty, the plugin generates
a cryptographically random 256-bit key on each activation. There is no shared
fallback key. Outstanding confirmations fail signature verification after a
restart and must be reissued through the normal user approval flow. Durable
memory records are unaffected. Explicitly configured keys retain the previous
behavior.

The old smoke script only installed the package and dumped configuration; it
did not prove activation. The new smoke starts and restarts a real Web Host in
a temporary DSH_HOME with no configured secret. An injected probe requires
both ledger services and checks storage readiness and memory reads; HTTP
authentication and a 200 response are also checked. Processes and temporary
profiles are cleaned up, and authentication URLs are redacted on failure.

Validation: 17 tests (including real Domain reopen and key-rotation rejection)
and the new Host smoke pass locally on Node 24.22.3 / DSH 0.2.2-rc.5.
CI now runs the real Host smoke on Node 24 in addition to core tests on 18/24.

This is a local reproduction and repair, not a claim that dsh.so has already
rerun its Windows inventory check or updated the external L5 verdict.
