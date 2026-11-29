/**
 * Where releases come from: docs/release-source.md.
 *
 * Two shapes. A GitHub repository URL resolves the newest tag from the `/releases/latest`
 * redirect and builds asset URLs from it: no API, no token, no rate limit. Anything else keeps
 * the neutral layout a self-hosted hub serves, where a key may guard it.
 *
 * The old `https://dl.kssimi.fr/my-claw` now means the GitHub repository: it is mapped here so an
 * install that still carries it in `.env` starts reading GitHub on its next check, without a
 * rewrite step that could fail halfway.
 */

export interface ReleaseSource {
  kind: "github" | "layout";
  /** The server repository, or the layout base. No trailing slash. */
  server: string;
  /** Where the APK and the web bundle live: a sibling repository, or the same base. */
  app: string;
  key?: string;
}

/**
 * Which releases the updaters follow -- docs/auto-update.md. Stable reads `/releases/latest`
 * (GitHub never points it at a prerelease). Nightly reads the newest prerelease cut from main,
 * a tag that IS its version: `0.7.216-nightly.1604`. A layout hub always decides for itself
 * (its latest.json), so the channel only changes what a GitHub source resolves.
 */
export type UpdateChannel = "stable" | "nightly";

export const NIGHTLY_VERSION = /^\d+\.\d+\.\d+-nightly\.\d+$/;

export const isNightlyVersion = (v: string): boolean => NIGHTLY_VERSION.test(v);

export const DEFAULT_RELEASE_URL = "https://github.com/nerasse/my-claw";
const LEGACY_RELEASE_URL = "https://dl.kssimi.fr/my-claw";

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
};

const trim = (url: string): string => url.replace(/\/+$/, "");

export function normalizeReleaseUrl(url: string): string {
  const trimmed = trim(url);
  return trimmed === LEGACY_RELEASE_URL ? DEFAULT_RELEASE_URL : trimmed;
}

function githubRepo(url: string): { owner: string; repo: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.hostname !== "github.com") return undefined;
  const [owner, repo] = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
  return owner && repo ? { owner, repo } : undefined;
}

export function isGithubSource(url: string): boolean {
  return githubRepo(normalizeReleaseUrl(url)) !== undefined;
}

export function releaseSource(): ReleaseSource | undefined {
  const configured = env("MY_CLAW_RELEASE_URL");
  if (!configured) return undefined;
  const url = normalizeReleaseUrl(configured);
  const repo = githubRepo(url);
  if (!repo) {
    const key = env("MY_CLAW_RELEASE_KEY");
    return { kind: "layout", server: url, app: url, ...(key ? { key } : {}) };
  }
  const app = env("MY_CLAW_APP_RELEASE_URL") ?? `https://github.com/${repo.owner}/${repo.repo}-app`;
  return { kind: "github", server: url, app: normalizeReleaseUrl(app) };
}

/** The key only travels to the layout it was issued for, over the same origin and scheme. */
export function authHeaders(url: string, source = releaseSource()): Record<string, string> {
  if (!source || source.kind !== "layout" || !source.key) return {};
  try {
    const target = new URL(url);
    const home = new URL(source.server);
    if (target.origin !== home.origin) return {};
    return { Authorization: `Bearer ${source.key}` };
  } catch {
    return {};
  }
}

/**
 * The tag of a release, as its download URL spells it: stable tags carry the `v`, a nightly tag
 * is its own version (`0.7.216-nightly.1604`). Every asset URL builder goes through this.
 */
export function releaseTagOf(version: string): string {
  return isNightlyVersion(version) ? version : `v${version}`;
}

interface GithubReleaseEntry {
  tag_name?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  assets?: unknown;
}

/**
 * The releases of a GitHub repository, newest first as the API serves them, filtered to nothing:
 * the callers pick their channel out of the entries. No token: a public repository answers.
 */
