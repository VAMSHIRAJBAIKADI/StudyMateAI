# Security Specification — StudyMate AI Firebase Auth, Firestore & Storage

## 1. Data Invariants
1. Every Firestore document under `/users/{userId}/public/profile` and `/users/{userId}/private/account` belongs exclusively to the verified user whose `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. Every Firestore document under `/users/{userId}/chats/{documentId}` and `/users/{userId}/chats/{documentId}/messages/{messageId}` belongs exclusively to the authenticated user whose `request.auth.uid == userId` and `data.userId == request.auth.uid`.
3. `uid`, `userId`, `documentId`, `id`, and `createdAt` are immutable after creation; `createdAt` and `updatedAt` must equal `request.time`.
4. `email` in `private/account` must exactly match `request.auth.token.email`.
5. `sources` arrays on chat messages are bounded (`<= 10` elements) with strict element schema validation.
6. In `storage.rules`, all `/users/{userId}/documents/{documentId}/{fileName}` objects require `request.auth != null && request.auth.uid == userId`, `userId` metadata match & immutability, `<= 20 MB`, and PDF/DOCX/TXT content types only.
7. No unauthenticated access, no cross-user reads/writes/deletes, no unprotected list queries, and no shadow/ghost fields are permitted.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated Create**: `request.auth = null` writing `/users/u1/chats/doc1`. -> `PERMISSION_DENIED`.
2. **Unverified Email Write on PII**: `request.auth.token.email_verified = false` writing `/users/u1/private/account`. -> `PERMISSION_DENIED`.
3. **UID Spoofing**: `request.auth.uid = "u1"` writing `/users/u2/chats/doc1` with `userId: "u1"`. -> `PERMISSION_DENIED`.
4. **Payload userId Mutation**: `request.auth.uid = "u1"` updating `/users/u1/chats/doc1` changing `userId` to `"u2"`. -> `PERMISSION_DENIED`.
5. **Email Spoofing**: `request.auth.token.email = "a@b.com"` writing `email: "admin@b.com"` to `private/account`. -> `PERMISSION_DENIED`.
6. **Shadow / Ghost Field Injection**: Adding `isAdmin: true` or `role: "admin"` to `chats/doc1` or `messages/m1`. -> `PERMISSION_DENIED`.
7. **ID Poisoning**: Path `documentId` or `messageId` containing `/` or `..` or exceeding 128 chars. -> `PERMISSION_DENIED`.
8. **String Length Exhaustion**: `content` exceeding 20,000 characters or empty `content` on `messages/m1`. -> `PERMISSION_DENIED`.
9. **Client Timestamp Forgery**: `createdAt` set to a forged timestamp instead of `request.time`. -> `PERMISSION_DENIED`.
10. **Orphaned Message Write**: Creating `/users/u1/chats/missingDoc/messages/m1` without parent `chats/missingDoc`. -> `PERMISSION_DENIED`.
11. **Cross-User Read/Delete**: `request.auth.uid = "u2"` calling `get` or `delete` on `/users/u1/chats/doc1/messages/m1`. -> `PERMISSION_DENIED`.
12. **Storage Oversize / Wrong MIME**: Uploading `.exe` or >20 MB object under `storage.rules`. -> `PERMISSION_DENIED`.
