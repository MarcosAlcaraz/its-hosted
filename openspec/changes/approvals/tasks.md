## 1. Server

- [ ] 1.1 Add requests with states, expiry and limits. Done when tests with an injected clock cover expiry, a repeated request, two tokens asking for the same, the limit and a revoked token.
- [ ] 1.2 Add approval and rejection for the owner. Done when tests cover a wrong password, a new release since the request, an app deleted and created again, a running operation and two approvals at once.
- [ ] 1.3 Add direct deletion by the owner, and check that no client route deletes or approves. Done when a test walks every route of the API listener.

## 2. Client and panel

- [ ] 2.1 Add both tools. Done when an in-memory client lists exactly ten tools and tests cover pending, approved, rejected and expired.
- [ ] 2.2 Add the page of requests, the count and the deletion dialog. Done when component tests cover each state and a name with markup.
- [ ] 2.3 Extend the browser test: an agent requests, the owner approves and the app is gone. Done when it type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.

## 3. Use

- [ ] 3.1 Update both guides and run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
