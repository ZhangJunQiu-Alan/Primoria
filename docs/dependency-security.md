# Dependency Security

Production dependencies are audited in CI with:

```bash
pnpm audit:prod
```

The command fails on `high` or `critical` advisories. It uses
`scripts/audit-prod-bulk.mjs`, which collects production dependency versions
from `pnpm -r list --prod --json --depth Infinity` and calls npm's supported
bulk advisory endpoint directly. Lower severities remain visible for normal
dependency maintenance but do not block every change. Exact package versions
listed in `scripts/audit-exceptions.json` are checked separately: only their
named advisories are accepted, only until the entry's `expires` date, and an
expired entry fails the audit.

2026-07-12 baseline: upgrading Next.js from 16.1.6 to 16.2.6 and applying the
documented transitive fixes reduced the production audit from 8 low / 28
moderate / 12 high to 1 low / 1 moderate / 0 high. The two remaining findings
are tracked below.

## Overrides

Root `pnpm.overrides` may be used only when the patched transitive version stays
within the dependency's compatible API line, or when the replaced adapter is
covered by repository type, unit, integration, and production-build tests.
Remove an override once its direct owner resolves the vulnerable dependency.

| Override | Owner | Reason | Removal condition |
| --- | --- | --- | --- |
| `@ag-ui/langgraph@0.0.27 -> 0.0.42` | Agent/runtime | CopilotKit pins an adapter that pulls vulnerable `langsmith`; the replacement also aligns with LangChain Core 1.x. | CopilotKit directly requires `@ag-ui/langgraph >=0.0.42`. |
| `@azure/msal-node >=5.0.0-beta.0 <7.1.0 -> 7.1.0` | Platform/dependencies | Cross-major, on an unreachable path: `@azure/identity` loads only from `mem0ai/oss`, while `packages/memory` imports the `mem0ai` client entry, and only when the mem0 provider is enabled. | `@azure/identity` requires `@azure/msal-node >=7.1.0`, or `mem0ai` drops it. |
| `@babel/core <7.29.6 -> 7.29.6` | Web/build | Fix source-map comment arbitrary file reads in the Next styled-jsx build path. | Next directly resolves 7.29.6 or newer. |
| `body-parser 1.x <1.20.9 -> 1.20.9`, `2.x <2.4.0 -> 2.4.0` | Platform/dependencies | Same-line patches for the Express request-body parsers. | All production owners require the patched versions. |
| `dompurify <3.4.11 -> 3.4.11` | Web/rendering | Fix Mermaid sanitizer mutation, cross-realm, and `IN_PLACE` bypasses with available patches. | Mermaid directly resolves 3.4.11 or newer. |
| `form-data <4.0.6 -> 4.0.6` | Platform/dependencies | Fix multipart field-name and filename CRLF injection. | No production path resolves a version below 4.0.6. |
| `graphql-scalars <=2.0.0 -> 2.0.1` | Web/CopilotKit runtime | Fix `GHSA-x8rm-f576-gq67` PhoneNumber regex denial of service. The 2.x release requires GraphQL 16+ and drops Node 20 support; the application already uses GraphQL 16 and Node 22. CopilotKit JSON scalars and TypeGraphQL date-scalar interoperability require type, integration and build validation for this cross-major override. | CopilotKit and TypeGraphQL directly resolve a patched scalar package. |
| `hono <4.13.13 -> 4.13.13` | Platform/dependencies | Fix credentialed CORS origin reflection in the middleware default. | CopilotKit, MCP SDK, and memory dependencies all resolve 4.13.13 or newer. |
| `postcss >=8.0.0 <9.0.0 -> 8.5.26` | Web/build | Fix unsafe CSS stringification in the Next build dependency. | Next directly resolves 8.5.26 or newer. |
| `prismjs <1.30.0 -> 1.30.0` | Web/rendering | Fix DOM clobbering in CopilotKit's refractor syntax-highlighting path. | Refractor directly resolves 1.30.0 or newer. |
| `undici <6 / 6.x -> 6.29.1`, `7.x -> 7.30.1` | Platform/dependencies | Same-line patches for the Node fetch client. | All production owners require the patched versions. |
| `ws >=8.0.0 <8.23.0 -> 8.23.1` | Agent/runtime | Fix fragmented-message memory exhaustion in production WebSocket clients. | All production owners require 8.23.1 or newer. |
| `zod <4.6.6 -> 4.6.6` | Platform/dependencies | Fix `GHSA-mrhx-c7xc-m3w5`. The AG-UI 0.0.52 core, both A2UI packages, and Mem0's OSS prompt schemas use `zod/v3` from 4.6.6 for schema type and JSON Schema compatibility. The Zod patch rejects oversized constrained collections before parsing their elements on that compatibility path. Web and Agent also retain their request array limits. | All consumers require 4.6.6 or newer and the remaining legacy schemas migrate to the v4 API. |

| `fast-uri 3.x <3.1.9 -> 3.1.9` | Platform/dependencies | Patch scheme, host and path normalization advisories without crossing the 3.x API line. | All owners require 3.1.9 or newer. |
| `ip-address <=10.7.3 -> 10.7.4` | Platform/dependencies | Bound IPv6 zone identifier matching time. | All owners require 10.7.4 or newer. |
| `fast-copy 3.x <3.1.0 -> 3.1.0` | Platform/dependencies | Prevent stack exhaustion on deeply nested values. | All owners require 3.1.0 or newer. |
| `katex <0.18.2 -> 0.18.2` | Web/rendering | Prevent an already polluted prototype from bypassing trust restrictions. The existing build, math rendering and browser regression cover the compatibility override. | Mermaid, rehype-katex and Web resolve patched KaTeX. |

## Temporary Exceptions

There are no active exceptions. Record the advisory, package path, owner,
reachability, compensating control, and expiry here for each entry added to
`scripts/audit-exceptions.json`.

## 2026-10-24 Review

The npm production bulk audit no longer reports either of the findings that
had a 2026-10-12 review date (`GHSA-w5hq-g745-h8pq` / uuid and
`GHSA-866g-f22w-33x8` / provider-utils). They are closed for the installed
production dependency tree, rather than carried forward with an expired date.
The fast-uri, ip-address, fast-copy and KaTeX findings are patched above.

The Zod 3 exception from this review closed when the production dependency tree
moved to Zod 4.6.6.

## 2026-10-29 GraphQL scalar fix

PR #77's fresh audit detected `GHSA-x8rm-f576-gq67` through CopilotKit's
`graphql-scalars@1.25.0`. The override resolves 2.0.1, the
[officially patched version](https://github.com/advisories/GHSA-x8rm-f576-gq67),
without changing the audit threshold or adding an exception. The Zod 3
exception was still open at that time; it closed on 2026-12-08 when Zod 3 was
removed from the production dependency tree (PR #79).

`copilot-scalar-compat.spec.ts` checks the JSON scalar APIs CopilotKit imports,
TypeGraphQL's ISO date scalar, and adversarial PhoneNumber rejection in a child
process capped at five seconds. Local fast, build/bundle and isolated database
regressions passed (1,195 Web tests, 21 intentional skips). All browser journeys
and 49-component replay at three widths passed; the Widget check used an
isolated Next output directory after a local development-lock collision.
