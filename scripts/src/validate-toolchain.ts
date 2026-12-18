#!/usr/bin/env ts-node
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..", "..");
const TOOLCHAIN_PATH = path.join(ROOT, "contracts", "rust-toolchain.toml");
const EXPECTED_RUST = "1.81.0";
const EXPECTED_SOROBAN_SDK = "29.0.1";

export type DevScope = "app-only" | "indexer" | "contracts" | "full-demo";

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
}

export interface PreflightDeps {
  root: string;
  run: (command: string, args: string[], cwd: string) => CommandResult;
  readFile: (filePath: string) => string | null;
  exists: (filePath: string) => boolean;
  env: NodeJS.ProcessEnv;
}

export interface PreflightCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  hint?: string;
  optional?: boolean;
}

export interface PreflightReport {
  scope: DevScope;
  checks: PreflightCheck[];
  ok: boolean;
}

interface ToolchainPin {
  channel: string;
  targets: string[];
  components: string[];
}

const SCOPES: DevScope[] = ["app-only", "indexer", "contracts", "full-demo"];

const SUPPORTED_NODE_NPM: Array<{ node: number; npm: number }> = [
  { node: 18, npm: 9 },
  { node: 22, npm: 10 },
  { node: 24, npm: 11 },
];

const REQUIRED_ENV_BY_SCOPE: Record<DevScope, string[]> = {
  "app-only": ["NEXT_PUBLIC_API_URL"],
  indexer: ["DATABASE_URL", "STELLAR_RPC_URL"],
  contracts: ["STELLAR_RPC_URL"],
  "full-demo": ["DATABASE_URL", "STELLAR_RPC_URL", "NEXT_PUBLIC_API_URL"],
};

const OPTIONAL_ENV_BY_SCOPE: Record<DevScope, string[]> = {
  "app-only": ["NEXT_PUBLIC_WALLET_URL"],
  indexer: ["STELLAR_NETWORK"],
  contracts: ["STELLAR_NETWORK"],
  "full-demo": ["STELLAR_NETWORK", "NEXT_PUBLIC_WALLET_URL"],
};

const WORKSPACE_DEPS_BY_SCOPE: Record<DevScope, string[]> = {
  "app-only": ["node_modules"],
  indexer: ["node_modules"],
  contracts: ["contracts/target"],
  "full-demo": ["node_modules", "contracts/target"],
};

function parseScope(argv: string[]): DevScope {
  const flagIndex = argv.findIndex((arg) => arg === "--scope" || arg.startsWith("--scope="));
  let raw: string | undefined;
  if (flagIndex >= 0) {
    const arg = argv[flagIndex];
    raw = arg.includes("=") ? arg.split("=")[1] : argv[flagIndex + 1];
  }
  if (!raw) return "full-demo";
  if (!SCOPES.includes(raw as DevScope)) {
    throw new Error(`Unknown scope "${raw}". Expected one of: ${SCOPES.join(", ")}.`);
  }
  return raw as DevScope;
}

function parseSemver(raw: string): { major: number; minor: number; patch: number } | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function defaultDeps(root: string): PreflightDeps {
  return {
    root,
    run: (command, args, cwd) => {
      try {
        const stdout = execFileSync(command, args, { encoding: "utf8", cwd, stdio: "pipe" }).trim();
        return { ok: true, stdout };
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string };
        return { ok: false, stdout: (err.stdout ?? "").toString().trim(), stderr: (err.stderr ?? "").toString().trim() };
      }
    },
    readFile: (filePath) => {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    exists: (filePath) => fs.existsSync(filePath),
    env: process.env,
  };
}

