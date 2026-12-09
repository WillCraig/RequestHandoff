import { describe, expect, it } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tagPlan } from "./version";

const SCRIPTS = import.meta.dir;

function git(cwd: string, args: string): string {
  return execSync("git " + args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd: string, name: string, msg: string): string {
  writeFileSync(join(cwd, name), msg);
  git(cwd, "add .");
  git(cwd, 'commit -m "' + msg + '"');
  return git(cwd, "rev-parse HEAD");
}

interface Scratch {
  base: string;
  remote: string;
  work: string;
  shas: string[]; // main first-parent chain, oldest first
  baseline: string;
}

// root (pre-baseline), baseline commit with gradle.properties, then 3 more.
// Baseline is the SECOND commit, so the root must never be tagged.
function setup(): Scratch {
  const base = mkdtempSync(join(tmpdir(), "rh-tag-backfill-"));
  const remote = join(base, "remote.git");
  const work = join(base, "work");
  mkdirSync(remote);
  mkdirSync(work);
  git(remote, "init --bare -b main");
  git(work, "init -b main");
  git(work, "config user.email test@example.com");
  git(work, "config user.name Test");
  const root = commit(work, "a.txt", "root");
  const baseline = commit(work, "b.txt", "baseline");
  writeFileSync(
    join(work, "gradle.properties"),
    [
      "group = com.willcraig.requesthandoff",
      "version = 0.1.0",
      "requesthandoff.version.baseline.commit = " + baseline,
      "requesthandoff.version.baseline.startingPatch = 5",
      "",
    ].join("\n"),
  );
  git(work, "add gradle.properties");
  git(work, 'commit -m "props"');
  const c3 = git(work, "rev-parse HEAD");
  const c4 = commit(work, "c.txt", "c4");
  const c5 = commit(work, "d.txt", "c5");
  git(work, "remote add origin " + remote);
  git(work, "push -q origin main");
  mkdirSync(join(work, "scripts"));
  copyFileSync(join(SCRIPTS, "version.ts"), join(work, "scripts", "version.ts"));
  copyFileSync(join(SCRIPTS, "tag-backfill.sh"), join(work, "scripts", "tag-backfill.sh"));
  return { base, remote, work, shas: [root, baseline, c3, c4, c5], baseline };
}

function run(s: Scratch, env: Record<string, string> = {}) {
  const r = spawnSync("bash", [join(s.work, "scripts", "tag-backfill.sh")], {
    cwd: s.work,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function remoteTags(s: Scratch): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of git(s.remote, "for-each-ref --format='%(refname:short) %(*objectname) %(objectname) %(objecttype)' refs/tags").split("\n")) {
    if (line === "") continue;
    const [tag, peeled, obj, type] = line.replace(/'/g, "").split(" ");
    expect(type).toBe("tag"); // annotated
    out[tag] = peeled || obj;
  }
  return out;
}

describe("tagPlan", () => {
  it("covers the baseline through the tip and skips pre-baseline commits", () => {
    const s = setup();
    try {
      git(s.work, "fetch -q origin");
      const plan = tagPlan({ cwd: s.work, mainRef: "origin/main" });
      expect(plan.map((p) => p.version)).toEqual(["0.1.5", "0.1.6", "0.1.7", "0.1.8"]);
      expect(plan.map((p) => p.sha)).toEqual(s.shas.slice(1));
    } finally {
      rmSync(s.base, { recursive: true, force: true });
    }
  });
});

describe("tag-backfill.sh", () => {
  it("backfills every missing tag, then is idempotent", () => {
    const s = setup();
    try {
      const first = run(s);
      expect(first.code).toBe(0);
      const tags = remoteTags(s);
      expect(tags).toEqual({
        "v0.1.5": s.shas[1],
        "v0.1.6": s.shas[2],
        "v0.1.7": s.shas[3],
        "v0.1.8": s.shas[4],
      });
      const second = run(s);
      expect(second.code).toBe(0);
      expect(second.out).toContain("0 missing tags");
      expect(remoteTags(s)).toEqual(tags);
    } finally {
      rmSync(s.base, { recursive: true, force: true });
    }
  });

  it("only fills the gaps and leaves existing tags alone", () => {
    const s = setup();
    try {
      git(s.work, 'tag -a v0.1.7 -m v0.1.7 ' + s.shas[3]);
      git(s.work, "push -q origin v0.1.7");
      const before = git(s.remote, "rev-parse refs/tags/v0.1.7");
      const r = run(s);
      expect(r.code).toBe(0);
      expect(r.out).toContain("3 missing tags");
      expect(git(s.remote, "rev-parse refs/tags/v0.1.7")).toBe(before);
      expect(Object.keys(remoteTags(s)).sort()).toEqual(["v0.1.5", "v0.1.6", "v0.1.7", "v0.1.8"]);
    } finally {
      rmSync(s.base, { recursive: true, force: true });
    }
  });

  it("never moves a conflicting tag, fails, and still creates the rest", () => {
    const s = setup();
    try {
      // v0.1.6 belongs on shas[2]; plant it on shas[4].
      git(s.work, "tag -a v0.1.6 -m wrong " + s.shas[4]);
      git(s.work, "push -q origin v0.1.6");
      const before = git(s.remote, "rev-parse refs/tags/v0.1.6");
      const r = run(s);
      expect(r.code).toBe(1);
      expect(r.out).toContain("Refusing to move it");
      expect(git(s.remote, "rev-parse refs/tags/v0.1.6")).toBe(before);
      const tags = remoteTags(s);
      expect(tags["v0.1.6"]).toBe(s.shas[4]);
      expect(tags["v0.1.5"]).toBe(s.shas[1]);
      expect(tags["v0.1.7"]).toBe(s.shas[3]);
      expect(tags["v0.1.8"]).toBe(s.shas[4]);
    } finally {
      rmSync(s.base, { recursive: true, force: true });
    }
  });

  it("dry run changes nothing", () => {
    const s = setup();
    try {
      const r = run(s, { TAG_DRY_RUN: "1" });
      expect(r.code).toBe(0);
      expect(r.out).toContain("Would tag");
      expect(git(s.remote, "tag")).toBe("");
    } finally {
      rmSync(s.base, { recursive: true, force: true });
    }
  });
});
