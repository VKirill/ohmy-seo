---
title: Yandex SEO data model
type: data-model
created: 2026-11-12
updated: 2026-11-12
status: active
confidence: medium
tags: [yandex-seo, sqlite, data-model]
sources:
  - packages/yandex-seo/src/lib/api/direct-access.ts
  - packages/yandex-seo/src/lib/api-gateway.ts
  - packages/yandex-seo/src/lib/api/reports-polling.ts
  - packages/yandex-seo/src/tools/oauth-list-accounts.ts
  - packages/yandex-seo/src/lib/db/accounts-repo.ts
  - packages/core/src/db/migrations.ts
---
# Yandex SEO data model

TL;DR: This workspace owns one lazily created SQLite table that records Direct API access denials by account and agency client login; the shared OAuth, inventory, and cache tables are owned by [`@ohmy-seo/mcp-core`](../../core/docs/data-model.md) (`packages/yandex-seo/src/lib/api/direct-access.ts:29-45`).

## Schema overview

```mermaid
erDiagram
    direct_access_blocks {
        INTEGER account_id PK
        TEXT client_login PK
        INTEGER error_code
        TEXT error_string
        TEXT error_detail
        INTEGER blocked_at
    }
```

The composite primary key is `(account_id, client_login)`. An empty `client_login` identifies the token owner's own Direct cabinet. The table is created on first access rather than through the core migration list (`packages/yandex-seo/src/lib/api/direct-access.ts:19-45`).

## Tables

### `direct_access_blocks`

Stores the most recent Direct API access-denied response for one account/login pair so Direct calls can be skipped until recheck. It has no foreign key; `account_id` is the MCP Core account identifier (`packages/yandex-seo/src/lib/api/direct-access.ts:19-27,34-42`).

| Field | Meaning | Evidence |
|---|---|---|
| `account_id` | Numeric connected-account ID used to scope the block; sourced from account resolution | `packages/yandex-seo/src/lib/api/direct-access.ts:19-22,34-42`; `packages/yandex-seo/src/lib/api-gateway.ts:115-121` |
| `client_login` | Agency sub-client login. Empty string means the account's own cabinet; paired with `account_id` in the primary key | `packages/yandex-seo/src/lib/api/direct-access.ts:19-22,34-42` |
| `error_code` | Direct denial code. The block is stored for 3000 (no API access) or 513 (login not connected to Direct) | `packages/yandex-seo/src/lib/api/direct-access.ts:3-11,87-99` |
| `error_string` | String form of Direct's `error.error_string`; empty string if absent | `packages/yandex-seo/src/lib/api/direct-access.ts:50-63,34-40,87-99` |
| `error_detail` | String form of Direct's `error.error_detail`; empty string if absent | `packages/yandex-seo/src/lib/api/direct-access.ts:50-63,34-40,87-99` |
| `blocked_at` | Unix timestamp in seconds when the latest access-denial response was recorded | `packages/yandex-seo/src/lib/api/direct-access.ts:25,48,87-99` |

`recheck_after` is not stored: readers derive it as `blocked_at + 6 hours` (`packages/yandex-seo/src/lib/api/direct-access.ts:10-11,69-80`).

### Block lifecycle

| From | To | Function and trigger |
|---|---|---|
| No row or expired row | Active denial row | `recordDirectResult` upserts on error 3000 or 513 after an API response; a new denial refreshes the stored code, details, and timestamp (`packages/yandex-seo/src/lib/api/direct-access.ts:87-99`). |
| Active denial row | Active denial row | Further denial response replaces the recorded error and `blocked_at` (`packages/yandex-seo/src/lib/api/direct-access.ts:93-99`). |
| Active denial row | No row | A successful Direct response deletes the account/login row (`packages/yandex-seo/src/lib/api/direct-access.ts:100-103`). |
| Active denial row | Expired, still stored | After six hours, `getDirectAccessBlock` stops returning the row; the next request can reach Direct, and the row remains until success deletes it or another denial overwrites it (`packages/yandex-seo/src/lib/api/direct-access.ts:69-83,87-103`). |

## Invariants and access by use case

- Gateway requests and Reports polling read the block before sending Direct requests. The key is the resolved account ID plus the supplied `client_login`; a blocked call returns a skipped response unless the caller requests an immediate recheck (`packages/yandex-seo/src/lib/api-gateway.ts:115-122`, `packages/yandex-seo/src/lib/api/reports-polling.ts:97-106`).
- Gateway and Reports responses write a denial only for codes 3000 and 513. A successful Direct response removes the matching block; unrelated failures do not establish a block (`packages/yandex-seo/src/lib/api-gateway.ts:152-159`, `packages/yandex-seo/src/lib/api/direct-access.ts:87-107`, `packages/yandex-seo/src/lib/api/reports-polling.ts:165-177`).
- `list_accounts` reads all unexpired blocks and attaches their login, code, detail, and ISO timestamps to the matching account's `direct_access_denied` field (`packages/yandex-seo/src/lib/api/direct-access.ts:109-121`, `packages/yandex-seo/src/tools/oauth-list-accounts.ts:5-21`).
- Rows have no scheduled cleanup. Expired rows are ignored by time-filtered readers and remain until a successful call deletes them or a new denial updates them (`packages/yandex-seo/src/lib/api/direct-access.ts:69-83,87-118`).

OAuth app/account, inventory, and query-cache tables belong to MCP Core; see [Core data model](../../core/docs/data-model.md) (`packages/yandex-seo/src/lib/db/accounts-repo.ts:1-4`, `packages/core/src/db/migrations.ts:3-222`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Yandex API gateways](features/api-gateways.md)
- [Yandex Direct operations](features/direct-operations.md)
- [Yandex OAuth and account management](features/oauth-and-accounts.md)
- [Yandex SEO workspace gotchas](gotchas.md)
- [Yandex SEO workspace overview](overview.md)