function readToolchainPinFrom(deps: PreflightDeps): ToolchainPin {
  const raw = deps.readFile(path.join(deps.root, "contracts", "rust-toolchain.toml"));
  if (raw === null) {
    throw new Error("contracts/rust-toolchain.toml is missing.");
  }
  const channelMatch = raw.match(/^\s*channel\s*=\s*"([^"]+)"/m);
  if (!channelMatch) {
    throw new Error(`contracts/rust-toolchain.toml must declare a channel, e.g. channel = "1.81.0".`);
  }
  const targetsMatch = raw.match(/^\s*targets\s*=\s*(\[[^\]]*\])/m);
  const componentsMatch = raw.match(/^\s*components\s*=\s*(\[[^\]]*\])/m);
  return {
    channel: channelMatch[1],
    targets: targetsMatch ? parseTomlArray(targetsMatch[1]) : [],
    components: componentsMatch ? parseTomlArray(componentsMatch[1]) : [],
  };
}

function checkNodeAndNpm(deps: PreflightDeps): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const nodeResult = deps.run("node", ["--version"], deps.root);
  const nodeVersion = nodeResult.ok ? parseSemver(nodeResult.stdout) : null;
  const npmResult = deps.run("npm", ["--version"], deps.root);
  const npmVersion = npmResult.ok ? parseSemver(npmResult.stdout) : null;

  if (!nodeVersion) {
    checks.push({
      id: "node",
      label: "Node.js",
      ok: false,
      detail: "Node.js is unavailable or its version could not be parsed.",
      hint: "Install a supported Node.js release (18, 22, or 24) and re-run the preflight.",
    });
  } else {
    const supported = SUPPORTED_NODE_NPM.some((entry) => entry.node === nodeVersion.major);
    checks.push({
      id: "node",
      label: "Node.js",
      ok: supported,
      detail: supported
        ? `Node.js ${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.patch} is supported.`
        : `Node.js ${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.patch} is not a supported major version.`,
      hint: supported ? undefined : "Supported Node.js majors: 18, 22, 24. Run npm run check:node for guidance.",
    });
  }

  if (!npmVersion) {
    checks.push({
      id: "npm",
      label: "npm",
      ok: false,
      detail: "npm is unavailable or its version could not be parsed.",
      hint: "Install npm alongside a supported Node.js release.",
    });
  } else {
    const expected = nodeVersion
      ? SUPPORTED_NODE_NPM.find((entry) => entry.node === nodeVersion.major)?.npm
      : undefined;
    const supported = expected !== undefined && npmVersion.major === expected;
    checks.push({
      id: "npm",
      label: "npm",
      ok: supported,
      detail: supported
        ? `npm ${npmVersion.major}.${npmVersion.minor}.${npmVersion.patch} matches Node.js ${nodeVersion?.major}.`
        : `npm ${npmVersion.major}.${npmVersion.minor}.${npmVersion.patch} does not match the supported tuple` +
          (expected !== undefined ? ` (expected npm ${expected} for Node.js ${nodeVersion?.major}).` : "."),
      hint: supported ? undefined : "Supported tuples: Node.js 18/npm 9, Node.js 22/npm 10, Node.js 24/npm 11.",
    });
  }

  return checks;
}

