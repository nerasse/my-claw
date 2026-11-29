import { appFileUrl, authHeaders, latestAppRelease } from "./release-source.ts";
import type { UpdateChannel } from "../../core/release-source.ts";
import type { MyClawConfig } from "../../core/config.ts";
import { myClawAppLog } from "../../utils/logger.ts";

/**
 * The app-update relay: the server is the only thing that holds the release credential, so the
 * phone asks its own server and the server reaches into the release source. The phone never sees the
 * credential, and a release is served through the same authenticated surface as media.
 *
 * The wire shape is deliberately small and version-ish: `{ ok: true, version, apkSize,
 * publishedAt, channel }` or `{ ok: false, error }`. The client compares `version` with its own
 * `versionName` and decides; everything else is presentation. `channel` is what the server
 * resolved, so a phone that follows the server can say so instead of guessing.
 */

export interface AppUpdateOk {
  ok: true;
  version: string;
  apkSize: number;
  publishedAt: string;
  channel: UpdateChannel;
}

export interface AppUpdateError {
  ok: false;
  error: string;
}

export type AppUpdateInfo = AppUpdateOk | AppUpdateError;

/** The server's channel, as config.json spells it. Absent or anything else: stable. */
export function updateChannelOf(config: MyClawConfig): UpdateChannel {
  return config.update?.channel === "nightly" ? "nightly" : "stable";
}

/**
 * Which channel a device update check reads: its own override when it names one, otherwise the
 * server's (default stable). The phone inherits the server's channel by design: the one knob in
 * config.json moves the whole install.
 */
export function resolveUpdateChannel(server: UpdateChannel, requested: string | null): UpdateChannel {
  if (requested === "stable" || requested === "nightly") return requested;
  return server;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
let cached: Partial<Record<UpdateChannel, { at: number; value: AppUpdateInfo }>>;

async function fetchLatest(channel: UpdateChannel): Promise<AppUpdateInfo> {
  const result = await latestAppRelease(channel);
  if (!result.ok) return result;
  const { version, apkSize, publishedAt } = result.release;
  return { ok: true, version, apkSize, publishedAt, channel };
}

/** Last release info per channel, cached for a few minutes so every device check does not hammer the forge. */
export async function latestAppUpdate(channel: UpdateChannel = "stable", force = false): Promise<AppUpdateInfo> {
  const hit = cached?.[channel];
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await fetchLatest(channel);
  cached = { ...cached, [channel]: { at: Date.now(), value } };
  void myClawAppLog("info", "app update check", { channel, ok: value.ok, version: value.ok ? value.version : undefined, size: value.ok ? value.apkSize : undefined, error: value.ok ? undefined : value.error });
  return value;
}

/** A test hook: the cache holds module state and must not leak across files. */
export function resetAppUpdateCache(): void {
  cached = {};
}

/**
 * Streams the APK bytes through the server: the body of the source's response is forwarded as-is,
 * never buffered — a 45 MB archive must not live in memory twice.
 */
export async function streamAppApk(info: AppUpdateOk): Promise<Response> {
  const version = info.version;
  const apkUrl = appFileUrl(version, "apk");
  if (!apkUrl) return new Response("no release source", { status: 502 });
  // A freshly published asset can briefly answer 404 behind the proxy (release.sh and the
  // registry race). One retry after a half second is enough; a stable 404 stays a 502.
  let upstream = await fetch(apkUrl, { headers: authHeaders(apkUrl) });
  if (upstream.status === 404) {
    await new Promise(r => setTimeout(r, 500));
    upstream = await fetch(apkUrl, { headers: authHeaders(apkUrl) });
  }
  if (!upstream.ok || !upstream.body) {
    void myClawAppLog("warn", "app update apk upstream failed", { status: upstream.status });
    return new Response("upstream failed", { status: 502 });
  }
  void myClawAppLog("info", "app update served", { version, size: info.apkSize });
  // The length the cached check carried can disagree with the bytes behind a versioned URL when
  // the source's latest.json lagged its own asset (2026-10-23: 0.6.167 advertised the 0.6.166
  // size). The client refuses a body that does not match the length it was given, so the
  // upstream's own length wins; a chunked upstream names none and the client falls back to the
  // size the check reported.
  const upstreamLength = upstream.headers.get("content-length");
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "content-type": "application/vnd.android.package-archive",
      ...(upstreamLength === null ? {} : { "content-length": upstreamLength }),
      "cache-control": "no-store",
    },
  });
}
