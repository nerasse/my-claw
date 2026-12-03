import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { captureWorkspace, diffSnapshots, restoreDepot } from "../../src/snapshots/capture.ts";
import { recordRunStart, snapshotOfRuns, clearSessionSnapshots, pruneSessionSnapshots, gcShadows, snapshotsRoot, MAX_SNAPSHOTS_PER_SESSION } from "../../src/snapshots/store.ts";
import { MY_CLAW_DIR } from "../../src/core/config.ts";

describe("snapshots: capture", () => {
  let ws: string;
  let shadows: string;

  // The fixture belongs here, not to whichever test ran first. The repo used to be created by
  // "captures a workspace with nested git depots separately", and the two tests below silently
  // depended on it having run: under --randomize either of them could go first, find no depot to
  // diff, and fail for a reason neither is about. Each test now restores the repo to this state on
  // its way out, so any order works.
  beforeAll(async () => {
    ws = await mkdtemp(join(tmpdir(), "snap-ws-"));
    shadows = await mkdtemp(join(tmpdir(), "snap-sh-"));
    await mkdir(join(ws, "repo"), { recursive: true });
    await mkdir(join(ws, "plain"), { recursive: true });

    const repo = join(ws, "repo");
    await execGit(repo, ["init", "-q"]);
    await execGit(repo, ["config", "user.email", "t@t"]);
    await execGit(repo, ["config", "user.name", "t"]);
    await writeFile(join(repo, "a.txt"), "v1\n");
    await execGit(repo, ["add", "--all"]);
    await execGit(repo, ["commit", "-qm", "init"]);
  });

  afterAll(async () => {
    await rm(ws, { recursive: true, force: true });
    await rm(shadows, { recursive: true, force: true });
  });

  test("captures a workspace with nested git depots separately", async () => {
    const snap = await captureWorkspace(ws, shadows);
    // Root (non-git) + the single nested repo
    expect(snap.depots.length).toBe(2);
    const repoDepot = snap.depots.find((d) => d.root.endsWith("repo"));
    expect(repoDepot).toBeDefined();
    expect(repoDepot!.treeId.length).toBe(40);
  });

  test("captures every depot of a batch, whatever order the workers finish in", async () => {
    // The depots are captured four at a time, so completion order is not the list order; the
    // snapshot is the list, and a depot dropped by the race would be a file `/undo` cannot restore.
    const wide = await mkdtemp(join(tmpdir(), "snap-wide-"));
    const wideShadows = await mkdtemp(join(tmpdir(), "snap-widesh-"));
    try {
      const names = ["a", "b", "c", "d", "e", "f"];
      for (const name of names) {
        const repo = join(wide, name);
        await mkdir(repo, { recursive: true });
        await execGit(repo, ["init", "-q"]);
        await writeFile(join(repo, "file.txt"), `${name}\n`);
      }
      const snap = await captureWorkspace(wide, wideShadows);
      expect(snap.depots.length).toBe(names.length + 1);
      // The root is always first; the nested ones are in discovery order, which the filesystem owns.
      expect(snap.depots[0]!.root).toBe(wide);
      expect(snap.depots.slice(1).map((depot) => depot.root).sort()).toEqual(names.map((name) => join(wide, name)).sort());
      for (const depot of snap.depots) expect(depot.treeId.length).toBe(40);
    } finally {
      await rm(wide, { recursive: true, force: true });
      await rm(wideShadows, { recursive: true, force: true });
    }
  });

  test("diff detects the changed file and restore reverts it", async () => {
    const repo = join(ws, "repo");
    const before = await captureWorkspace(ws, shadows);
    await writeFile(join(repo, "a.txt"), "v2\n");
    const after = await captureWorkspace(ws, shadows);
    const diffs = await diffSnapshots(before, after, shadows);
    const repoDiff = diffs.find((d) => d.root.endsWith("repo"));
    expect(repoDiff).toBeDefined();
    expect(repoDiff!.additions).toBe(1);
    expect(repoDiff!.deletions).toBe(1);

    for (const depot of before.depots) {
      await restoreDepot(depot, shadows);
    }
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("v1\n");
  });

  test("restore removes a file created after the snapshot", async () => {
    const repo = join(ws, "repo");
    const before = await captureWorkspace(ws, shadows);
    await writeFile(join(repo, "new.txt"), "created later\n");
    const after = await captureWorkspace(ws, shadows);
    const diffs = await diffSnapshots(before, after, shadows);
    expect(diffs.some((d) => d.root.endsWith("repo") && d.additions >= 1)).toBe(true);

    for (const depot of before.depots) {
      await restoreDepot(depot, shadows);
    }
    const stillThere = await readFile(join(repo, "new.txt"), "utf8").then(() => true).catch(() => false);
    expect(stillThere).toBe(false);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("v1\n");
  });
});

