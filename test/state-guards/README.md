# State guards

Repository-level assertions about **state discipline**, not about runtime
behaviour and not about upstream merges (that is `test/merge-guards/`'s job).
They exist because `docs/adr/0008-single-instance-state.md` ("One pi-web process
owns an agent directory") rests on two contracts nothing else enforces:

| Guard | Contract |
|---|---|
| `global-keys.test.mjs` | every `globalThis` state key in the app source is registered in the manifest (and documented in ADR 0008 when cross-process visible). New key → must be registered. |
| `agent-dir-writers.test.mjs` | every write into `~/.pi/agent/**` is registered in the writer inventory or goes through ADR 0008's sanctioned classes (locked RMW / atomic replace / append-only). New raw write → must be registered or routed through the helpers. |

Both are regex-and-manifest based, like the merge guards: the source *is* the
artifact under protection. Failure messages tell the next person to *register
the new state or route the write*, never to delete the assertion.

Part of the REQ-05 remediation
(`docs/architecture-remediation-plan.zh-CN.md` §3.5): the ADR's write-path
table becomes an executable test, and the `globalThis` keys get a manifest.
