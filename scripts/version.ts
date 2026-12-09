import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

export interface VersionBaselineInfo {
  /** MAJOR.MINOR line, e.g. "0.1" (derived from gradle.properties version). */
  majorMinor: string;
  /** Full checked-in gradle.properties version string, e.g. "0.1.0". */
  checkedInVersion: string;
  /** Baseline commit SHA where the MAJOR.MINOR line started. */
  baselineCommit: string;
  /** PATCH value of the baseline commit. */
  startingPatch: number;
}

export interface ResolveOptions {
  commit?: string;
  mainRef?: string;
  cwd?: string;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;

export function isValidVersion(version: string): boolean {
  return VERSION_RE.test(version);
}

export function parseMajorMinor(version: string): string {
  if (!isValidVersion(version)) {
    throw new Error(`Invalid version "${version}": expected MAJOR.MINOR.PATCH`);
  }
  const parts = version.split(".");
  return `${parts[0]}.${parts[1]}`;
}

export function computePatch(startingPatch: number, countC: number, countB: number): number {
  return startingPatch + countC - countB;
}

export function computeVersion(majorMinor: string, startingPatch: number, countC: number, countB: number): string {
  const patch = computePatch(startingPatch, countC, countB);
  return `${majorMinor}.${patch}`;
}

/** PATCH the side branch will have when it lands: merge-base count + 1. */
export function computeLandingPatch(startingPatch: number, countMergeBase: number, countB: number): number {
  return computePatch(startingPatch, countMergeBase + 1, countB);
}

function git(args: string, cwd?: string): string {
  return execSync(`git ${args}`, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function firstParentCount(commit: string, cwd?: string): number {
  const out = git(`rev-list --first-parent --count ${commit}`, cwd);
  const n = Number(out);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Unexpected first-parent count for ${commit}: "${out}"`);
  }
  return n;
}

export function mergeBase(a: string, b: string, cwd?: string): string {
  return git(`merge-base ${a} ${b}`, cwd);
}

export function getCurrentBranch(cwd?: string): string {
  try {
    return git("rev-parse --abbrev-ref HEAD", cwd);
  } catch {
    return "HEAD";
  }
}

/**
 * True when the commit sits on the first-parent chain of the default
 * branch (`git rev-list --first-parent <mainRef>`), regardless of the
 * checked-out branch name. GitHub Actions `actions/checkout` always
 * leaves HEAD detached, so the branch name cannot decide this.
 */
export function isCommitOnMainChain(opts: ResolveOptions = {}): boolean {
  const commit = opts.commit ?? "HEAD";
  const mainRef = opts.mainRef ?? resolveMainRef(opts.cwd);
  let commitSha: string;
  try {
    commitSha = git(`rev-parse ${commit}`, opts.cwd);
  } catch {
    return false;
  }
  let chain: string;
  try {
    chain = git(`rev-list --first-parent ${mainRef}`, opts.cwd);
  } catch {
    return false;
  }
  return chain.split("\n").some((line) => line.trim() === commitSha);
}

/** Prefer origin/main, fall back to local main. */
export function resolveMainRef(cwd?: string): string {
  for (const ref of ["origin/main", "main"]) {
    try {
      git(`rev-parse --verify ${ref}`, cwd);
      return ref;
    } catch {
      continue;
    }
  }
  return "main";
}

interface GradleProperties {
  version?: string;
  baselineCommit?: string;
  startingPatch?: string;
}

export function parseGradleProperties(text: string): GradleProperties {
  const props: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    // gradle.properties accepts "key = value", "key=value" or "key: value".
    const match = /^([^=:]+)[=:](.*)$/.exec(line);
    if (!match) continue;
    props[match[1].trim()] = match[2].trim();
  }
  return {
    version: props["version"],
    baselineCommit: props["requesthandoff.version.baseline.commit"],
    startingPatch: props["requesthandoff.version.baseline.startingPatch"],
  };
}

function toBaselineInfo(props: GradleProperties, source: string): VersionBaselineInfo {
  if (typeof props.version !== "string" || !isValidVersion(props.version)) {
    throw new Error(`${source} version must be MAJOR.MINOR.PATCH, got "${String(props.version)}"`);
  }
  if (typeof props.baselineCommit !== "string" || !/^[0-9a-f]{40}$/i.test(props.baselineCommit)) {
    throw new Error(`${source} is missing requesthandoff.version.baseline.commit (full SHA)`);
  }
  const startingPatch = Number(props.startingPatch);
  if (!Number.isInteger(startingPatch) || startingPatch < 0) {
    throw new Error(`${source} requesthandoff.version.baseline.startingPatch must be a non-negative integer, got "${String(props.startingPatch)}"`);
  }
  return {
    majorMinor: parseMajorMinor(props.version),
    checkedInVersion: props.version,
    baselineCommit: props.baselineCommit.toLowerCase(),
    startingPatch,
  };
}

export function readBaseline(cwd?: string): VersionBaselineInfo {
  const root = cwd ?? process.cwd();
  const raw = readFileSync(join(root, "gradle.properties"), "utf8");
  return toBaselineInfo(parseGradleProperties(raw), "gradle.properties");
}

/** Version of the given commit itself (correct when on main). */
export function resolveHeadVersion(opts: ResolveOptions = {}): string {
  const info = readBaseline(opts.cwd);
  const countB = firstParentCount(info.baselineCommit, opts.cwd);
  const countC = firstParentCount(opts.commit ?? "HEAD", opts.cwd);
  return computeVersion(info.majorMinor, info.startingPatch, countC, countB);
}

/** Version the current HEAD will have once merged onto main. */
export function resolveLandingVersion(opts: ResolveOptions = {}): string {
  const info = readBaseline(opts.cwd);
  const countB = firstParentCount(info.baselineCommit, opts.cwd);
  const mainRef = opts.mainRef ?? resolveMainRef(opts.cwd);
  const base = mergeBase(opts.commit ?? "HEAD", mainRef, opts.cwd);
  const countBase = firstParentCount(base, opts.cwd);
  const patch = computeLandingPatch(info.startingPatch, countBase, countB);
  return `${info.majorMinor}.${patch}`;
}

/**
 * App version for the current checkout: HEAD's version when HEAD is on
 * the default branch's first-parent chain, otherwise the landing
 * version (merge-base + 1) for a side branch (see rule point 2).
 * Branch names are not used: checkout is detached in CI.
 */
export function resolveVersion(opts: ResolveOptions = {}): string {
  const mainRef = opts.mainRef ?? resolveMainRef(opts.cwd);
  const commit = opts.commit ?? "HEAD";
  if (commit !== "HEAD") {
    return resolveHeadVersion({ ...opts, mainRef, commit });
  }
  if (isCommitOnMainChain({ commit, mainRef, cwd: opts.cwd })) {
    return resolveHeadVersion({ ...opts, mainRef, commit });
  }
  return resolveLandingVersion({ ...opts, mainRef, commit });
}

/**
 * Tag plan: every first-parent commit of mainRef from the baseline commit
 * (inclusive) to the tip, oldest first, with the version it carries:
 * MAJOR.MINOR.(startingPatch + count(c) - count(baseline)). Commits before
 * the baseline are not tagged. Throws when the baseline is not on the
 * first-parent chain of mainRef.
 */
export function tagPlan(opts: ResolveOptions = {}): { sha: string; version: string }[] {
  const info = readBaseline(opts.cwd);
  const mainRef = opts.mainRef ?? resolveMainRef(opts.cwd);
  const chain = git("rev-list --first-parent --reverse " + mainRef, opts.cwd)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const start = chain.indexOf(info.baselineCommit);
  if (start < 0) {
    throw new Error("Baseline commit " + info.baselineCommit + " is not on the first-parent chain of " + mainRef);
  }
  return chain.slice(start).map((sha, offset) => ({
    sha,
    version: computeVersion(info.majorMinor, info.startingPatch, offset + 1, 1),
  }));
}

/** Alias used by build scripts. */
export function getAppVersion(): string {
  return resolveVersion();
}

/**
 * Hardcoded version strings that would bypass the git computation.
 * Kotlin sources must never carry a version number. plugin.xml may carry
 * historical release numbers inside <change-notes> entries (those describe
 * what shipped), but a version anywhere else in plugin.xml is a hit. The
 * Postman Collection v2.1 schema URL (COLLECTION_SCHEMA) is a third-party
 * schema version, not the app version, so it is neutralised before the scan.
 */
export function findHardcodedVersionStrings(cwd?: string): string[] {
  const root = cwd ?? process.cwd();
  const hits: string[] = [];
  const pattern = /\bv?\d+\.\d+\.\d+\b/;

  const kotlinRoots = [join(root, "src", "main", "kotlin"), join(root, "core", "src", "main", "kotlin")];
  for (const kotlinRoot of kotlinRoots) {
  if (existsSync(kotlinRoot)) {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (full.endsWith(".kt")) files.push(full);
      }
    };
    walk(kotlinRoot);
    for (const file of files) {
      const text = readFileSync(file, "utf8").replace(
        /collection\/v\d+\.\d+\.\d+\/collection\.json/g,
        "collection/SCHEMA/collection.json",
      );
      if (pattern.test(text)) hits.push(file);
    }
  }
  }

  const pluginXml = join(root, "src", "main", "resources", "META-INF", "plugin.xml");
  if (existsSync(pluginXml)) {
    const withoutHistory = readFileSync(pluginXml, "utf8").replace(/<change-notes>[\s\S]*?<\/change-notes>/g, "");
    if (pattern.test(withoutHistory)) hits.push(pluginXml);
  }
  return hits;
}

/**
 * True when a plugin zip in build/distributions is named for the given
 * version and contains a jar whose META-INF/plugin.xml stamps it. The
 * version itself comes from pluginConfiguration.version in
 * build.gradle.kts, which computes it from git, and the zip name follows
 * from the same computed value.
 */
export function builtProductContainsVersion(version: string, cwd?: string): boolean {
  const root = join(cwd ?? process.cwd(), "build", "distributions");
  if (!existsSync(root)) return false;
  const zips = readdirSync(root).filter((f) => f.endsWith(".zip"));
  if (zips.length === 0) return false;
  const tmp = mkdtempSync(join(tmpdir(), "requesthandoff-zip-"));
  try {
    for (const zip of zips) {
      const zipPath = join(root, zip);
      let listing = "";
      try {
        listing = execSync(`unzip -l ${JSON.stringify(zipPath)}`, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        continue;
      }
      const jars = listing
        .split("\n")
        .map((line) => line.trim().split(/\s+/).pop() ?? "")
        .filter((name) => name.endsWith(".jar"));
      for (const jarEntry of jars) {
        const jarPath = join(tmp, "plugin.jar");
        try {
          execSync(`unzip -p ${JSON.stringify(zipPath)} ${JSON.stringify(jarEntry)} > ${JSON.stringify(jarPath)}`, {
            stdio: ["ignore", "pipe", "pipe"],
          });
          const pluginXml = execSync(`unzip -p ${JSON.stringify(jarPath)} META-INF/plugin.xml`, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          if (pluginXml.includes(`<version>${version}</version>`) && zip.endsWith(`-${version}.zip`)) return true;
        } catch {
          continue;
        }
      }
    }
    return false;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function checkIntentionalBump(input: {
  baseRef: string;
  labels: string[];
  body: string;
  cwd?: string;
}): { changed: boolean; declared: boolean } {
  const cwd = input.cwd;
  let baseProps: GradleProperties;
  try {
    const out = execSync(`git show ${input.baseRef}:gradle.properties`, {
      encoding: "utf8",
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    baseProps = parseGradleProperties(out);
  } catch {
    return { changed: false, declared: true };
  }
  const headProps = parseGradleProperties(readFileSync(join(cwd ?? process.cwd(), "gradle.properties"), "utf8"));
  const baseMajorMinor = typeof baseProps.version === "string" && isValidVersion(baseProps.version) ? parseMajorMinor(baseProps.version) : null;
  const headMajorMinor = typeof headProps.version === "string" && isValidVersion(headProps.version) ? parseMajorMinor(headProps.version) : null;
  // Establishing the first baseline (base had none) is setup, not a bump.
  const hadBaseline = typeof baseProps.baselineCommit === "string" && baseProps.baselineCommit !== "";
  const baselineChanged =
    hadBaseline &&
    (baseProps.baselineCommit !== headProps.baselineCommit || baseProps.startingPatch !== headProps.startingPatch);
  const changed = baseMajorMinor !== headMajorMinor || baselineChanged;
  if (!changed) return { changed: false, declared: true };
  const labels = Array.isArray(input.labels) ? input.labels : [];
  const hasLabel = labels.some((label) => String(label).toLowerCase() === "version-bump");
  const bodyDeclares = /version-bump/i.test(input.body ?? "");
  return { changed: true, declared: hasLabel || bodyDeclares };
}

function parseLabelsEnv(): string[] {
  try {
    const parsed = JSON.parse(process.env["PR_LABELS"] ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.map((l) => String(l)) : [];
  } catch {
    return [];
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const cmd = args.find((a) => !a.startsWith("-"));
  const hasCheck = args.includes("--check");
  if (cmd === undefined && args.includes("--tag-plan")) {
    for (const entry of tagPlan()) console.log(entry.sha + " v" + entry.version);
    return;
  }
  if (cmd === undefined && args.includes("--print")) {
    console.log(resolveVersion());
    return;
  }
  if (hasCheck) {
    const version = resolveVersion();
    if (!isValidVersion(version)) {
      console.error(`Computed version "${version}" is not MAJOR.MINOR.PATCH`);
      process.exit(1);
    }
    const info = readBaseline();
    if (!version.startsWith(`${info.majorMinor}.`)) {
      console.error(`Computed version "${version}" does not start with MAJOR.MINOR "${info.majorMinor}" from gradle.properties`);
      process.exit(1);
    }
    if (!isValidVersion(info.checkedInVersion)) {
      console.error(`Checked-in version "${info.checkedInVersion}" is not MAJOR.MINOR.PATCH`);
      process.exit(1);
    }
    const hardcoded = findHardcodedVersionStrings();
    if (hardcoded.length > 0) {
      console.error(`Hardcoded version strings found (use the computed version): ${hardcoded.join(", ")}`);
      process.exit(1);
    }
    if (args.includes("--check-built")) {
      if (!existsSync(join(process.cwd(), "build", "distributions"))) {
        console.error("No build/distributions plugin zip found for --check-built");
        process.exit(1);
      }
      if (!builtProductContainsVersion(version)) {
        console.error(`Built product does not contain computed version "${version}"`);
        process.exit(1);
      }
    } else if (existsSync(join(process.cwd(), "build", "distributions"))) {
      if (!builtProductContainsVersion(version)) {
        console.error(`Built product does not contain computed version "${version}"`);
        process.exit(1);
      }
    }
    const baseRefFlag = args.find((a) => a.startsWith("--base-ref="));
    const eventName = process.env["GITHUB_EVENT_NAME"] ?? "";
    const baseRef = baseRefFlag ? baseRefFlag.slice("--base-ref=".length) : (process.env["BASE_REF"] ?? "origin/main");
    const isPR = eventName === "pull_request" || baseRefFlag !== undefined;
    if (isPR) {
      const labels = parseLabelsEnv();
      const body = process.env["PR_BODY"] ?? "";
      const result = checkIntentionalBump({ baseRef, labels, body });
      if (result.changed && !result.declared) {
        console.error(
          `MAJOR.MINOR or baseline changed vs ${baseRef} without a deliberate bump (add the "version-bump" label or mention version-bump in the PR body)`,
        );
        process.exit(1);
      }
    }
    console.log(version);
    return;
  }
  // Default: print the app version.
  console.log(resolveVersion());
}

const invokedAsScript = process.argv[1] !== undefined && process.argv[1].endsWith("version.ts");
if (invokedAsScript) {
  main();
}