/**
 * The shadow a depot captured into, found by the worktree it names.
 *
 * The test cannot just chmod a file: CI runs as root, and root reads a 000 file (the first
 * version of this test passed here and failed there). Breaking the shadow itself is what a moved
 * store or a pruned object directory does, and nothing runs as a user who can read through it.
 */
async function shadowOf(shadows: string, workTree: string): Promise<string> {
  for (const name of await readdir(join(shadows, "shadow"))) {
    const config = await readFile(join(shadows, "shadow", name, "config"), "utf8").catch(() => "");
    if (config.includes(`worktree = ${workTree}\n`)) return join(shadows, "shadow", name);
  }
  throw new Error(`no shadow names ${workTree}`);
}

describe("snapshots: a depot that cannot be captured", () => {
  test("is left out, and the depot after it is still captured", async () => {
    // The failed depot used to be spliced out of the list the loop was walking: the next one was
    // skipped, and stayed in the snapshot with an empty tree a restore cannot read. The root is
    // the one broken here because it is always first in the list; the discovery order of the
    // nested depots is the directory's, not the alphabet's.
    const ws = await mkdtemp(join(tmpdir(), "snap-ws5-"));
    const shadows = await mkdtemp(join(tmpdir(), "snap-sh5-"));
    try {
      const repo = join(ws, "nested");
      await mkdir(repo, { recursive: true });
      await execGit(repo, ["init", "-q"]);
      await writeFile(join(repo, "file.txt"), "nested\n");
      await captureWorkspace(ws, shadows);

      const rootShadow = await shadowOf(shadows, ws);
      await rm(rootShadow, { recursive: true, force: true });
      await writeFile(rootShadow, "not a directory");

      const snap = await captureWorkspace(ws, shadows);

      expect(snap.depots.map((depot) => depot.root)).toEqual([repo]);
      expect(snap.depots[0]!.treeId).toHaveLength(40);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(shadows, { recursive: true, force: true });
    }
  });
});

describe("snapshots: the untracked size cap", () => {
  test("a big untracked file stays out, a small one goes in, and the exclude file is not re-appended", async () => {
    // The cap is what keeps a 500 MB blob out of the shadow, and it is now read off git's own
    // untracked list instead of a walk of the whole tree (2026-11-12). What must not change is
    // the outcome: the big file excluded, the small one captured -- and the exclude file
    // derived, not concatenated onto itself once per capture.
    const ws = await mkdtemp(join(tmpdir(), "snap-ws6-"));
    const shadows = await mkdtemp(join(tmpdir(), "snap-sh6-"));
    try {
      const repo = join(ws, "repo");
      await mkdir(repo, { recursive: true });
      await execGit(repo, ["init", "-q"]);
      await writeFile(join(repo, "small.txt"), "kept\n");
      await writeFile(join(repo, "huge.bin"), Buffer.alloc(3 * 1024 * 1024, 1));

      await captureWorkspace(ws, shadows);
      const shadow = await shadowOf(shadows, repo);
      const first = await readFile(join(shadow, "info", "exclude"), "utf8");
      expect(first).toContain("/huge.bin");

      // A second capture of the same depot: same lines, not the same lines twice.
      await captureWorkspace(ws, shadows);
      const second = await readFile(join(shadow, "info", "exclude"), "utf8");
      expect(second).toBe(first);
      expect(second.split("\n").filter((line) => line === "/huge.bin")).toHaveLength(1);

      // The big file is not in the captured tree; the small one is.
      const tree = await gitOut(shadow, repo, ["write-tree"]).then((id) => gitOut(shadow, undefined, ["ls-tree", "-r", "--name-only", id.trim()]));
      expect(tree).toContain("small.txt");
      expect(tree).not.toContain("huge.bin");
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(shadows, { recursive: true, force: true });
    }
  });

  test("a big untracked file whose name is glob syntax stays out too", async () => {
    // An exclude line is a glob, not a literal: `[` in a torrent directory name is a bracket
    // expression. Unescaped, the line matched nothing and `git add --all` hashed 10 GB of video
    // into the shadow on every capture, dying on the file still downloading (2026-12-02: an
    // 8-minute capture, a stop held hostage behind it, zero-depot snapshots, 2.9 GB of orphans).
    const ws = await mkdtemp(join(tmpdir(), "snap-ws8-"));
    const shadows = await mkdtemp(join(tmpdir(), "snap-sh8-"));
    try {
      const dir = join(ws, "[ OxTorrent.com ] S01");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "episode.avi"), Buffer.alloc(3 * 1024 * 1024, 1));
      await writeFile(join(ws, "note.md"), "kept\n");

      const snap = await captureWorkspace(ws, shadows);

      expect(snap.depots).toHaveLength(1);
      const shadow = await shadowOf(shadows, ws);
      const tree = await gitOut(shadow, ws, ["write-tree"]).then((id) => gitOut(shadow, undefined, ["ls-tree", "-r", "--name-only", id.trim()]));
      expect(tree).toContain("note.md");
      expect(tree).not.toContain("episode.avi");
      const excluded = await readFile(join(shadow, "info", "exclude"), "utf8");
      expect(excluded).toContain("/\\[ OxTorrent.com ] S01/episode.avi");
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(shadows, { recursive: true, force: true });
    }
  });
});

