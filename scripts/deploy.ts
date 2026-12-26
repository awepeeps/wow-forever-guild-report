#!/usr/bin/env bun
// Deploy a commit to a plain folder (no .git): local "/abs/path" or remote
// "host:path" over ssh/rsync. Usage: bun scripts/deploy.ts [ref] [--check] [--fetch <dir>]
import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_TARGET = ""; // public repository: set DEPLOY_TARGET
const root = join(import.meta.dir, "..");
// Protected runtime paths: include the two templates before the .env.* wildcard
// so they still deploy; nothing here is ever transferred or deleted.
const EXCLUDES = [
  "--include=.env.example",
  "--include=.env.schema",
  "--exclude=.env",
  "--exclude=.env.*",
  "--exclude=.local/",
  "--exclude=node_modules/",
  "--exclude=__pycache__/",
  "--exclude=/.deployed-commit",
  "--exclude=/artifacts/",
  "--exclude=/output/",
  "--exclude=/data/",
  "--exclude=/.reset-state/",
  "--exclude=.~tmp~/",
  "--exclude=/.worktrees/",
  "--exclude=/.deploy-attempts",
];
type Target =
  | { kind: "local"; path: string }
  | { kind: "remote"; host: string; path: string };

function run(command: string, args: string[], options: SpawnSyncOptions = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error)
    throw new Error(`${command} failed: ${result.error.message}`);
  return result;
}
const out = (r: { stdout?: unknown }) =>
  r.stdout == null ? "" : String(r.stdout);
const err = (r: { stderr?: unknown }) =>
  r.stderr == null ? "" : String(r.stderr).trim();
const git = (args: string[]) => run("git", args, { cwd: root });
const label = (t: Target) =>
  t.kind === "local" ? t.path : `${t.host}:${t.path}`;
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
// rsync 3.2.4+ passes remote paths through literally, so they must not be quoted.
// parseTarget limits them to characters that are safe either way.
const remoteSpec = (host: string, path: string) => `${host}:${path}`;
const trimSlash = (path: string) =>
  path.replace(/\/+$/, "") || (path.startsWith("/") ? "/" : "");
const joinPath = (base: string, rel: string) =>
  base === "/" ? `/${rel}` : `${base}/${rel}`;

function parseTarget(raw: string): Target {
  if (raw.startsWith("/")) return { kind: "local", path: trimSlash(raw) };
  const match = /^([^:]+):(.+)$/.exec(raw);
  if (!match)
    throw new Error(`target must be "/absolute/path" or "host:path": ${raw}`);
  const host = match[1] as string,
    path = trimSlash(match[2] as string);
  if (!/^[A-Za-z0-9_.@-]+$/.test(host) || host.startsWith("-"))
    throw new Error(`invalid host in target: ${raw}`);
  if (!/^[A-Za-z0-9_./-]+$/.test(path) || path.startsWith("-")) {
    throw new Error(
      `remote path must use only [A-Za-z0-9_./-] (relative to the home folder): ${path}`,
    );
  }
  return { kind: "remote", host, path };
}

function rsyncDir(target: Target, path = target.path) {
  const dir = path.endsWith("/") ? path : `${path}/`;
  return target.kind === "local" ? dir : remoteSpec(target.host, dir);
}

// Run a shell command on the target (locally through sh, remotely over ssh).
function shell(target: Target, command: string, inherit = false) {
  const [name, args] =
    target.kind === "local"
      ? ["sh", ["-c", command]]
      : ["ssh", [target.host, command]];
  const result = inherit
    ? spawnSync(name as string, args as string[], { stdio: "inherit" })
    : run(name as string, args as string[]);
  if (result.error) throw new Error(`${name} failed: ${result.error.message}`);
  if (target.kind === "remote" && result.status === 255) {
    throw new Error(
      `ssh ${target.host} failed${inherit ? "" : `: ${err(result)}`}`,
    );
  }
  return result;
}

