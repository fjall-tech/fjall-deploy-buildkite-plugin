#!/usr/bin/env node
/**
 * Reads the notice `fjall ci run` writes to FJALL_CI_NOTICE_FILE. For a key
 * inside its last 14 days, past its expiry, refused at sign in, or whose
 * expiry the CLI couldn't read, it prints the warning the notice owes and
 * exits 0. For a pass or a key that never expires it exits 20, which node
 * never exits with on its own.
 *
 * Run as `ci-notice.mjs --state <file>`, it first prints the notice's state
 * word on a line of its own, which the Buildkite plugin records as the build's
 * `fjall-deploy:key-runway` meta data, and then answers as above.
 *
 * The schema is CiNoticeSchema in fjall's cli/src/operations/ci/tokenRunway.ts.
 * The Buildkite plugin and the GitHub action each run this module with no
 * package installed, so it can't import the schema and checks the same rules
 * by hand. It ships twice, as fjall-deploy-buildkite-plugin/ci-notice.mjs and
 * fjall-deploy-action/ci-notice.mjs under fjall-plugins, and
 * tokenRunway.test.ts holds the 2 byte equal and to the schema's verdict. A
 * notice it can't read, or whose state it has no case for, is no verdict,
 * never a pass, so it says why on stderr and exits 1.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MINT_FIX =
  "Mint a deploy token in the fjall web app (Settings → CI/CD Tokens)";
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OWES_NONE_EXIT = 20;
const STATE_FLAG = "--state";

/** The keys each state's notice carries beside version, state and checkedAt. */
const STATE_KEYS = {
  pass: ["expiresAt"],
  warn: ["expiresAt", "daysLeft"],
  expired: ["expiresAt"],
  never: [],
  unknown: [],
  rejected: [],
};

function isInstant(value) {
  if (typeof value !== "string" || !INSTANT.test(value)) return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

/** The notice `text` holds, or null when it holds none this module reads. */
export function parseCiNotice(text) {
  let notice;
  try {
    notice = JSON.parse(text);
  } catch {
    return null;
  }
  const state = notice?.state;
  if (typeof state !== "string" || !Object.hasOwn(STATE_KEYS, state)) {
    return null;
  }
  const keys = ["version", "state", "checkedAt", ...STATE_KEYS[state]];
  const own = Object.keys(notice);
  const readable =
    own.length === keys.length &&
    own.every((key) => keys.includes(key)) &&
    notice.version === 1 &&
    isInstant(notice.checkedAt) &&
    (!keys.includes("expiresAt") || isInstant(notice.expiresAt)) &&
    (!keys.includes("daysLeft") ||
      (Number.isSafeInteger(notice.daysLeft) && notice.daysLeft >= 1));
  return readable ? notice : null;
}

/** The warning a notice owes, undefined for none, or null for no verdict. */
export function ciNoticeWarning(notice) {
  switch (notice.state) {
    case "pass":
    case "never":
      return undefined;
    case "warn": {
      const days = `${notice.daysLeft} day${notice.daysLeft === 1 ? "" : "s"}`;
      return `The Fjall API key this job presents expires in ${days}, at ${notice.expiresAt}. ${MINT_FIX}, and give the job it as FJALL_API_KEY before then.`;
    }
    case "expired":
      return `The Fjall API key this job presents expired at ${notice.expiresAt}. ${MINT_FIX}, and give the job it as FJALL_API_KEY.`;
    case "unknown":
      return "Could not read when the Fjall API key this job presents expires, so this run can't warn before it does.";
    case "rejected":
      return `The fjall web app refused the Fjall API key this job presents, as it refuses one that has expired or been revoked. ${MINT_FIX}, and give the job it as FJALL_API_KEY.`;
    default:
      return null;
  }
}

function main() {
  const stateFirst = process.argv[2] === STATE_FLAG;
  let text = "";
  try {
    text = readFileSync(process.argv[stateFirst ? 3 : 2] ?? "", "utf8");
  } catch (err) {
    console.error(
      `ci-notice: the notice file could not be read (${err?.code}).`,
    );
  }
  const notice = parseCiNotice(text);
  const warning = notice === null ? null : ciNoticeWarning(notice);
  if (warning === null) {
    console.error("ci-notice: the notice file holds no notice this judges.");
    process.exit(1);
  }
  if (stateFirst) console.log(notice.state);
  // exitCode, not exit(), so the state line reaches a pipe before node ends.
  if (warning === undefined) {
    process.exitCode = OWES_NONE_EXIT;
    return;
  }
  console.log(warning);
}

/**
 * True only when node was started on THIS file, by realpath, as
 * resolve-fjall-engine.mjs decides it. Any failure to realpath either path
 * reads as not started, which exits 0 with nothing printed, and the plugin's
 * hook and the action's step read that as no verdict.
 */
function isInvokedDirectly() {
  if (process.argv[1] === undefined) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  main();
}
