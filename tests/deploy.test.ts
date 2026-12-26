import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../scripts/deploy.ts");
const roots: string[] = [];
// A git hook exports GIT_DIR and friends. Inherited, they would aim every git
// command below at the real repository instead of the scratch one.
const cleanEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function sh(cwd: string, command: string, args: string[]) {
  const result = spawnSync(command, args, {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

const git = (cwd: string, ...args: string[]) => sh(cwd, "git", args).trim();

function write(dir: string, rel: string, text: string) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");

function seedTarget(repo: string, target: string) {
  const archive = `${target}.seed.tar`;
  git(repo, "archive", "--format=tar", `--output=${archive}`, "HEAD");
  sh(target, "tar", ["-xf", archive, "-C", target]);
  rmSync(archive, { force: true });
  write(target, ".env", "SECRET=keep\n");
  write(target, ".deployed-commit", `${git(repo, "rev-parse", "HEAD")}\n`);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "deploy-test-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const target = join(root, "target");
  sh(root, "git", ["init", "--bare", "--initial-branch=main", origin]);
  sh(root, "git", ["init", "--initial-branch=main", repo]);
  git(repo, "config", "user.name", "Deploy Test");
  git(repo, "config", "user.email", "deploy-test@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.hooksPath", "/dev/null");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  cpSync(SCRIPT, join(repo, "scripts/deploy.ts"));
  write(repo, ".env.example", "EXAMPLE=1\n");
  write(repo, ".env.schema", "SCHEMA=1\n");
  write(repo, "app.txt", "one\n");
  write(repo, "old.txt", "old\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "c1");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "-u", "origin", "main");
  mkdirSync(target);
  seedTarget(repo, target);
  return { root, origin, repo, target };
}

function commit(
  repo: string,
  message: string,
  files: Record<string, string | null>,
) {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(repo, rel);
    if (content === null) rmSync(path, { force: true });
    else write(repo, rel, content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  git(repo, "push", "-q", "origin", "main");
  return git(repo, "rev-parse", "HEAD");
}

function deploy(repo: string, target: string, args: string[] = []) {
  const result = spawnSync(
    process.execPath,
    [join(repo, "scripts/deploy.ts"), ...args],
    {
      cwd: repo,
      env: { ...cleanEnv, DEPLOY_TARGET: target },
      encoding: "utf8",
    },
  );
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("first deploy from a .deployed-commit", () => {
  const { repo, target } = fixture();
  const c1 = git(repo, "rev-parse", "HEAD");
  const result = deploy(repo, target);
  expect(result.code).toBe(0);
  expect(read(target, "app.txt")).toBe("one\n");
  expect(read(target, ".env.example")).toBe("EXAMPLE=1\n");
  expect(read(target, ".env")).toBe("SECRET=keep\n");
  expect(read(target, ".deployed-commit").trim()).toBe(c1);
  expect(result.out).toContain(c1);
}, 20_000);

test("normal update with a removed file", () => {
  const { repo, target } = fixture();
  const c2 = commit(repo, "c2", {
    "app.txt": "two\n",
    "old.txt": null,
    ".env.example": "EXAMPLE=2\n",
  });
  const result = deploy(repo, target);
  expect(result.code).toBe(0);
  expect(read(target, "app.txt")).toBe("two\n");
  expect(existsSync(join(target, "old.txt"))).toBe(false);
  expect(read(target, ".env.example")).toBe("EXAMPLE=2\n");
  expect(read(target, ".env")).toBe("SECRET=keep\n");
  expect(read(target, ".deployed-commit").trim()).toBe(c2);
}, 20_000);

test("blocks on a live edit", () => {
  const { repo, target } = fixture();
  commit(repo, "c2", { "app.txt": "two\n", "new.txt": "new\n" });
  write(target, "app.txt", "live edit\n");
  const result = deploy(repo, target);
  expect(result.code).toBe(1);
  expect(result.out).toContain("app.txt");
  expect(read(target, "app.txt")).toBe("live edit\n");
  expect(existsSync(join(target, "new.txt"))).toBe(false);
  expect(read(target, ".deployed-commit").trim()).toBe(
    git(repo, "rev-parse", "HEAD~1"),
  );
}, 20_000);

test("blocks on an extra live file", () => {
  const { repo, target } = fixture();
  commit(repo, "c2", { "app.txt": "two\n" });
  write(target, "extra.txt", "local only\n");
  const result = deploy(repo, target);
  expect(result.code).toBe(1);
  expect(result.out).toContain("extra.txt");
  expect(read(target, "extra.txt")).toBe("local only\n");
  expect(read(target, "app.txt")).toBe("one\n");
  expect(read(target, ".deployed-commit").trim()).toBe(
    git(repo, "rev-parse", "HEAD~1"),
  );
}, 20_000);

test("does not block when the live edit equals the new commit", () => {
  const { repo, target } = fixture();
  const c2 = commit(repo, "c2", { "app.txt": "two\n" });
  write(target, "app.txt", "two\n");
  const result = deploy(repo, target);
  expect(result.code).toBe(0);
  expect(read(target, "app.txt")).toBe("two\n");
  expect(read(target, ".deployed-commit").trim()).toBe(c2);
}, 20_000);

test("protected files survive and artifacts are copied without deleting", () => {
  const { repo, target } = fixture();
  const c2 = commit(repo, "c2", {
    "app.txt": "two\n",
    "nested/.env.example": "NESTED=1\n",
  });
  write(repo, "artifacts/foo.jar", "jar-bytes\n");
  write(target, ".env.local", "LOCAL=keep\n");
  write(target, "nested/.env", "NESTED_SECRET=keep\n");
  write(target, ".local/state", "state\n");
  write(target, "node_modules/pkg/index.js", "module\n");
  write(target, "__pycache__/x.pyc", "cache\n");
  write(target, "data/world/level.dat", "world\n");
  write(target, "output/log.txt", "log\n");
  write(target, ".reset-state/marker", "reset\n");
  write(target, "artifacts/keep.txt", "keep\n");
  const result = deploy(repo, target);
  expect(result.code).toBe(0);
  expect(read(target, "app.txt")).toBe("two\n");
  expect(read(target, "nested/.env.example")).toBe("NESTED=1\n");
  expect(read(target, ".env")).toBe("SECRET=keep\n");
  expect(read(target, ".env.local")).toBe("LOCAL=keep\n");
  expect(read(target, "nested/.env")).toBe("NESTED_SECRET=keep\n");
  expect(read(target, ".local/state")).toBe("state\n");
  expect(read(target, "node_modules/pkg/index.js")).toBe("module\n");
  expect(read(target, "__pycache__/x.pyc")).toBe("cache\n");
  expect(read(target, "data/world/level.dat")).toBe("world\n");
  expect(read(target, "output/log.txt")).toBe("log\n");
  expect(read(target, ".reset-state/marker")).toBe("reset\n");
  expect(read(target, "artifacts/keep.txt")).toBe("keep\n");
  expect(read(target, "artifacts/foo.jar")).toBe("jar-bytes\n");
  expect(read(target, ".deployed-commit").trim()).toBe(c2);
}, 20_000);

test("refuses a target with .git present", () => {
  const { repo, target } = fixture();
  const c1 = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(target, ".git"));
  const result = deploy(repo, target);
  expect(result.code).toBe(1);
  expect(result.err).toContain(".git");
  expect(read(target, ".deployed-commit").trim()).toBe(c1);
}, 20_000);

test("refuses a target without .deployed-commit", () => {
  const { repo, target } = fixture();
  rmSync(join(target, ".deployed-commit"));
  const result = deploy(repo, target);
  expect(result.code).toBe(1);
  expect(result.err).toContain(".deployed-commit");
}, 20_000);

test("--check changes nothing", () => {
  const { repo, target } = fixture();
  const c1 = git(repo, "rev-parse", "HEAD");
  const c2 = commit(repo, "c2", { "app.txt": "two\n", "new.txt": "new\n" });
  const clear = deploy(repo, target, ["--check"]);
  expect(clear.code).toBe(0);
  expect(clear.out).toContain(c1);
  expect(clear.out).toContain(c2);
  expect(read(target, "app.txt")).toBe("one\n");
  expect(existsSync(join(target, "new.txt"))).toBe(false);
  expect(read(target, ".deployed-commit").trim()).toBe(c1);

  write(target, "app.txt", "live edit\n");
  const blocked = deploy(repo, target, ["--check"]);
  expect(blocked.code).toBe(1);
  expect(blocked.out).toContain("app.txt");
  expect(read(target, "app.txt")).toBe("live edit\n");
  expect(existsSync(join(target, "new.txt"))).toBe(false);
  expect(read(target, ".deployed-commit").trim()).toBe(c1);
}, 20_000);

test("--fetch copies live blocking files", () => {
  const { root, repo, target } = fixture();
  commit(repo, "c2", { "app.txt": "two\n" });
  write(target, "app.txt", "live edit\n");
  write(target, "extra.txt", "extra live\n");
  rmSync(join(target, "old.txt"));
  const fetched = join(root, "fetched");
  const result = deploy(repo, target, ["--fetch", fetched]);
  expect(result.code).toBe(1);
  expect(result.out).toContain("app.txt");
  expect(result.out).toContain("extra.txt");
  expect(result.out).toContain("old.txt");
  expect(read(fetched, "app.txt")).toBe("live edit\n");
  expect(read(fetched, "extra.txt")).toBe("extra live\n");
  expect(existsSync(join(fetched, "old.txt"))).toBe(false);
  expect(read(target, "app.txt")).toBe("live edit\n");
  expect(read(target, "extra.txt")).toBe("extra live\n");
  expect(existsSync(join(target, "old.txt"))).toBe(false);
  expect(read(target, ".deployed-commit").trim()).toBe(
    git(repo, "rev-parse", "HEAD~1"),
  );
}, 20_000);

test("refuses remote paths with unsafe characters before any ssh", () => {
  const { repo, target } = fixture();
  const result = spawnSync(
    process.execPath,
    [join(repo, "scripts/deploy.ts")],
    {
      cwd: repo,
      env: { ...cleanEnv, DEPLOY_TARGET: "host:bad path;rm" },
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("remote path");
  expect(read(target, ".deployed-commit").trim()).toBe(
    git(repo, "rev-parse", "HEAD"),
  );
}, 20_000);

test("blocks on a live symlink retarget", () => {
  const { repo, target } = fixture();
  symlinkSync("app.txt", join(repo, "link"));
  commit(repo, "link", {});
  expect(deploy(repo, target).code).toBe(0);
  rmSync(join(repo, "link"));
  symlinkSync("old.txt", join(repo, "link"));
  commit(repo, "retarget", {});
  rmSync(join(target, "link"));
  symlinkSync("elsewhere", join(target, "link"));
  const result = deploy(repo, target);
  expect(result.code).toBe(1);
  expect(result.out.split("\n")).toContain("link");
  expect(readlinkSync(join(target, "link"))).toBe("elsewhere");
}, 20_000);

test("a leftover rsync staging folder does not block", () => {
  const { repo, target } = fixture();
  commit(repo, "c2", { "app.txt": "two\n" });
  write(target, ".~tmp~/app.txt", "half\n");
  expect(deploy(repo, target).code).toBe(0);
}, 20_000);

test("a fix deploys after a partial failure, and a live edit still blocks", () => {
  const { repo, target } = fixture();
  const c2 = commit(repo, "c2", { "app.txt": "two\n" });
  write(target, "app.txt", "two\n");
  write(target, ".deploy-attempts", `${c2}\n`);
  commit(repo, "c3", { "app.txt": "three\n" });
  write(target, "old.txt", "live edit\n");
  commit(repo, "c4", { "old.txt": "new\n" });
  const blocked = deploy(repo, target);
  expect(blocked.code).toBe(1);
  expect(blocked.out.split("\n")).toContain("old.txt");
  expect(blocked.out.split("\n")).not.toContain("app.txt");
  write(target, "old.txt", "old\n");
  expect(deploy(repo, target).code).toBe(0);
  expect(read(target, "app.txt")).toBe("three\n");
  expect(existsSync(join(target, ".deploy-attempts"))).toBe(false);
}, 20_000);

test("never replaces a jar already there", () => {
  const { repo, target } = fixture();
  write(repo, "artifacts/a.jar", "from the clone\n");
  write(target, "artifacts/a.jar", "live\n");
  expect(deploy(repo, target).code).toBe(0);
  expect(read(target, "artifacts/a.jar")).toBe("live\n");
}, 20_000);