function checkRustToolchain(deps: PreflightDeps): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  let pin: ToolchainPin;
  try {
    pin = readToolchainPinFrom(deps);
  } catch (error) {
    checks.push({
      id: "rust-pin",
      label: "Rust toolchain pin",
      ok: false,
      detail: (error as Error).message,
      hint: "Restore contracts/rust-toolchain.toml with a channel entry.",
    });
    return checks;
  }

  const rustc = deps.run("rustc", ["--version"], path.join(deps.root, "contracts"));
  const rustMatch = rustc.ok ? rustc.stdout.match(/^rustc\s+(\S+)/) : null;
  const actualRust = rustMatch ? rustMatch[1] : rustc.stdout || "unavailable";
  const rustOk = Boolean(rustMatch) && actualRust === pin.channel;
  checks.push({
    id: "rustc",
    label: "Rust",
    ok: rustOk,
    detail: rustOk
      ? `rustc ${actualRust} matches pinned channel ${pin.channel}.`
      : `Expected rustc ${pin.channel}, found ${actualRust}.`,
    hint: rustOk ? undefined : `Run: rustup toolchain install ${pin.channel} (or rustup override set ${pin.channel}).`,
  });

  const cargo = deps.run("cargo", ["--version"], path.join(deps.root, "contracts"));
  checks.push({
    id: "cargo",
    label: "Cargo",
    ok: cargo.ok && cargo.stdout.length > 0,
    detail: cargo.ok && cargo.stdout.length > 0 ? cargo.stdout : "Cargo is unavailable.",
    hint: cargo.ok ? undefined : "Install the pinned Rust toolchain with rustup.",
  });

  const targetsResult = deps.run("rustup", ["target", "list", "--installed"], path.join(deps.root, "contracts"));
  const installedTargets = targetsResult.ok ? targetsResult.stdout.split(/\r?\n/).filter(Boolean) : [];
  const requiredTargets = pin.targets.length ? pin.targets : ["wasm32-unknown-unknown"];
  for (const target of requiredTargets) {
    const ok = installedTargets.includes(target);
    checks.push({
      id: `target:${target}`,
      label: `Rust target ${target}`,
      ok,
      detail: ok ? `Target ${target} is installed.` : `Target ${target} is not installed.`,
      hint: ok ? undefined : `Run: rustup target add ${target}`,
    });
  }

  const componentsResult = deps.run("rustup", ["component", "list", "--installed"], path.join(deps.root, "contracts"));
  const installedComponents = componentsResult.ok ? componentsResult.stdout.split(/\r?\n/).filter(Boolean) : [];
  for (const component of pin.components) {
    const ok = installedComponents.includes(component);
    checks.push({
      id: `component:${component}`,
      label: `Rust component ${component}`,
      ok,
      detail: ok ? `Component ${component} is installed.` : `Component ${component} is not installed.`,
      hint: ok ? undefined : `Run: rustup component add ${component}`,
    });
  }

  const workspaceCargo = deps.readFile(path.join(deps.root, "contracts", "Cargo.toml"));
  const lock = deps.readFile(path.join(deps.root, "contracts", "Cargo.lock"));
  const lockSdk = new RegExp(`name = "soroban-sdk"\\nversion = "${EXPECTED_SOROBAN_SDK.replace(/\./g, "\\.")}"`);
  const sdkOk =
    workspaceCargo !== null &&
    lock !== null &&
    workspaceCargo.includes(`soroban-sdk = { version = "${EXPECTED_SOROBAN_SDK}"`) &&
    lockSdk.test(lock);
  checks.push({
    id: "soroban-sdk",
    label: "Soroban SDK",
    ok: sdkOk,
    detail: sdkOk
      ? `Soroban SDK ${EXPECTED_SOROBAN_SDK} is pinned in Cargo.toml and Cargo.lock.`
      : `Soroban SDK must be ${EXPECTED_SOROBAN_SDK} in Cargo.toml and Cargo.lock.`,
    hint: sdkOk ? undefined : "Align contracts/Cargo.toml and contracts/Cargo.lock with the expected SDK version.",
  });

  return checks;
}

function checkStellarCli(deps: PreflightDeps): PreflightCheck {
  const result = deps.run("stellar", ["--version"], deps.root);
  const ok = result.ok && result.stdout.length > 0;
  return {
    id: "stellar-cli",
    label: "Stellar CLI",
    ok,
    detail: ok ? result.stdout : "Stellar CLI is unavailable.",
    hint: ok ? undefined : "Install the Stellar CLI (see RUNBOOK) and ensure `stellar` is on your PATH.",
  };
}

