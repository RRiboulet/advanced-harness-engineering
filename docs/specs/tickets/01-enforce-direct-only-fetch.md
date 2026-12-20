---
status: ready
blocked-by: []
---

# 01: Honor the operator's direct-only fetch setting

**Blocked by:** None (can start immediately)
**Status:** ready

## What to build
When a user sets `FETCH_PROVIDER=direct`, the bundled `web_fetch` must fetch the requested URL directly, even if the caller asks for Jina. An invalid setting must not silently disclose a URL to a third party.

## Scope
Cover provider selection, request order, the README and the tool description. Keep the existing provider argument, keyless fetch, URL validation and per-attempt timeouts. Do not change search routing, body handling or how Pi selects between duplicate tool registrations.

## Acceptance criteria
- [ ] Trim and lowercase the environment setting. Unset, blank and `auto` use automatic routing unless the caller selects a provider. Reject unknown settings before any request, even with an explicit argument.
- [ ] With the environment set to `direct`, omitted, `direct` and `jina` arguments all produce exactly one request to the original target and none through Jina.
- [ ] With the environment set to `jina`, use Jina only unless the caller selects direct. In automatic configuration, an explicit argument uses only the requested provider.
- [ ] Only automatic routing tries Jina and then, on failure, the original target once. Stop on success or caller cancellation. Never send Brave credentials on either request.
- [ ] The README and tool description explain the precedence, the direct-only guarantee and when fallback occurs.

## Validation
Covers **R1** of “Fix the five Brave Search and page-fetch review findings”. Invoke the registered tool through the fake Pi host with isolated environment values and a recording fetch mock. Exercise all nine routing-table cells, padded and mixed-case values, invalid configuration, success, failure and cancellation. Check exact destinations, order, call counts and headers. First reproduce the conflicting-argument disclosure offline; use synthetic URLs only.
