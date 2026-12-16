#!/usr/bin/env node
/**
 * Creates (or reuses) the two Workers KV namespaces and writes their real IDs
 * into wrangler.toml.
 *
 * Requires an authenticated Wrangler session:
 *   npx wrangler login
 *   node scripts/setup-kv.mjs
 *
 * You can also pass IDs that already exist in the dashboard:
 *   node scripts/setup-kv.mjs --pass-id <32 hex> --events-id <32 hex>
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = resolve(ROOT, "wrangler.toml");
const NPX = process.platform === "win32" ? "npx.cmd" : "npx";

const TARGETS = [
  { binding: "PASS_KV", title: "cert-gomoku-pass-kv", flag: "--pass-id" },
  { binding: "USED_EVENTS_KV", title: "cert-gomoku-used-events-kv", flag: "--events-id" },
];

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");

function flagValue(flag) {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function printHelp() {
  console.log(`Usage: node scripts/setup-kv.mjs [options]

Options:
  --pass-id <id>    Existing KV namespace ID for PASS_KV
  --events-id <id>  Existing KV namespace ID for USED_EVENTS_KV
  --dry-run         Show the resulting configuration without writing it
  --help            Show this help

Without IDs, the script uses an authenticated Wrangler session to create or
reuse namespaces named ${TARGETS.map((target) => target.title).join(" and ")}.
`);
}

function runWrangler(commandArgs, { allowFailure = false } = {}) {
  const printable = `npx wrangler ${commandArgs.join(" ")}`;
  try {
    return execFileSync(NPX, ["wrangler", ...commandArgs], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (allowFailure) return null;
    const detail =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr ?? "")
        : String(error);
    throw new Error(`${printable} failed.\n${detail.trim()}`);
  }
}

function listNamespaces() {
  const output = runWrangler(["kv", "namespace", "list"], { allowFailure: true });
  if (output === null) return null;

  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  return parsed
    .filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        typeof entry.title === "string",
    )
    .map((entry) => ({ id: entry.id, title: entry.title }));
}

function readKvId(toml, binding) {
  for (const block of toml.split(/(?=\[\[kv_namespaces\]\])/)) {
    if (!block.startsWith("[[kv_namespaces]]")) continue;
    if (!new RegExp(`^\\s*binding\\s*=\\s*"${binding}"`, "m").test(block)) continue;
    const match = /^\s*id\s*=\s*"([^"]*)"/m.exec(block);
    return match?.[1] ?? null;
  }
  return null;
}

function setKvId(toml, binding, id) {
  let changed = false;
  const blocks = toml.split(/(?=\[\[kv_namespaces\]\])/).map((block) => {
    if (!block.startsWith("[[kv_namespaces]]")) return block;
    if (!new RegExp(`^\\s*binding\\s*=\\s*"${binding}"`, "m").test(block)) return block;

    if (/^\s*id\s*=\s*"[^"]*"/m.test(block)) {
      const next = block.replace(/^(\s*id\s*=\s*")[^"]*(")/m, `$1${id}$2`);
      changed = changed || next !== block;
      return next;
    }

    changed = true;
    return `${block.trimEnd()}\nid = "${id}"\n\n`;
  });
  return { toml: blocks.join(""), changed };
}

function main() {
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  let toml = readFileSync(CONFIG_PATH, "utf8");
  let namespaces = null;

  for (const target of TARGETS) {
    let id = flagValue(target.flag);

    if (id !== undefined && !/^[a-f0-9]{32}$/i.test(id)) {
      throw new Error(`${target.flag} must be a 32-character hexadecimal KV namespace ID`);
    }

    if (id === undefined) {
      if (namespaces === null) {
        namespaces = listNamespaces();
        if (namespaces === null) {
          console.error(
            "Cloudflare 인증이 필요합니다. 먼저 `npx wrangler login`을 실행한 뒤 다시 시도하세요.",
          );
          process.exitCode = 1;
          return;
        }
      }

      const currentId = readKvId(toml, target.binding);
      if (currentId && namespaces.some((namespace) => namespace.id === currentId)) {
        console.log(`✓ ${target.binding}: 이미 계정에 존재하는 ID (${currentId})`);
        continue;
      }

      let match = namespaces.find((namespace) => namespace.title === target.title);
      if (!match) {
        console.log(`🌀 ${target.binding}: KV 네임스페이스 "${target.title}" 생성 중...`);
        runWrangler(["kv", "namespace", "create", target.title]);
        namespaces = listNamespaces() ?? [];
        match = namespaces.find((namespace) => namespace.title === target.title);
      }
      if (!match) {
        throw new Error(`KV namespace "${target.title}" could not be created or found`);
      }
      id = match.id;
    }

    const result = setKvId(toml, target.binding, id);
    if (!result.changed) {
      throw new Error(`Could not find [[kv_namespaces]] binding "${target.binding}" in wrangler.toml`);
    }
    toml = result.toml;
    console.log(`✓ ${target.binding}: ${id}`);
  }

  if (dryRun) {
    console.log("\n--dry-run: wrangler.toml was not modified.\n");
    console.log(toml);
    return;
  }

  writeFileSync(CONFIG_PATH, toml);
  console.log("\nwrangler.toml updated. Commit and push it, then redeploy.");
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