export async function githubReleaseList(repo: string): Promise<GithubReleaseEntry[]> {
  const parsed = githubRepo(trim(repo));
  if (!parsed) return [];
  try {
    const response = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/releases?per_page=30`,
      { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const releases = (await response.json().catch(() => undefined)) as GithubReleaseEntry[] | undefined;
    return Array.isArray(releases) ? releases.filter((r) => typeof r === "object" && r !== null) : [];
  } catch {
    return [];
  }
}

/**
 * The newest nightly of a repository: the first prerelease whose tag is a nightly version,
 * newest published first.
 */
async function githubNightlyVersion(repo: string): Promise<string | undefined> {
  const releases = await githubReleaseList(repo);
  const nightlies = releases
    .filter((r) => r.prerelease === true && typeof r["tag_name"] === "string" && NIGHTLY_VERSION.test(r["tag_name"]))
    .sort((a, b) => String(b["published_at"] ?? "").localeCompare(String(a["published_at"] ?? "")));
  const tag = nightlies[0]?.["tag_name"];
  return typeof tag === "string" ? tag : undefined;
}

/** The newest version of a repository for a channel: stable strips the `v`, nightly is its tag. */
export async function githubLatestVersion(repo: string, channel: UpdateChannel = "stable"): Promise<string | undefined> {
  if (channel === "nightly") return githubNightlyVersion(repo);
  try {
    const response = await fetch(`${trim(repo)}/releases/latest`, {
      redirect: "manual",
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(20_000),
    });
    await response.body?.cancel();
    const tag = (response.headers.get("location") ?? "").split("/").pop() ?? "";
    return /^v?\d+\.\d+\.\d+$/.test(tag) ? tag.replace(/^v/, "") : undefined;
  } catch {
    return undefined;
  }
}

async function layoutVersion(url: string, source: ReleaseSource): Promise<string | undefined> {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", ...authHeaders(url, source) },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body = (await response.json().catch(() => undefined)) as { version?: unknown } | undefined;
    return typeof body?.version === "string" && /^\d+\.\d+\.\d+$/.test(body.version) ? body.version : undefined;
  } catch {
    return undefined;
  }
}

export async function latestServerVersion(
  source = releaseSource(),
  channel: UpdateChannel = "stable",
): Promise<string | undefined> {
  if (!source) return undefined;
  if (source.kind === "github") return githubLatestVersion(source.server, channel);
  return layoutVersion(`${source.server}/server/latest.json`, source);
}

/** The node binaries ship with the server on GitHub; a layout keeps its own `node` component. */
export async function latestNodeVersion(
  source = releaseSource(),
  channel: UpdateChannel = "stable",
): Promise<string | undefined> {
  if (!source) return undefined;
  if (source.kind === "github") return githubLatestVersion(source.server, channel);
  return layoutVersion(`${source.server}/node/latest.json`, source);
}

const versionOf = (version: string): string => version.replace(/^v/, "");

export function serverTarballUrl(version: string, source = releaseSource()): string | undefined {
  if (!source) return undefined;
  const v = versionOf(version);
  const name = `my-claw-${v}-linux-x64.tar.gz`;
  return source.kind === "github"
    ? `${source.server}/releases/download/${releaseTagOf(v)}/${name}`
    : `${source.server}/server/${v}/${name}`;
}

export function nodeAssetUrl(version: string, name: string, source = releaseSource()): string | undefined {
  if (!source) return undefined;
  const v = versionOf(version);
  return source.kind === "github"
    ? `${source.server}/releases/download/${releaseTagOf(v)}/${name}`
    : `${source.server}/node/${v}/${name}`;
}

export function appAssetUrl(version: string, name: string, source = releaseSource()): string | undefined {
  if (!source) return undefined;
  const v = versionOf(version);
  return source.kind === "github"
    ? `${source.app}/releases/download/${releaseTagOf(v)}/${name}`
    : `${source.app}/app/${v}/${name}`;
}
