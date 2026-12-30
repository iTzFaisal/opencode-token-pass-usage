/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { Show, createEffect, createSignal } from "solid-js"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

type Window = { utilization: number | null; resets_at: string | null }
type Usage = { primary?: Window | null; secondary?: Window | null }

// Shared by every OpenCode window, so only one of them calls the endpoint per interval.
// Never contains the token.
type Cache = {
  usage?: Usage
  fetchedAt?: number // last successful fetch
  attemptAt?: number // last attempt (or claim to be fetching), success or not
  error?: string // error from the last attempt, cleared on success
  blockedUntil?: number // no requests before this time (after a 429)
  backoffMs?: number // current 429 backoff
}

type StoredCredential = {
  integrationID?: string
  active?: boolean
  value?: {
    type?: string
    key?: unknown
  }
}
type CredentialClient = { credential: { list(): Promise<StoredCredential[]> } }

type CreditsResponse = {
  balance?: unknown
  total_used?: unknown
  token_pass?: {
    granted?: unknown
    remaining?: unknown
    resets_at?: unknown
    window?: {
      limit?: unknown
      used?: unknown
      started_at?: unknown
      resets_at?: unknown
    } | null
  } | null
}

const USAGE_URL = "https://ai-gateway.vercel.sh/v1/credits"
const MIN_GAP_MS = 60_000 // never more than one request per minute across all windows
const BACKOFF_MIN_MS = 5 * 60_000
const BACKOFF_MAX_MS = 30 * 60_000
const CACHE_FILE = join(
  process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
  "opencode-token-pass-usage",
  "usage.json",
)

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(status === 429 ? "rate limited" : `HTTP ${status}`)
  }
}

async function readCache(): Promise<Cache> {
  try {
    return JSON.parse(await readFile(CACHE_FILE, "utf8")) as Cache
  } catch {
    return {}
  }
}

async function writeCache(cache: Cache) {
  try {
    await mkdir(join(CACHE_FILE, ".."), { recursive: true })
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(cache))
    await rename(tmp, CACHE_FILE)
  } catch {
    // Cache is an optimisation; ignore write failures.
  }
}

// Reuses the Vercel AI Gateway credential stored by OpenCode for its `vercel` provider.
// Reads it through the client API first (so it works with the credential store in newer
// OpenCode versions), then falls back to legacy on-disk logins and the environment.
async function readCredential(client: CredentialClient): Promise<string | undefined> {
  let hasVercel = false
  try {
    const entries = await client.credential.list()
    hasVercel = entries.some((entry) => entry.integrationID === "vercel")
    const keys = entries.filter((entry) => entry.integrationID === "vercel" && entry.value?.type === "key")
    const entry = keys.find((item) => item.active) ?? keys[0]
    const key = entry?.value?.key
    if (typeof key === "string" && key) return key
  } catch {
    // Older OpenCode versions or client errors: fall back to the on-disk login below.
  }

  if (!hasVercel) {
    const dir = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
    try {
      const data = JSON.parse(await readFile(join(dir, "opencode", "auth.json"), "utf8")) as {
        vercel?: { type?: string; key?: unknown }
      }
      const type = data.vercel?.type
      const key = type === "api" || type === "key" ? data.vercel?.key : undefined
      if (typeof key === "string" && key) return key
    } catch {}
  }

  const env = process.env.AI_GATEWAY_API_KEY
  if (typeof env === "string" && env.trim()) return env.trim()

  return undefined
}

function amount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function normalize(raw: CreditsResponse): Usage {
  const pass = raw.token_pass
  if (pass == null || typeof pass !== "object") throw new Error("no active Token Pass")

  const granted = amount(pass.granted)
  const remaining = pass.remaining == null ? null : amount(pass.remaining)
  const monthlyReset = timestamp(pass.resets_at)
  const monthlyUsed =
    granted !== null && granted > 0 && remaining !== null ? Math.max(0, granted - remaining) : null

  let primary: Window | null = null
  const win = pass.window
  if (win != null && typeof win === "object") {
    const limit = amount(win.limit)
    const used = amount(win.used)
    const windowReset = timestamp(win.resets_at)
    if (limit !== null && limit > 0 && used !== null) {
      // If the remaining monthly credit is smaller than what is left in this 5-hour window,
      // the monthly allowance runs out first, so the window is effectively capped by it.
      const monthlyLimited = remaining !== null && remaining < limit && remaining <= Math.max(0, limit - used)
      primary = {
        utilization: monthlyLimited ? ((limit - remaining) / limit) * 100 : (used / limit) * 100,
        resets_at: monthlyLimited ? monthlyReset : windowReset,
      }
    }
  }

  return {
    primary,
    secondary: {
      utilization: monthlyUsed !== null && granted !== null ? (monthlyUsed / granted) * 100 : null,
      resets_at: monthlyReset,
    },
  }
}

