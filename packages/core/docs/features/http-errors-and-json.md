---
title: HTTP, Error Conversion, and Safe JSON
type: component
created: 2026-10-16
updated: 2026-11-12
status: active
confidence: high
tags: [http, errors, json, mcp-core]
sources:
  - packages/core/src/http.ts
  - packages/core/src/errors.ts
  - packages/core/src/json-safe.ts
  - packages/core/package.json
  - packages/core/src/index.ts
---
# HTTP, Error Conversion, and Safe JSON

TL;DR: The HTTP helper applies a configurable response-header timeout, maps timeout and connection failures to retryable typed errors, maps selected HTTP statuses to typed errors, and parses successful JSON while preserving unsafe integer literals as strings (`packages/core/src/http.ts:12-78`, `packages/core/src/errors.ts:22-37`, `packages/core/src/errors.ts:113-129`).

## Purpose

This feature supplies shared HTTP and MCP error helpers plus a JSON parser that prevents JavaScript number rounding for integers outside the safe range (`packages/core/src/http.ts:22-78`, `packages/core/src/errors.ts:103-143`, `packages/core/src/json-safe.ts:1-9`).

## How it works

1. `request` uses `opts.timeoutMs` when provided, otherwise `HTTP_TIMEOUT_MS` (default 30,000 ms); it starts an abort timer and sends the request through `undici.fetch` with JSON-oriented headers and caller header overrides (`packages/core/src/http.ts:12-39`).
2. A timeout becomes `TransientNetworkError("timeout", timeoutMs)`; an undici `TypeError("fetch failed")` becomes `TransientNetworkError("network", timeoutMs)`. Other fetch errors propagate unchanged (`packages/core/src/http.ts:40-47`).
3. Status 401 becomes `AuthError`; 403 and other statuses >= 400 become `ApiError`; 429 becomes `RateLimitError` using `Retry-After` or 60 seconds (`packages/core/src/http.ts:51-68`).
4. Successful bodies are read as text and parsed with `parseJsonSafe`; returned headers omit `authorization` (`packages/core/src/http.ts:70-78`).
5. `quoteUnsafeIntegers` scans outside JSON strings, detects full integer tokens, and quotes integers outside JavaScript's safe range while leaving fractions and exponent forms alone (`packages/core/src/json-safe.ts:19-105`).
6. `errorToMcpContent` converts typed errors and other thrown values into MCP error text, applying output sanitization and truncating API/unexpected messages to 500 characters (`packages/core/src/errors.ts:86-143`).

### Response and error modes

| Input | Output/failure |
|---|---|
| HTTP 2xx | Parsed `data`, status, and headers without authorization (`packages/core/src/http.ts:70-78`). |
| Status 401 | `AuthError(status)` (`packages/core/src/http.ts:49-53`). |
| Status 403 or other status >= 400 | `ApiError(status, body)` (`packages/core/src/http.ts:49-68`). |
| Status 429 | `RateLimitError`; parse `Retry-After`, fallback to 60 seconds (`packages/core/src/http.ts:49-63`). |
| Timeout before response headers | `TransientNetworkError` with `kind: "timeout"` and the effective timeout in milliseconds (`packages/core/src/http.ts:40-42`, `packages/core/src/errors.ts:28-37`). |
| Connection failure reported as `TypeError("fetch failed")` | `TransientNetworkError` with `kind: "network"` (`packages/core/src/http.ts:42-44`, `packages/core/src/errors.ts:28-37`). |
| `TransientNetworkError` passed to `errorToMcpContent` | Retryable JSON text with `error`, `timeout_ms`, `attempts`, and guidance that checks whether a write was applied when `readOnly` is false (`packages/core/src/errors.ts:113-129`). |
| Unsafe integer literal | Exact decimal text becomes a JSON string; safe numbers remain numbers (`packages/core/src/json-safe.ts:1-9`, `packages/core/src/json-safe.ts:77-95`). |
| Invalid successful JSON | `parseJsonSafe` propagates `JSON.parse` error (`packages/core/src/json-safe.ts:107-110`). |

### Failure behavior

- The timer covers waiting for response headers; it is cleared when `fetch` resolves, before response body reading and JSON parsing (`packages/core/src/http.ts:22-47`, `packages/core/src/http.ts:70-73`).
- Only an abort caused by this request's controller and the exact undici error `TypeError("fetch failed")` become `TransientNetworkError`; other fetch errors propagate (`packages/core/src/http.ts:40-44`).
- `request` constructs transient errors with default `attempts: 1` and leaves `readOnly` unset (`packages/core/src/http.ts:40-44`, `packages/core/src/errors.ts:28-37`).
- Error bodies for 403 and other error statuses are returned inside `ApiError`; MCP formatting sanitizes and truncates that body (`packages/core/src/http.ts:55-68`, `packages/core/src/errors.ts:130-140`).
- Numeric `Retry-After` parsing uses `parseInt`; the fallback applies when the header is absent (`packages/core/src/http.ts:60-63`).

## Business rules

- Integers are converted to strings only when their magnitude exceeds `Number.MAX_SAFE_INTEGER` or is below its negative; decimal and exponent numbers remain numeric (`packages/core/src/json-safe.ts:14-17`, `packages/core/src/json-safe.ts:62-95`).
- Transient network errors are formatted as retryable JSON; when `readOnly` is false, the message tells the caller to check whether the write was applied before repeating it (`packages/core/src/errors.ts:113-129`).
- Sanitization replaces bearer/OAuth credentials, selected token fields, client-secret query values, and authorization codes matching the implemented patterns (`packages/core/src/errors.ts:86-96`).
- Error text uses fixed mappings for auth and rate-limit failures, and limits embedded API/unexpected details to the first 500 characters (`packages/core/src/errors.ts:103-140`).

## Public API

| Export | File:line | Purpose |
|---|---|---|
| `HttpResponse`, `RequestOptions`, `request`, `safeLogUrl` | `packages/core/src/http.ts:6-83` | HTTP request options, response shape, and URL sanitization. |
| `AuthError`, `RateLimitError`, `ApiError`, `TransientNetworkError`, `OAuthFlowError`, `AccountNotFoundError`, `AmbiguousSiteError`, `NoMatchingAccountError` | `packages/core/src/errors.ts:1-84` | Typed shared errors. |
| `sanitizeForOutput`, `errorToMcpContent` | `packages/core/src/errors.ts:86-143` | Redaction and MCP-shaped error result. |
| `quoteUnsafeIntegers`, `parseJsonSafe` | `packages/core/src/json-safe.ts:19-110` | Big-integer-safe JSON parsing. |

## Package shape

- HTTP wrapper: `http.ts`.
- Error types, sanitization, and MCP conversion: `errors.ts`.
- Unsafe integer parser: `json-safe.ts`.

## Internal model

The HTTP wrapper owns response classification and parsing, while callers receive typed thrown errors or a normalized response object. The lower-level JSON parser is also exported for callers that parse responses outside `request` (`packages/core/src/http.ts:49-78`, `packages/core/src/json-safe.ts:107-110`).

## Dependencies

The HTTP wrapper imports `fetch` from `undici`; error conversion and safe parsing use Node/JavaScript built-ins (`packages/core/src/http.ts:1-4`, `packages/core/src/json-safe.ts:1-1`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [MCP Core Overview](../overview.md)
