# Deployment handoff

The frontend and API are separate Cloudflare Workers in the themorningtape26 account.
The recovered API source is from External Mini/Claude/The Metal Tape/The Metal Tape V12/worker.js.
The recovered version has not been compared with the currently deployed API source.

## Review and preflight

Review the pull request before merging. Existing Cloudflare Git integrations may deploy main automatically; check their settings first. Use these commands for the two projects:

- Frontend build: `node scripts/build-static.mjs`
- Frontend deploy command: `npx wrangler deploy --config wrangler.jsonc`
- API deploy command: `npx wrangler deploy --config wrangler.api.jsonc`

The default config targets the frontend. Never use it to deploy the API project.
Only dist/ is uploaded as frontend assets; backend source and Git metadata stay out.
Compatibility date is retained from the May build logs to limit unrelated runtime changes.

1. Confirm the active Cloudflare account with `wrangler whoami`.
2. In Cloudflare, record the currently active version IDs for both Workers for rollback.
3. Confirm the existing API Worker has `ANTHROPIC_API_KEY` and `TICKETMASTER_API_KEY` secrets. Preserve their values; do not commit them. RSS fetching does not require these keys.
4. Validate packaging without publishing:

```sh
wrangler deploy --config wrangler.api.jsonc --dry-run
wrangler deploy --config wrangler.jsonc --dry-run
```

## Deployment commands for James / reviewer

After review, deploy the API first, then the frontend:

```sh
wrangler deploy --config wrangler.api.jsonc
wrangler deploy --config wrangler.jsonc
```

## Live checks

- API health: https://metal-tape-api.themorningtape26.workers.dev/api/health
- Feed: https://metal-tape-api.themorningtape26.workers.dev/api/feed
- Frontend: https://metal-tape.themorningtape26.workers.dev/
- Tickets: https://metal-tape.themorningtape26.workers.dev/tours.html

Confirm feed JSON contains stories and the site exits its loading state. An uncached RSS request should skip sources that exceed eight seconds. The frontend cancels its feed request after fifteen seconds and shows its existing error state. Verify filters, watchlist, and tickets in a browser. AI and ticket requests still depend on their existing keys and upstream services.

If the repair fails live checks, roll back the affected Worker to the version recorded before deployment through Cloudflare's dashboard. Local dry runs and mocked tests do not verify production credentials or upstream availability.

## AI repair validation

Run `node scripts/check-ai.mjs` for the mocked brief/summary and UI regression checks. Both endpoints use `claude-haiku-5-5` with low effort. AI calls time out after 20 seconds; the browser allows 35 seconds including article retrieval. Authentication failures now appear on the page instead of looking like an empty response.

The runtime secret name remains `ANTHROPIC_API_KEY` on `metal-tape-api`. A model change cannot repair an invalid bound credential. If authentication still fails after deployment, re-save the intended key on this Worker and verify the updated version is active. Never put a key in frontend code or source control.