function checkDockerAndPostgres(deps: PreflightDeps): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const docker = deps.run("docker", ["--version"], deps.root);
  checks.push({
    id: "docker",
    label: "Docker",
    ok: docker.ok && docker.stdout.length > 0,
    detail: docker.ok && docker.stdout.length > 0 ? docker.stdout : "Docker is unavailable.",
    hint: docker.ok ? undefined : "Install Docker Desktop or the Docker Engine to run the local Postgres stack.",
  });

  const compose = deps.run("docker", ["compose", "version"], deps.root);
  checks.push({
    id: "docker-compose",
    label: "Docker Compose",
    ok: compose.ok && compose.stdout.length > 0,
    detail: compose.ok && compose.stdout.length > 0 ? compose.stdout : "Docker Compose is unavailable.",
    hint: compose.ok ? undefined : "Install the Docker Compose plugin (docker compose).",
  });

  const pgReady = deps.run("pg_isready", [], deps.root);
  const databaseUrl = deps.env.DATABASE_URL;
  const pgOk = pgReady.ok || Boolean(databaseUrl);
  checks.push({
    id: "postgres",
    label: "Postgres",
    ok: pgOk,
    detail: pgReady.ok
      ? pgReady.stdout || "pg_isready reported the server is accepting connections."
      : databaseUrl
        ? "DATABASE_URL is set; skipping local pg_isready probe."
        : "Postgres is not reachable and DATABASE_URL is not set.",
    hint: pgOk ? undefined : "Start Postgres (e.g. docker compose up -d postgres) or set DATABASE_URL.",
  });

  return checks;
}

function checkEnvShape(deps: PreflightDeps, scope: DevScope): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const required = REQUIRED_ENV_BY_SCOPE[scope];
  const optional = OPTIONAL_ENV_BY_SCOPE[scope];
  const envFile = deps.readFile(path.join(deps.root, ".env"));
  const envKeys = new Set<string>();
  if (envFile) {
    for (const line of envFile.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) envKeys.add(trimmed.slice(0, eq).trim());
    }
  }
  for (const key of Object.keys(deps.env)) envKeys.add(key);

  for (const key of required) {
    const present = envKeys.has(key) && Boolean(deps.env[key] ?? envFile?.includes(`${key}=`));
    checks.push({
      id: `env:${key}`,
      label: `Env ${key}`,
      ok: present,
      detail: present ? `${key} is configured.` : `${key} is missing from the environment and .env.`,
      hint: present ? undefined : `Add ${key} to your .env file (see .env.example).`,
    });
  }

  for (const key of optional) {
    const present = envKeys.has(key);
    checks.push({
      id: `env-optional:${key}`,
      label: `Env ${key} (optional)`,
      ok: true,
      optional: true,
      detail: present ? `${key} is configured.` : `${key} is not set (optional for ${scope}).`,
    });
  }

  return checks;
}

function checkWorkspaceDeps(deps: PreflightDeps, scope: DevScope): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  for (const rel of WORKSPACE_DEPS_BY_SCOPE[scope]) {
    const target = path.join(deps.root, rel);
    const present = deps.exists(target);
    checks.push({
      id: `dep:${rel}`,
      label: `Workspace dependency ${rel}`,
      ok: present,
      detail: present ? `${rel} is present.` : `${rel} is missing.`,
      hint: present
        ? undefined
        : rel === "node_modules"
          ? "Run: npm install"
          : "Build the contracts workspace (e.g. cargo build in contracts/) to populate contracts/target.",
    });
  }
  return checks;
}

export function runPreflight(scope: DevScope, deps: PreflightDeps): PreflightReport {
  const checks: PreflightCheck[] = [];
  checks.push(...checkNodeAndNpm(deps));

  if (scope === "contracts" || scope === "full-demo") {
    checks.push(...checkRustToolchain(deps));
    checks.push(checkStellarCli(deps));
  }

  if (scope === "indexer" || scope === "full-demo") {
    checks.push(...checkDockerAndPostgres(deps));
  }

  checks.push(...checkEnvShape(deps, scope));
  checks.push(...checkWorkspaceDeps(deps, scope));

  const ok = checks.every((check) => check.ok || check.optional);
  return { scope, checks, ok };
}

