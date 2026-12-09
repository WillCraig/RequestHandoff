import { describe, expect, it } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeLandingPatch,
  computePatch,
  computeVersion,
  findHardcodedVersionStrings,
  firstParentCount,
  isCommitOnMainChain,
  isValidVersion,
  parseMajorMinor,
  readBaseline,
  resolveHeadVersion,
  resolveLandingVersion,
  resolveVersion,
} from "./version";

describe("version format", () => {
  it("accepts only MAJOR.MINOR.PATCH", () => {
    expect(isValidVersion("0.1.29")).toBe(true);
    expect(isValidVersion("1.0.0")).toBe(true);
    expect(isValidVersion("0.1")).toBe(false);
    expect(isValidVersion("1.0")).toBe(false);
    expect(isValidVersion("v0.1.29")).toBe(false);
    expect(isValidVersion("0.1.29-foo")).toBe(false);
  });

  it("extracts MAJOR.MINOR for the checked-in line", () => {
    expect(parseMajorMinor("0.1.0")).toBe("0.1");
    expect(parseMajorMinor("1.2.62")).toBe("1.2");
  });

  it("rejects a version without PATCH", () => {
    expect(() => parseMajorMinor("1.0")).toThrow();
  });
});

describe("version calculation", () => {
  it("gives the root commit the starting PATCH", () => {
    // count(root) == count(B), so PATCH == starting PATCH.
    expect(computePatch(1, 1, 1)).toBe(1);
    expect(computeVersion("0.1", 1, 1, 1)).toBe("0.1.1");
  });

  it("climbs one PATCH per first-parent commit on main", () => {
    expect(computePatch(1, 29, 1)).toBe(29);
    expect(computeVersion("0.1", 1, 29, 1)).toBe("0.1.29");
    expect(computeVersion("0.1", 1, 30, 1)).toBe("0.1.30");
  });

  it("never resets PATCH within the same MAJOR.MINOR line", () => {
    expect(computePatch(1, 2, 1)).toBe(2);
    expect(computePatch(1, 100, 1)).toBe(100);
  });

  it("landing version is merge-base count plus one", () => {
    // Side-branch commits do not count until they land: even a branch
    // with several commits only advances PATCH by one on arrival.
    // Here the merge-base is the main tip (29), so landing is 30.
    expect(computeLandingPatch(1, 29, 1)).toBe(30);
    expect(computeLandingPatch(1, 1, 1)).toBe(2);
  });

  it("respects a non-1 starting PATCH after a deliberate bump", () => {
    // New baseline at count 14 with starting PATCH 0: that commit is 1.0.0.
    expect(computeVersion("1.0", 0, 14, 14)).toBe("1.0.0");
    expect(computeVersion("1.0", 0, 15, 14)).toBe("1.0.1");
  });
});