function readDeployed(target: Target) {
  const where = label(target);
  if (shell(target, `test -d ${shellQuote(target.path)}`).status !== 0) {
    throw new Error(`target does not exist: ${where}; create the folder first`);
  }
  if (
    shell(target, `test -e ${shellQuote(joinPath(target.path, ".git"))}`)
      .status === 0
  ) {
    throw new Error(
      `target has a .git entry: ${where}; deploy to a plain folder with no .git (remove .git there)`,
    );
  }
  const read = shell(
    target,
    `cat -- ${shellQuote(joinPath(target.path, ".deployed-commit"))}`,
  );
  if (read.status !== 0)
    throw new Error(
      `target has no .deployed-commit: ${where}; create it with the deployed 40-hex commit id`,
    );
  const sha = out(read).trim();
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new Error(
      `.deployed-commit on ${where} must contain one 40-hex commit id; fix it`,
    );
  if (git(["cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
    throw new Error(
      `.deployed-commit on ${where} names ${sha}, not in this repo; git fetch origin or fix it`,
    );
  }
  return sha;
}

// Commits a failed deploy may have partly copied: their files are not live edits.
function readAttempts(target: Target) {
  const read = shell(
    target,
    `cat -- ${shellQuote(joinPath(target.path, ".deploy-attempts"))}`,
  );
  if (read.status !== 0) return [];
  return out(read)
    .split("\n")
    .filter(
      (sha) =>
        /^[0-9a-f]{40}$/.test(sha) &&
        git(["cat-file", "-e", `${sha}^{commit}`]).status === 0,
    );
}

function extract(commit: string, dir: string, archive: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const made = git(["archive", "--format=tar", `--output=${archive}`, commit]);
  if (made.status !== 0)
    throw new Error(`git archive ${commit} failed: ${err(made)}`);
  const unpacked = run("tar", ["-xf", archive, "-C", dir]);
  if (unpacked.status !== 0) throw new Error(`tar failed: ${err(unpacked)}`);
}

function parseItemized(text: string) {
  const changed = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.length <= 12) continue;
    // A symlink prints as "name -> source target"; compare and fetch by name.
    const path =
      line[1] === "L"
        ? (line.slice(12).split(" -> ")[0] as string)
        : line.slice(12);
    if (path.endsWith("/")) continue; // directory entry
    if (line.startsWith("*deleting")) {
      changed.add(path);
      continue;
    }
    const code = line.slice(0, 11);
    if (code[1] === "d" || /^[.tT]+$/.test(code.slice(2))) continue; // dir or timestamp only
    changed.add(path);
  }
  return changed;
}

function liveChanges(stage: string, target: Target) {
  const result = run("rsync", [
    "-rlE",
    "--checksum",
    "--delete",
    "--dry-run",
    "--itemize-changes",
    ...EXCLUDES,
    `${stage}/`,
    rsyncDir(target),
  ]);
  if (result.status !== 0)
    throw new Error(`rsync dry-run failed: ${err(result)}`);
  return parseItemized(out(result));
}

function deployTree(stage: string, target: Target) {
  const result = run("rsync", [
    "-rlE",
    "--checksum",
    "--delete",
    "--delay-updates",
    ...EXCLUDES,
    `${stage}/`,
    rsyncDir(target),
  ]);
  if (result.status !== 0)
    throw new Error(`rsync deploy failed: ${err(result)}`);
}

function copyArtifacts(target: Target) {
  let jars: string[] = [];
  try {
    const dir = join(root, "artifacts");
    jars = readdirSync(dir)
      .filter((name) => name.endsWith(".jar"))
      .map((name) => join(dir, name));
  } catch {}
  if (jars.length === 0) return;
  const dir = joinPath(target.path, "artifacts");
  if (shell(target, `mkdir -p -- ${shellQuote(dir)}`).status !== 0)
    throw new Error("creating artifacts folder failed");
  const copied = run("rsync", [
    "-rlE",
    "--ignore-existing",
    "--",
    ...jars,
    rsyncDir(target, dir),
  ]);
  if (copied.status !== 0)
    throw new Error(`copying artifacts failed: ${err(copied)}`);
}

function installBunLock(commit: string, target: Target) {
  if (git(["cat-file", "-e", `${commit}:bun.lock`]).status !== 0) return;
  const command = `cd -- ${shellQuote(target.path)} && PATH="$HOME/.local/share/mise/shims:$PATH" bun install --frozen-lockfile`;
  if (shell(target, command, true).status !== 0)
    throw new Error("bun install --frozen-lockfile failed");
}