function printReport(report: PreflightReport): void {
  console.log(`[preflight] Scope: ${report.scope}`);
  for (const check of report.checks) {
    const status = check.ok ? "PASS" : "FAIL";
    const suffix = check.optional ? " (optional)" : "";
    console.log(`[preflight] ${status} ${check.label}${suffix}: ${check.detail}`);
    if (!check.ok && check.hint) {
      console.log(`[preflight]   -> ${check.hint}`);
    }
  }
  const failures = report.checks.filter((check) => !check.ok && !check.optional);
  if (failures.length > 0) {
    console.error(`[preflight] ${failures.length} prerequisite(s) missing or incompatible for scope "${report.scope}".`);
  } else {
    console.log(`[preflight] All prerequisites satisfied for scope "${report.scope}".`);
  }
  console.log(
    "[preflight] This check is read-only: it does not install packages, fund identities, or contact a wallet. " +
      "Network and wallet checks are intentionally kept separate from offline development.",
  );
}

function main(): void {
  let scope: DevScope;
  try {
    scope = parseScope(process.argv.slice(2));
  } catch (error) {
    console.error(`[preflight] FAIL ${(error as Error).message}`);
    process.exit(2);
  }
  const report = runPreflight(scope, defaultDeps(ROOT));
  printReport(report);
  if (!report.ok) process.exit(1);
}

if (require.main === module) {
  main();
}

function parseTomlArray(value: string): string[] {
  const inner = value.replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((entry) => entry.trim().replace(/^["']/, "").replace(/["']$/, ""))
    .filter((entry) => entry.length > 0);
}

function readToolchainPin(): ToolchainPin {
  const raw = fs.readFileSync(TOOLCHAIN_PATH, "utf8");
  const channelMatch = raw.match(/^\s*channel\s*=\s*"([^"]+)"/m);
  if (!channelMatch) {
    throw new Error(`contracts/rust-toolchain.toml must declare a channel, e.g. channel = "1.81.0".`);
  }
  const targetsMatch = raw.match(/^\s*targets\s*=\s*(\[[^\]]*\])/m);
  const componentsMatch = raw.match(/^\s*components\s*=\s*(\[[^\]]*\])/m);
  return {
    channel: channelMatch[1],
    targets: targetsMatch ? parseTomlArray(targetsMatch[1]) : [],
    components: componentsMatch ? parseTomlArray(componentsMatch[1]) : [],
  };
}

function runVersion(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      cwd: path.join(ROOT, "contracts"),
    }).trim();
  } catch {
    return "unavailable";
  }
}

export function createFixtureDeps(options: {
  root: string;
  commands?: Record<string, CommandResult>;
  files?: Record<string, string>;
  dirs?: string[];
  env?: NodeJS.ProcessEnv;
}): PreflightDeps {
  const commands = options.commands ?? {};
  const files = options.files ?? {};
  const dirs = new Set(options.dirs ?? []);
  return {
    root: options.root,
    run: (command, args) => {
      const key = [command, ...args].join(" ");
      const exact = commands[key];
      if (exact) return exact;
      const byCommand = commands[command];
      if (byCommand) return byCommand;
      return { ok: false, stdout: "", stderr: `${command} not found` };
    },
    readFile: (filePath) => {
      const rel = path.relative(options.root, filePath).split(path.sep).join("/");
      if (rel in files) return files[rel];
      return null;
    },
    exists: (filePath) => {
      const rel = path.relative(options.root, filePath).split(path.sep).join("/");
      return dirs.has(rel) || rel in files;
    },
    env: options.env ?? {},
  };
}

