# opencode-token-pass-usage

OpenCode V2 (2.4.x) **TUI plugin** that shows Vercel Token Pass usage (5-hour window and monthly allowance %) in the prompt footer. The whole plugin is `src/tui.tsx`.

## How it runs
- There's no build step; the raw `.tsx` is what gets published. OpenCode loads `src/tui.tsx` directly through the `"./tui"` export in `package.json`, and it provides `@opencode/plugin/tui`, `solid-js` and `@opentui/*` at runtime. The local `node_modules` is only for type-checking.
- Published to npm as `@itzfaisal/opencode-token-pass-usage`. The user's `~/.config/opencode/cli.json` (not `opencode.json`) has one `plugins` entry whose `package` is either this folder's absolute path (local testing; edits reload automatically) or the npm name (edits have no effect until published). Check which before testing. OpenCode caches npm plugins under `~/.cache/opencode/npm/`.
- Options set in that entry: `intervalSeconds` (minimum 60), `showReset`, `hideCost` (default `true`), `providers` (default `["vercel"]`). If you rename an option, update that entry and the README.
- `cli.json` changes reload plugins automatically; otherwise use `/reload`. Look for load errors in `~/.local/share/opencode/log/opencode.log` (the `role=cli` lines, "plugin reconciliation completed ... plugins=N").

## Release
- `npx tsc -p .`, then `npm version patch|minor|major` (commits and tags), then `npm publish`, then `git push --follow-tags`. `publishConfig.access` is already `public`.
- Publishing requires 2FA: the user runs `npm publish --otp=<code>` or uses a granular token with 2FA bypass. Don't try to work around it.
- `"files"` limits the tarball to `src`, `README.md` and `LICENSE`. Check with `npm pack --dry-run`.

## Verify
- `npx tsc -p .` type-checks only (`noEmit`). There are no tests or linter.
- JSX is OpenTUI Solid (`jsxImportSource @opentui/solid`), not React or DOM. Use `<box>`/`<text>` and Solid primitives.
- The plugin API types are in `node_modules/@opencode/plugin/dist/tui/context.d.ts` (slots, `ui.model`, `data.*`, `keymap`, `theme`). The credential entry shape (`integrationID`, `active`, `value: { type: "key", key }`) is in `node_modules/@opencode/client/dist/promise/generated/types.d.ts`. Check them there rather than guessing.
- End-to-end check: with the plugin loaded and a `vercel` model selected, `~/.cache/opencode-token-pass-usage/usage.json` appears with recent `fetchedAt` and `usage.primary`/`secondary`.

## Gotchas
- The endpoint `GET https://ai-gateway.vercel.sh/v1/credits` is documented: https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance. It responds with `balance`, `total_used`, and `token_pass`. `token_pass` is `null` when the team has no active Token Pass. Live responses include `token_pass.granted` (not in the docs sample): monthly usage is `(granted - remaining) / granted`. If `granted` is missing or invalid, the monthly percentage is unknown but the 5-hour window still works.
- `token_pass.window` is the fixed 5-hour window for Token Pass ($5/month), or `null` for Token Pass Plus, legacy plans, or when no window limit is active. An idle window can show `used: "0"` with `resets_at: null`. If `remaining < limit` and the remaining monthly credit is at most what's left in the window, the monthly allowance runs out first: cap the 5h percentage at `(limit - remaining) / limit` and use the monthly reset time (same logic as CodexBar's `vercel.js`).
- Token Pass has no weekly window; the second indicator is labelled `mo` (monthly). Do not label it `wk`.
- Activation is provider-based (`vercel`), not model-based. Don't add network calls while `isActive()` is false.
- Credential source: OpenCode credential store via `client.credential.list()`, filtering `integrationID === "vercel"` and `value.type === "key"` (prefer `active`). Fallbacks: `$XDG_DATA_HOME/opencode/auth.json` (`vercel` key, type `api`/`key`) when the credential store has no vercel entry, then `AI_GATEWAY_API_KEY`. Never log the key or show it in the UI.
- Refresh coordination lives in `~/.cache/opencode-token-pass-usage/usage.json` (never the token): at most one request per minute across all OpenCode windows, and exponential backoff after 429 (5 to 30 minutes). Don't bypass these. Manual `/token-pass-usage` also honours them.
- Testing with `curl` against `/v1/credits` uses the same credential, not the shared cache/limit; don't do it in hot loops. Read the key from the credential store without echoing it.
- Footer placement is deliberate: `append: "prompt.footer"` keeps the text at the right edge, so it doesn't shift when the built-in shell or background counts appear.
- `hideCost` wraps the host's shared `context.data.session.cost()` so it returns 0 while `isActive()`; the built-in footer then omits both dollar amounts. Don't replace the `prompt.footer` slot to hide them: that also removes the spinner, interrupt hint, counts, shortcut hints and other plugins' items. The claude, codex and token-pass usage plugins all wrap the same function, so cleanup must switch the wrapper off as well as unwrap it.