function writeMarker(target: Target, commit: string) {
  const marker = joinPath(target.path, ".deployed-commit");
  const tmp = joinPath(target.path, `.deployed-commit.tmp-${process.pid}`);
  const command = `printf '%s\\n' ${shellQuote(commit)} > ${shellQuote(tmp)} && mv -f -- ${shellQuote(tmp)} ${shellQuote(marker)}`;
  if (shell(target, command).status !== 0)
    throw new Error("writing .deployed-commit failed");
}

function copyBlockingLive(target: Target, destDir: string, paths: string[]) {
  mkdirSync(destDir, { recursive: true });
  for (const rel of paths) {
    const dest = join(destDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    const source =
      target.kind === "local"
        ? join(target.path, rel)
        : remoteSpec(target.host, joinPath(target.path, rel));
    const result = run("rsync", [
      "-rlE",
      "--ignore-missing-args",
      "--",
      source,
      dest,
    ]);
    if (result.status !== 0)
      throw new Error(`fetching live ${rel} failed: ${err(result)}`);
  }
}

function main() {
  const rawTarget = process.env.DEPLOY_TARGET?.trim() || DEFAULT_TARGET;
  if (!rawTarget)
    throw new Error(
      "DEPLOY_TARGET is required (an absolute folder or host:path)",
    );
  const target = parseTarget(rawTarget);
  let check = false,
    fetchDir = "",
    ref = "origin/main",
    haveRef = false;
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--check") check = true;
    else if (arg === "--fetch") {
      const value = args[++index];
      if (!value) throw new Error("--fetch needs a destination directory");
      fetchDir = value;
    } else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else if (haveRef) throw new Error(`unexpected argument: ${arg}`);
    else {
      ref = arg;
      haveRef = true;
    }
  }

  const fetched = git(["fetch", "-q", "origin"]);
  if (fetched.status !== 0)
    throw new Error(`git fetch origin failed: ${err(fetched)}`);
  const resolved = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (resolved.status !== 0)
    throw new Error(`cannot resolve ${ref} to a commit`);
  const commit = out(resolved).trim();
  if (
    git(["merge-base", "--is-ancestor", commit, "origin/main"]).status !== 0
  ) {
    throw new Error(`${ref} (${commit}) is not on origin/main; merge it first`);
  }

  const oldCommit = readDeployed(target);
  const temp = mkdtempSync(join(tmpdir(), "deploy-"));
  try {
    const oldStage = join(temp, "old"),
      newStage = join(temp, "new");
    extract(oldCommit, oldStage, join(temp, "old.tar"));
    extract(commit, newStage, join(temp, "new.tar"));
    const oldChanges = liveChanges(oldStage, target),
      newChanges = liveChanges(newStage, target);
    let blocking = [...oldChanges]
      .filter((path) => newChanges.has(path))
      .sort();
    for (const [index, attempt] of readAttempts(target).entries()) {
      const stage = join(temp, `attempt-${index}`);
      extract(attempt, stage, join(temp, `attempt-${index}.tar`));
      const changes = liveChanges(stage, target);
      blocking = blocking.filter((path) => changes.has(path));
    }
    if (blocking.length > 0) {
      console.log(
        "blocked by live changes (differ from deployed and new commit):",
      );
      for (const path of blocking) console.log(path);
      if (fetchDir) {
        copyBlockingLive(target, fetchDir, blocking);
        console.log(`copied blocking live files into ${fetchDir}`);
      }
      process.exitCode = 1;
      return;
    }
    if (fetchDir) {
      mkdirSync(fetchDir, { recursive: true });
      console.log("no blocking live files to fetch");
      return;
    }
    if (check) {
      console.log(
        `check: no blocking live changes; would deploy ${oldCommit} -> ${commit}`,
      );
      return;
    }
    const attempts = shellQuote(joinPath(target.path, ".deploy-attempts"));
    if (shell(target, `echo ${commit} >> ${attempts}`).status !== 0)
      throw new Error("writing .deploy-attempts failed");
    deployTree(newStage, target);
    copyArtifacts(target);
    installBunLock(commit, target);
    writeMarker(target, commit);
    if (shell(target, `rm -f -- ${attempts}`).status !== 0)
      throw new Error("removing .deploy-attempts failed");
    console.log(`deployed ${oldCommit} -> ${commit}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(
    `deploy: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