function main(): void {
  let failed = false;

  let pin: ToolchainPin;
  try {
    pin = readToolchainPin();
    console.log(`[toolchain] Expected Rust ${pin.channel} (from contracts/rust-toolchain.toml)`);
    console.log(`[toolchain] Expected targets: ${pin.targets.length ? pin.targets.join(", ") : "(none declared)"}`);
    console.log(`[toolchain] Expected components: ${pin.components.length ? pin.components.join(", ") : "(none declared)"}`);
  } catch (error) {
    console.error(`[toolchain] FAIL ${(error as Error).message}`);
    process.exit(1);
  }

  try {
    const nodeCheck = execFileSync(process.execPath, [path.join(ROOT, "scripts", "check-node.cjs")], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
    console.log(`[toolchain] PASS ${nodeCheck}`);
  } catch {
    console.error("[toolchain] FAIL Node.js/npm unsupported. Run npm run check:node for guidance.");
    failed = true;
  }

  const rust = runVersion("rustc", ["--version"]);
  const rustVersionMatch = rust.match(/^rustc\s+(\S+)/);
  const actualRust = rustVersionMatch ? rustVersionMatch[1] : rust;
  if (!rustVersionMatch || actualRust !== pin.channel) {
    console.error(
      `[toolchain] FAIL Rust version mismatch: expected ${pin.channel}, found ${actualRust}. ` +
        `Run: rustup toolchain install ${pin.channel} (or rustup override set ${pin.channel}).`,
    );
    failed = true;
  } else {
    console.log(`[toolchain] PASS Rust ${actualRust} (expected ${pin.channel})`);
  }

  const cargo = runVersion("cargo", ["--version"]);
  if (cargo === "unavailable") {
    console.error("[toolchain] FAIL Cargo is unavailable. Install the pinned Rust toolchain with rustup.");
    failed = true;
  } else {
    console.log(`[toolchain] PASS ${cargo}`);
  }

  const installedTargets = runVersion("rustup", ["target", "list", "--installed"]).split(/\r?\n/).filter(Boolean);
  const requiredTargets = pin.targets.length ? pin.targets : ["wasm32-unknown-unknown"];
  for (const target of requiredTargets) {
    if (!installedTargets.includes(target)) {
      console.error(`[toolchain] FAIL target ${target} is not installed. Run: rustup target add ${target}`);
      failed = true;
    } else {
      console.log(`[toolchain] PASS target ${target}`);
    }
  }

  const installedComponents = runVersion("rustup", ["component", "list", "--installed"]).split(/\r?\n/).filter(Boolean);
  for (const component of pin.components) {
    if (!installedComponents.includes(component)) {
      console.error(`[toolchain] FAIL component ${component} is not installed. Run: rustup component add ${component}`);
      failed = true;
    } else {
      console.log(`[toolchain] PASS component ${component}`);
    }
  }

  const workspaceCargo = fs.readFileSync(path.join(ROOT, "contracts", "Cargo.toml"), "utf8");
  const lock = fs.readFileSync(path.join(ROOT, "contracts", "Cargo.lock"), "utf8");
  const lockSdk = new RegExp(`name = "soroban-sdk"\\nversion = "${EXPECTED_SOROBAN_SDK.replace(/\./g, "\\.")}"`);
  if (!workspaceCargo.includes(`soroban-sdk = { version = "${EXPECTED_SOROBAN_SDK}"`) || !lockSdk.test(lock)) {
    console.error(`[toolchain] FAIL Soroban SDK must be ${EXPECTED_SOROBAN_SDK} in Cargo.toml and Cargo.lock.`);
    failed = true;
  } else {
    console.log(`[toolchain] PASS Soroban SDK ${EXPECTED_SOROBAN_SDK}`);
  }

  if (failed) process.exit(1);
  console.log(
    `[toolchain] Active versions: rustc ${actualRust}, ${cargo}, targets ${requiredTargets.join(", ")}; ` +
      `Soroban SDK ${EXPECTED_SOROBAN_SDK}.`,
  );
  console.log(
    `[toolchain] Supported tuples: Node.js 18/npm 9, Node.js 22/npm 10, Node.js 24/npm 11; ` +
      `Rust ${pin.channel}, Soroban SDK ${EXPECTED_SOROBAN_SDK}, targets ${requiredTargets.join(", ")}.`,
  );
}

if (require.main === module) {
  main();
}