describe("version calculation in this repo", () => {
  it("reads the checked-in baseline from gradle.properties", () => {
    const info = readBaseline();
    expect(info.majorMinor).toBe("0.1");
    expect(info.checkedInVersion).toBe("0.1.0");
    expect(info.startingPatch).toBe(1);
    expect(info.baselineCommit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("gives the root commit MAJOR.MINOR.1", () => {
    const info = readBaseline();
    expect(firstParentCount(info.baselineCommit)).toBe(1);
    expect(resolveHeadVersion({ commit: info.baselineCommit })).toBe("0.1.1");
  });

  it("gives HEAD its first-parent version on main", () => {
    const info = readBaseline();
    const countB = firstParentCount(info.baselineCommit);
    const countHead = firstParentCount("HEAD");
    const head = resolveHeadVersion();
    const landing = resolveLandingVersion();
    expect(isValidVersion(head)).toBe(true);
    expect(isValidVersion(landing)).toBe(true);
    expect(head).toBe(computeVersion(info.majorMinor, info.startingPatch, countHead, countB));
    expect(head.startsWith("0.1.")).toBe(true);
    expect(landing.startsWith("0.1.")).toBe(true);
  });

  it("gives the side branch the landing version (merge-base plus one)", () => {
    const info = readBaseline();
    const countB = firstParentCount(info.baselineCommit);
    const base = execSync("git merge-base HEAD origin/main", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const countBase = firstParentCount(base);
    expect(resolveLandingVersion()).toBe(computeVersion(info.majorMinor, info.startingPatch, countBase + 1, countB));
  });

  it("resolves the app version through the same path the build uses", () => {
    const version = resolveVersion();
    expect(isValidVersion(version)).toBe(true);
    expect(version.startsWith("0.1.")).toBe(true);
  });
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd: string, name: string, msg: string): void {
  writeFileSync(join(cwd, name), msg);
  git(cwd, "add .");
  git(cwd, `commit -m "${msg}"`);
}

// Main holds root + gradle.properties (count 2). Baseline is the root.
function setupVersionedRepo(dir: string): string {
  git(dir, "init -b main");
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  commit(dir, "a.txt", "root");
  const root = git(dir, "rev-parse HEAD");
  writeFileSync(
    join(dir, "gradle.properties"),
    [
      "group = com.willcraig.requesthandoff",
      "version = 0.1.0",
      `requesthandoff.version.baseline.commit = ${root}`,
      "requesthandoff.version.baseline.startingPatch = 1",
      "",
    ].join("\n"),
  );
  git(dir, "add gradle.properties");
  git(dir, 'commit -m "gradle.properties"');
  return root;
}

describe("detached HEAD version", () => {
  it("uses HEAD's version for a detached checkout at the tip of main", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      setupVersionedRepo(dir);
      const tip = git(dir, "rev-parse HEAD");
      git(dir, `checkout --detach ${tip}`);
      expect(isCommitOnMainChain({ cwd: dir, mainRef: "main" })).toBe(true);
      // Count is 2, so PATCH is 2 (not the landing +1 = 3).
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe("0.1.2");
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe(resolveHeadVersion({ cwd: dir, mainRef: "main" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the landing version for a detached PR merge ref", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      setupVersionedRepo(dir);
      git(dir, "checkout -b feature");
      commit(dir, "b.txt", "feature");
      const featureTip = git(dir, "rev-parse HEAD");
      // Keep main behind and detach at the would-be merge commit.
      git(dir, "checkout --detach main");
      git(dir, `merge --no-ff ${featureTip} -m merge`);
      // The merge commit is not on main's first-parent chain.
      expect(isCommitOnMainChain({ cwd: dir, mainRef: "main" })).toBe(false);
      // Merge-base is the main tip (count 2), so landing is 0.1.3.
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe("0.1.3");
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe(resolveLandingVersion({ cwd: dir, mainRef: "main" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the landing version for a detached side-branch commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      setupVersionedRepo(dir);
      git(dir, "checkout -b feature");
      commit(dir, "b.txt", "feature1");
      commit(dir, "c.txt", "feature2");
      const featureTip = git(dir, "rev-parse HEAD");
      git(dir, `checkout --detach ${featureTip}`);
      expect(isCommitOnMainChain({ cwd: dir, mainRef: "main" })).toBe(false);
      // Two side commits still land as a single +1 from the main tip.
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe("0.1.3");
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe(resolveLandingVersion({ cwd: dir, mainRef: "main" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the same version at a PR merge ref and on main after the merge", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      setupVersionedRepo(dir);
      git(dir, "checkout -b feature");
      commit(dir, "b.txt", "feature");
      const featureTip = git(dir, "rev-parse HEAD");
      git(dir, "checkout --detach main");
      git(dir, `merge --no-ff ${featureTip} -m merge`);
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe("0.1.3");
      const mergeTip = git(dir, "rev-parse HEAD");
      // Land it on main: the merge commit is now on main's chain.
      git(dir, "branch -f main HEAD");
      git(dir, `checkout --detach ${mergeTip}`);
      expect(isCommitOnMainChain({ cwd: dir, mainRef: "main" })).toBe(true);
      expect(resolveVersion({ cwd: dir, mainRef: "main" })).toBe("0.1.3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hardcoded version scan", () => {
  function writeKotlin(dir: string, text: string): void {
    mkdirSync(join(dir, "src", "main", "kotlin"), { recursive: true });
    writeFileSync(join(dir, "src", "main", "kotlin", "Foo.kt"), text);
  }

  function writePluginXml(dir: string, text: string): void {
    mkdirSync(join(dir, "src", "main", "resources", "META-INF"), { recursive: true });
    writeFileSync(join(dir, "src", "main", "resources", "META-INF", "plugin.xml"), text);
  }

  it("allows version numbers inside historical change-notes entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      writePluginXml(
        dir,
        [
          "<idea-plugin>",
          "    <change-notes><![CDATA[",
          "        <ul>",
          "            <li>0.1.0 — first shipped release.</li>",
          "        </ul>",
          "    ]]></change-notes>",
          "</idea-plugin>",
          "",
        ].join("\n"),
      );
      expect(findHardcodedVersionStrings(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a hardcoded version in Kotlin source", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      writeKotlin(dir, "const val VERSION = \"0.1.30\"\n");
      const hits = findHardcodedVersionStrings(dir);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toContain("Foo.kt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a version in plugin.xml outside change-notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      writePluginXml(dir, '<idea-plugin version="0.1.5">\n    <change-notes><![CDATA[<ul><li>0.1.0 — first release.</li></ul>]]></change-notes>\n</idea-plugin>\n');
      const hits = findHardcodedVersionStrings(dir);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toContain("plugin.xml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("first-parent counts in a scratch repo", () => {
  it("ignores side-branch commits until the merge lands", () => {
    const dir = mkdtempSync(join(tmpdir(), "requesthandoff-version-"));
    try {
      git(dir, "init -b main");
      git(dir, "config user.email test@example.com");
      git(dir, "config user.name Test");
      commit(dir, "a.txt", "root");
      const root = git(dir, "rev-parse HEAD");
      expect(firstParentCount(root, dir)).toBe(1);

      // Side branch with two commits.
      git(dir, "checkout -b feature");
      commit(dir, "b.txt", "feature1");
      commit(dir, "c.txt", "feature2");
      const featureTip = git(dir, "rev-parse HEAD");
      // First-parent count of the feature tip walks main history plus
      // feature commits only through the shared root, but the tip itself
      // is on its own first-parent chain.
      expect(firstParentCount(featureTip, dir)).toBe(3);

      git(dir, "checkout main");
      commit(dir, "d.txt", "main1");
      expect(firstParentCount("HEAD", dir)).toBe(2);

      // Merge the feature branch: main's first-parent chain is
      // root -> main1 -> merge, so the count is 3, not 5.
      git(dir, "merge --no-ff feature -m merge");
      const mergeHead = git(dir, "rev-parse HEAD");
      const countAfterMerge = firstParentCount(mergeHead, dir);
      expect(countAfterMerge).toBe(3);
      // Neither feature commit adds a separate PATCH on main.
      expect(computeVersion("0.1", 1, countAfterMerge, 1)).toBe("0.1.3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