describe("snapshots: two captures at once", () => {
  test("a concurrent capture never loses the other's work: one writer per shadow", async () => {
    // Two captures of one shadow happen whenever a run's own capture overlaps the recapture
    // `/undo` makes to show its diff. Git's index is a file with a lock beside it, and the loser
    // of that race drops its whole update instead of failing: measured 3 divergences in 20 before
    // the per-shadow lock, with the diff then reporting no change for a file that did change.
    const ws = await mkdtemp(join(tmpdir(), "snap-ws7-"));
    const shadows = await mkdtemp(join(tmpdir(), "snap-sh7-"));
    try {
      const repo = join(ws, "repo");
      await mkdir(repo, { recursive: true });
      await execGit(repo, ["init", "-q"]);
      await writeFile(join(repo, "a.txt"), "v0\n");

      const before = await captureWorkspace(ws, shadows);
      await writeFile(join(repo, "a.txt"), "v1\n");

      // The end-of-run capture of a previous run, racing the start of the next one.
      const ending = captureWorkspace(ws, shadows);
      const starting = await captureWorkspace(ws, shadows);
      await ending;

      const files = (await diffSnapshots(before, starting, shadows)).reduce((sum, depot) => sum + depot.files, 0);
      expect(files).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(shadows, { recursive: true, force: true });
    }
  });
});