async function fetchUsage(client: CredentialClient): Promise<Usage> {
  const key = await readCredential(client)
  if (!key) throw new Error("no Vercel AI Gateway login found")
  const res = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      "User-Agent": "opencode-token-pass-usage",
    },
  })
  if (!res.ok) {
    const retryAfter = Number(res.headers.get("retry-after"))
    throw new HttpError(res.status, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0)
  }
  return normalize((await res.json()) as CreditsResponse)
}

function untilReset(iso: string | null | undefined, now: number): string {
  if (!iso) return ""
  return duration(new Date(iso).getTime() - now)
}

function duration(ms: number): string {
  if (!(ms > 0)) return ""
  const m = Math.max(1, Math.round(ms / 60000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ""}`
  return `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ""}`
}

function percent(value: number | null | undefined): string {
  return value == null ? "–" : `${Math.round(value)}%`
}

export default Plugin.define({
  id: "token-pass-usage",
  setup(context) {
    const opts = context.options ?? {}
    const intervalMs = Math.max(60, Number(opts.intervalSeconds ?? 180)) * 1000
    const showReset = opts.showReset !== false
    const hideCost = opts.hideCost !== false
    const providers: string[] = Array.isArray(opts.providers) ? opts.providers.map(String) : ["vercel"]

    // Only active while the prompt's selected model comes from a Vercel AI Gateway provider. Reactive.
    const isActive = () => {
      const id = context.ui.model.current()?.providerID
      return id !== undefined && providers.includes(id)
    }

    // OpenCode has no setting to hide the dollar amounts in its built-in footer. Both of them (session
    // cost and subagent "sub" cost) come from `data.session.cost()` and are omitted when it returns 0,
    // so report 0 while active and leave the rest of the footer untouched. `isActive()` is reactive, so
    // the amounts come back when another provider is selected. This wraps an object shared with the
    // host, which is not a documented extension point: if it stops working, the amounts just reappear.
    const session = context.data.session as { cost: (sessionID: string) => number }
    const originalCost = session.cost
    let masking = hideCost
    const maskedCost = (sessionID: string) => (masking && isActive() ? 0 : originalCost(sessionID))
    if (hideCost) {
      try {
        session.cost = maskedCost
      } catch {
        // Read-only in this OpenCode version: keep showing the amounts.
      }
    }

    const [usage, setUsage] = createSignal<Usage>()
    const [error, setError] = createSignal<string>()
    const [blockedUntil, setBlockedUntil] = createSignal(0)
    const [now, setNow] = createSignal(Date.now()) // ticks every minute so countdowns update
    let inflight = false

    const adopt = (c: Cache) => {
      if (c.usage) setUsage(c.usage)
      setError(c.error)
      setBlockedUntil(c.blockedUntil ?? 0)
      setNow(Date.now())
    }

    const isAuthError = (message: string | undefined) =>
      message === "HTTP 401" ||
      message === "HTTP 403" ||
      message === "no Vercel AI Gateway login found" ||
      message === "no active Token Pass"

    // Reads the shared cache and only calls the endpoint when the cached result is older than
    // `maxAgeMs`, no other window has tried within the last minute, and we are not backing off
    // after a 429. `retryAuth` lets a credential refresh bypass the minute gap after a 401/403,
    // since that request did not consume rate limit. Returns false if it was skipped because of
    // a 429 backoff.
    const refresh = async (maxAgeMs: number, retryAuth = false): Promise<boolean> => {
      if (inflight) return true
      inflight = true
      try {
        const t = Date.now()
        const cache = await readCache()
        adopt(cache)
        if ((cache.blockedUntil ?? 0) > t) return false
        if (t - (cache.fetchedAt ?? 0) < maxAgeMs) return true
        if (!(retryAuth && isAuthError(cache.error)) && t - (cache.attemptAt ?? 0) < MIN_GAP_MS) return true

        // Claim the slot before fetching so other windows don't fetch at the same time.
        await writeCache({ ...cache, attemptAt: t })
        try {
          const fresh = await fetchUsage(context.client)
          const next: Cache = { usage: fresh, fetchedAt: Date.now(), attemptAt: t }
          await writeCache(next)
          adopt(next)
        } catch (e) {
          const next: Cache = { ...cache, attemptAt: t, error: e instanceof Error ? e.message : String(e) }
          if (e instanceof HttpError && e.status === 429) {
            const backoff = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, (cache.backoffMs ?? 0) * 2))
            next.backoffMs = backoff
            next.blockedUntil = Date.now() + Math.max(backoff, e.retryAfterMs)
          }
          await writeCache(next)
          adopt(next)
        }
        return true
      } finally {
        inflight = false
      }
    }

    // Show the last known numbers right away (from any window), without a request.
    void readCache().then(adopt)

    // No network calls at all while another provider is selected. Ticking every minute lets
    // this window pick up results fetched by other windows; requests still happen at most
    // once per `intervalMs`.
    const timer = setInterval(() => {
      setNow(Date.now())
      if (isActive()) refresh(intervalMs)
    }, MIN_GAP_MS)
    const stopEvents = context.data.on(
      "session.execution.succeeded",
      () => isActive() && refresh(MIN_GAP_MS, true),
    )
    // A new, reconnected, or switched Vercel credential can belong to another team, so adopt
    // its usage as soon as the shared rate limit allows.
    const stopCredential = context.data.on("credential.updated", (event) => {
      if (event.data.integrationID === "vercel" && isActive()) refresh(0, true)
    })
    const stopSwitch = context.data.on("credential.switched", (event) => {
      if (event.data.integrationID === "vercel" && isActive()) refresh(0, true)
    })

    const color = (pct: number | null | undefined) =>
      pct == null
        ? context.theme.text.muted
        : pct >= 90
          ? context.theme.text.feedback.error.base
          : pct >= 70
            ? context.theme.text.feedback.warning.base
            : context.theme.text.muted

    const Part = (props: { label: string; win: () => Window | null | undefined }) => {
      const pct = () => props.win()?.utilization
      const reset = () => (showReset ? untilReset(props.win()?.resets_at, now()) : "")
      return (
        <text fg={color(pct())}>
          {props.label} {percent(pct())}
          {reset() ? ` (${reset()})` : ""}
        </text>
      )
    }

    const errorText = () => {
      const wait = duration(blockedUntil() - now())
      return error() === "rate limited" && wait ? `rate limited, retry in ${wait}` : error()
    }

    const Status = () => {
      // Fetch as soon as a Vercel AI Gateway model gets selected (subject to the shared limits).
      createEffect(() => {
        if (isActive()) refresh(intervalMs)
      })
      return (
        <Show when={isActive()}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            {error() && !usage() ? (
              <text fg={context.theme.text.muted}>Token Pass usage: {errorText()}</text>
            ) : (
              <>
                <Part label="5h" win={() => usage()?.primary} />
                <Part label="mo" win={() => usage()?.secondary} />
                {/* Last request failed: the numbers shown are from an earlier fetch. */}
                <Show when={error()}>
                  <text fg={context.theme.text.muted}>(stale)</text>
                </Show>
              </>
            )}
          </box>
        </Show>
      )
    }

    // Appended to "prompt.footer" (not ".status") so it is the last item on the footer row:
    // the built-in scripts/subagents/shells counts and context info render to its left,
    // and this text stays anchored at the right edge instead of shifting as they appear.
    const slot = context.ui.slot({ append: "prompt.footer", render: () => <Status /> })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "token-pass-usage.refresh",
          title: "Refresh Token Pass usage",
          group: "Token Pass usage",
          palette: true,
          slash: { name: "token-pass-usage" },
          run: async () => {
            // Manual refresh still honours the shared one-per-minute limit and any 429 backoff.
            const ran = await refresh(MIN_GAP_MS)
            const u = usage()
            const numbers = `5h: ${percent(u?.primary?.utilization)} · month: ${percent(u?.secondary?.utilization)}`
            context.ui.toast.show({
              title: "Token Pass usage",
              message: !ran
                ? `Rate limited, retrying in ${duration(blockedUntil() - Date.now()) || "a moment"}. Last: ${numbers}`
                : error()
                  ? `Error: ${errorText()}${u ? `. Last: ${numbers}` : ""}`
                  : numbers,
            })
          },
        },
      ],
    }))

    return () => {
      clearInterval(timer)
      stopEvents()
      stopCredential()
      stopSwitch()
      if (typeof slot === "function") slot()
      // Another plugin may have wrapped our function since, so switch it off even if we can't unwrap it.
      masking = false
      if (session.cost === maskedCost) session.cost = originalCost
    }
  },
})