describe("snapshots: store", () => {
  test("a run's snapshot is found by the run id its marker carries, and recorded once", async () => {
    const sessionId = `test-snap-store-${process.pid}-${Date.now()}`;
    const ws = await mkdtemp(join(tmpdir(), "snap-ws2-"));
    const shadows = await mkdtemp(join(tmpdir(), "snap-sh2-"));
    // Point the store at the test shadows
    const old = MY_CLAW_DIR;
    // store uses MY_CLAW_DIR/snapshots — we cannot override it, but the fixture dirs are
    // under tmpdir() which the test harness also redirects. Cleanup is via clearSessionSnapshots.
    try {
      const run = await recordRunStart(sessionId, ws, "run-a");
      expect(run.runId).toBe("run-a");
      expect(run.before.depots.length).toBeGreaterThan(0);
      // The same run recording again (a retry inside it) keeps the earliest state.
      await writeFile(join(ws, "later.txt"), "later\n");
      const again = await recordRunStart(sessionId, ws, "run-a");
      expect(again.before).toEqual(run.before);
      const snap = await snapshotOfRuns(sessionId, ["unknown", "run-a"]);
      expect(snap!.runId).toBe("run-a");
      expect(await snapshotOfRuns(sessionId, ["unknown"])).toBeNull();
    } finally {
      await clearSessionSnapshots(sessionId);
      await rm(ws, { recursive: true, force: true });
      await rm(shadows, { recursive: true, force: true });
      void old;
    }
  });

  test("keeps the recent runs of a session and drops what undo can no longer reach", async () => {
    // Nothing used to delete these. They are the index of the shadow objects, so the retention is
    // decided here and the object prune follows it -- 247 MB of shadows nothing had ever pruned.
    const sessionId = `test-snap-prune-${process.pid}-${Date.now()}`;
    const ws = await mkdtemp(join(tmpdir(), "snap-ws3-"));
    const dir = join(snapshotsRoot(), "session", sessionId);
    try {
      await mkdir(dir, { recursive: true });
      const now = Date.now();
      // 25 runs today, and one from last spring.
      for (let i = 0; i < 25; i++) {
        await writeFile(join(dir, `run-${i}.json`), JSON.stringify({ runId: `run-${i}`, sessionId, before: null, after: null, ts: now - i * 1000 }), "utf8");
      }
      await writeFile(join(dir, "ancient.json"), JSON.stringify({ runId: "ancient", sessionId, before: null, after: null, ts: now - 90 * 24 * 3600 * 1000 }), "utf8");

      await pruneSessionSnapshots(sessionId);

      const left = (await readdir(dir)).sort();
      expect(left).toHaveLength(20);
      expect(left).toContain("run-0.json");
      expect(left).not.toContain("run-20.json");
      expect(left).not.toContain("ancient.json");
    } finally {
      await clearSessionSnapshots(sessionId);
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("the retention rides on the run start, and no run records an end state", async () => {
    // The end-of-run capture had no reader and was half the file I/O of every run; the prune used
    // to live inside it, so moving the retention here is what keeps these files bounded.
    const sessionId = `test-snap-retain-${process.pid}-${Date.now()}`;
    const ws = await mkdtemp(join(tmpdir(), "snap-ws5-"));
    const dir = join(snapshotsRoot(), "session", sessionId);
    try {
      for (let i = 0; i < MAX_SNAPSHOTS_PER_SESSION + 3; i++) {
        await writeFile(join(ws, "note.txt"), `v${i}\n`, "utf8");
        await recordRunStart(sessionId, ws, `run-${i}`);
      }
      expect((await readdir(dir)).length).toBe(MAX_SNAPSHOTS_PER_SESSION);

      const stored = JSON.parse(await readFile(join(dir, `run-${MAX_SNAPSHOTS_PER_SESSION + 2}.json`), "utf8"));
      expect(stored.before.depots.length).toBeGreaterThan(0);
      expect("after" in stored).toBe(false);
    } finally {
      await clearSessionSnapshots(sessionId);
      await rm(ws, { recursive: true, force: true });
    }
  });

  test("the shadow gc runs over every shadow and leaves a fresh capture readable", async () => {
    // A capture writes blobs and trees and no commit, so every object is unreachable and a plain
    // `git gc` would take the lot. The prune window is what keeps a live snapshot readable.
    const sessionId = `test-snap-gc-${process.pid}-${Date.now()}`;
    const ws = await mkdtemp(join(tmpdir(), "snap-ws4-"));
    try {
      await writeFile(join(ws, "note.txt"), "avant", "utf8");
      const run = await recordRunStart(sessionId, ws, "run-gc");
      const treeBefore = run.before.depots[0]?.treeId;
      expect(treeBefore).toBeTruthy();

      await gcShadows();

      // Still there: the object is younger than the prune window.
      const snap = await snapshotOfRuns(sessionId, ["run-gc"]);
      expect(snap!.before.depots[0]!.treeId).toBe(treeBefore!);
    } finally {
      await clearSessionSnapshots(sessionId);
      await rm(ws, { recursive: true, force: true });
    }
  });
});

async function execGit(cwd: string, args: string[]): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)("git", args, { cwd });
}

/** Git against a shadow, with the worktree when the command reads it. */
async function gitOut(shadow: string, workTree: string | undefined, args: string[]): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const env = workTree ? { ...process.env, GIT_DIR: shadow, GIT_WORK_TREE: workTree } : { ...process.env, GIT_DIR: shadow };
  const { stdout } = await promisify(execFile)("git", args, { env });
  return stdout;
}