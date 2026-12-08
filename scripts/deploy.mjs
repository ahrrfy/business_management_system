#!/usr/bin/env node

/**
 * Production deployment controller.
 *
 * Only Node built-ins are loaded before git synchronization. If pull changes
 * this file, the updated controller is re-executed before any mutable step.
 * The HR bridge is activated as an immutable, journalled release with automatic
 * rollback; database restoration is deliberately never automatic.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import {
  assertActivationRecoveryAllowed,
  assertBootInterlock,
  readActivationJournal,
  activeInventoryManifest,
  writeActivationJournal,
  redactDiagnosticText,
  redactDiagnosticValue,
  JOURNAL_NAME,
} from "./lib/inventory-activation-journal.mjs";
import { assertForwardSchemaRecovery, FRACTIONAL_SCHEMA_TRANSITION, readFractionalInventorySchema } from "./lib/fractional-inventory-schema.mjs";
const hashFile = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function inventoryJournalFile() {
  return path.join(process.env.PM2_HOME || path.join(process.env.HOME || userInfo().homedir, ".pm2"), JOURNAL_NAME);
}
export function assertInventoryPrePullReconciliationAllowed(
  file,
  { hasPendingBridgeRecovery = false } = {},
) {
  return assertActivationRecoveryAllowed(file, {
    allowReleased: !hasPendingBridgeRecovery,
  });
}

function assertInventoryRestartTarget(script) {
  const journal = assertActivationRecoveryAllowed(inventoryJournalFile(), { allowReleased: true });
  const active = activeInventoryManifest(journal);
  if (active && !active.artifacts.some(a => a.script === path.resolve(script) && hashFile(a.bundle) === a.hash && hashFile(a.script) === a.scriptHash)) throw codedError("INVENTORY_INCOMPATIBLE_RESTART_REFUSED");
}

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DEPLOY_SCRIPT = fileURLToPath(import.meta.url);
const SHA = /^[a-f0-9]{40}$/;
const BRIDGE_PROCESS_NAME = "erp-hr-bridge";
const SYNC_LOCK_TOKEN_ENV = "HR_BRIDGE_DEPLOY_SYNC_LOCK_TOKEN";
const SYNC_LOCK_PARENT_PID_ENV = "HR_BRIDGE_DEPLOY_SYNC_LOCK_PARENT_PID";
const WEB_ARTIFACT_ID = /^web-[a-z0-9][a-z0-9._-]{0,126}$/;
const WEB_ARTIFACT_RETENTION = 3;
const WEB_CANDIDATE_ID = /^candidate-[a-z0-9][a-z0-9._-]{0,122}$/;
const WEB_ACTIVATION_JOURNAL = "web-activation-pending.json";
const VITE_DISABLE_DOTENV_ENV_KEY = "ERP_VITE_DISABLE_DOTENV";
const VITE_DISABLE_DOTENV_ENV_VALUE = "1";
const WEB_FORBIDDEN_ENVIRONMENT_KEYS = Object.freeze([
  "ERP_INVENTORY_CONTROL_DATABASE_URL",
  "ERP_INVENTORY_CONTROL_USE_BACKUP_CREDENTIALS",
  "DB_ROOT_PW",
  "DB_CONTAINER",
  "DB_APP_PW",
  "DB_CONTROL_PW",
  "ADMIN_PASSWORD",
]);

function codedError(code, cause) {
  const error = new Error(code, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function assertPlainDirectory(directory, code) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw codedError(code);
  return stat;
}

function assertPlainFile(file, code) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) {
    throw codedError(code);
  }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function assertWebArtifactReady(directory, code) {
  assertPlainDirectory(directory, code);
  assertPlainFile(path.join(directory, "index.js"), code);
  assertPlainDirectory(path.join(directory, "public"), code);
  assertPlainFile(path.join(directory, "public", "index.html"), code);
}

function ensureWebReleaseRoot(projectRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  assertPlainDirectory(resolvedRoot, "WEB_ARTIFACT_PROJECT_ROOT_INVALID");
  const runtimeRoot = path.join(resolvedRoot, ".runtime");
  if (fs.existsSync(runtimeRoot)) {
    assertPlainDirectory(runtimeRoot, "WEB_ARTIFACT_RUNTIME_ROOT_INVALID");
  } else {
    fs.mkdirSync(runtimeRoot, { mode: 0o700 });
  }
  const releasesRoot = path.join(runtimeRoot, "web-releases");
  if (fs.existsSync(releasesRoot)) {
    assertPlainDirectory(releasesRoot, "WEB_ARTIFACT_RELEASE_ROOT_INVALID");
  } else {
    fs.mkdirSync(releasesRoot, { mode: 0o700 });
  }
  if (fs.lstatSync(resolvedRoot).dev !== fs.lstatSync(releasesRoot).dev) {
    throw codedError("WEB_ARTIFACT_RELEASE_CROSS_DEVICE");
  }
  return { projectRoot: resolvedRoot, runtimeRoot, releasesRoot };
}

function fsyncDirectory(directory) {
  if (process.platform === "win32") return;
  const descriptor = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function fsyncFile(file) {
  if (process.platform === "win32") return;
  const descriptor = fs.openSync(file, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function webActivationJournalPath(projectRoot) {
  return path.join(
    path.resolve(projectRoot),
    ".runtime",
    WEB_ACTIVATION_JOURNAL,
  );
}

function assertWebRuntimePrivate(runtimeRoot) {
  const stat = assertPlainDirectory(
    runtimeRoot,
    "WEB_ACTIVATION_RUNTIME_INVALID",
  );
  if (
    process.platform !== "win32" &&
    ((stat.mode & 0o022) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()))
  ) {
    throw codedError("WEB_ACTIVATION_RUNTIME_SECURITY_INVALID");
  }
}

function pendingWebActivationSnapshot(projectRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  const journalPath = webActivationJournalPath(resolvedRoot);
  const journalStat = lstatOrNull(journalPath);
  if (!journalStat) return null;
  const runtimeRoot = path.dirname(journalPath);
  assertWebRuntimePrivate(runtimeRoot);
  if (
    !journalStat.isFile() ||
    journalStat.isSymbolicLink() ||
    journalStat.size < 20 ||
    journalStat.size > 4096 ||
    (process.platform !== "win32" &&
      ((journalStat.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === "function" &&
          journalStat.uid !== process.getuid())))
  ) {
    throw codedError("WEB_ACTIVATION_JOURNAL_INVALID");
  }
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch (error) {
    throw codedError("WEB_ACTIVATION_JOURNAL_INVALID", error);
  }
  if (
    journal?.version !== 1 ||
    journal?.phase !== "pending" ||
    !WEB_ARTIFACT_ID.test(journal?.id ?? "") ||
    journal?.previous !==
      path.join("web-releases", journal?.id ?? "", "previous") ||
    journal?.candidate !==
      path.join("web-releases", journal?.id ?? "", "candidate")
  ) {
    throw codedError("WEB_ACTIVATION_JOURNAL_INVALID");
  }
  const roots = ensureWebReleaseRoot(resolvedRoot);
  const releaseDirectory = path.join(roots.releasesRoot, journal.id);
  const metadataPath = path.join(releaseDirectory, "metadata.json");
  assertPlainFile(metadataPath, "WEB_ACTIVATION_RELEASE_INVALID");
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  } catch (error) {
    throw codedError("WEB_ACTIVATION_RELEASE_INVALID", error);
  }
  if (metadata?.version !== 2 || metadata?.id !== journal.id) {
    throw codedError("WEB_ACTIVATION_RELEASE_INVALID");
  }
  const snapshot = Object.freeze({
    id: journal.id,
    projectRoot: roots.projectRoot,
    runtimeRoot: roots.runtimeRoot,
    releasesRoot: roots.releasesRoot,
    releaseDirectory,
    legacyDistPath: path.join(roots.projectRoot, "dist"),
    activeLinkPath: path.join(roots.runtimeRoot, "web-current"),
    previousPath: path.join(releaseDirectory, "previous"),
    candidatePath: path.join(releaseDirectory, "candidate"),
  });
  validateWebArtifactSnapshot(snapshot);
  assertWebArtifactReady(
    snapshot.candidatePath,
    "WEB_ACTIVATION_CANDIDATE_INVALID",
  );
  return snapshot;
}

export function hasPendingWebActivation(projectRoot) {
  return lstatOrNull(webActivationJournalPath(projectRoot)) !== null;
}

export function archiveInterruptedWebActivationForForwardRecovery(projectRoot, failedJournal) {
  assertForwardSchemaRecovery(failedJournal);
  const pending = pendingWebActivationSnapshot(projectRoot);
  if (!pending) return null;
  const web = [...failedJournal.artifacts, ...(failedJournal.recoveryArtifacts ?? [])].find((artifact) => artifact.name === "erp-server" && artifact.bundle === path.join(pending.candidatePath, "index.js"));
  if (!web) throw codedError("FRACTIONAL_FORWARD_RECOVERY_WEB_JOURNAL_MISMATCH");
  const archive = path.join(pending.runtimeRoot, `web-activation-forward-${failedJournal.id}.json`);
  if (lstatOrNull(archive)) throw codedError("FRACTIONAL_FORWARD_RECOVERY_WEB_ARCHIVE_EXISTS");
  fs.renameSync(webActivationJournalPath(projectRoot), archive);
  fsyncDirectory(pending.runtimeRoot);
  return archive;
}

function retainedForwardRecoveryWebIds(projectRoot, journal) {
  if (!journal) return [];
  const releasesRoot = path.join(projectRoot, ".runtime/web-releases");
  return [...new Set([...journal.artifacts, ...(journal.recoveryArtifacts ?? []), ...(journal.priorArtifacts ?? []), ...(journal.priorActive?.artifacts ?? [])]
    .filter((artifact) => artifact.name === "erp-server")
    .map((artifact) => {
      const parts = path.relative(releasesRoot, artifact.bundle).split(path.sep);
      if (parts.length !== 3 || !WEB_ARTIFACT_ID.test(parts[0]) || !["candidate", "previous"].includes(parts[1]) || parts[2] !== "index.js") throw codedError("FRACTIONAL_FORWARD_RECOVERY_ARTIFACT_PATH_INVALID");
      return parts[0];
    }))];
}

function writeWebActivationJournal(snapshot) {
  validateWebArtifactSnapshot(snapshot);
  assertWebArtifactReady(
    snapshot.candidatePath,
    "WEB_ACTIVATION_CANDIDATE_INVALID",
  );
  assertWebRuntimePrivate(snapshot.runtimeRoot);
  const target = webActivationJournalPath(snapshot.projectRoot);
  if (lstatOrNull(target)) {
    throw codedError("WEB_ACTIVATION_PENDING_ALREADY_EXISTS");
  }
  const temporary = path.join(
    snapshot.runtimeRoot,
    `.web-activation-stage-${randomUUID()}.json`,
  );
  try {
    fs.writeFileSync(
      temporary,
      `${JSON.stringify({
        version: 1,
        phase: "pending",
        id: snapshot.id,
        previous: path.relative(snapshot.runtimeRoot, snapshot.previousPath),
        candidate: path.relative(snapshot.runtimeRoot, snapshot.candidatePath),
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
    fsyncFile(temporary);
    fs.renameSync(temporary, target);
    fsyncDirectory(snapshot.runtimeRoot);
  } finally {
    if (lstatOrNull(temporary)) fs.unlinkSync(temporary);
  }
}

function clearWebActivationJournal(snapshot) {
  const pending = pendingWebActivationSnapshot(snapshot.projectRoot);
  if (!pending) return;
  if (pending.id !== snapshot.id) {
    throw codedError("WEB_ACTIVATION_JOURNAL_MISMATCH");
  }
  fs.unlinkSync(webActivationJournalPath(snapshot.projectRoot));
  fsyncDirectory(snapshot.runtimeRoot);
}

export function snapshotWebArtifact(projectRoot, options = {}) {
  const {
    projectRoot: resolvedRoot,
    runtimeRoot,
    releasesRoot,
  } = ensureWebReleaseRoot(projectRoot);
  const id = options.id ?? `web-${Date.now()}-${randomUUID().slice(0, 12)}`;
  if (!WEB_ARTIFACT_ID.test(id)) throw codedError("WEB_ARTIFACT_ID_INVALID");
  const legacyDistPath = path.join(resolvedRoot, "dist");
  const activeLinkPath = path.join(runtimeRoot, "web-current");
  let baselinePath = legacyDistPath;
  const existingActiveLink = lstatOrNull(activeLinkPath);
  if (existingActiveLink) {
    const activeStat = existingActiveLink;
    if (!activeStat.isSymbolicLink()) {
      throw codedError("WEB_ARTIFACT_CURRENT_LINK_INVALID");
    }
    baselinePath = path.resolve(
      path.dirname(activeLinkPath),
      fs.readlinkSync(activeLinkPath),
    );
    if (!baselinePath.startsWith(`${releasesRoot}${path.sep}`)) {
      throw codedError("WEB_ARTIFACT_CURRENT_LINK_INVALID");
    }
  }
  assertWebArtifactReady(baselinePath, "WEB_ARTIFACT_BASELINE_INVALID");
  if (fs.lstatSync(baselinePath).dev !== fs.lstatSync(releasesRoot).dev) {
    throw codedError("WEB_ARTIFACT_RELEASE_CROSS_DEVICE");
  }

  const releaseDirectory = path.join(releasesRoot, id);
  const temporaryDirectory = path.join(
    releasesRoot,
    `.tmp-${id}-${randomUUID()}`,
  );
  if (fs.existsSync(releaseDirectory) || fs.existsSync(temporaryDirectory)) {
    throw codedError("WEB_ARTIFACT_RELEASE_EXISTS");
  }
  const previousPath = path.join(releaseDirectory, "previous");
  const candidatePath = path.join(releaseDirectory, "candidate");
  try {
    fs.mkdirSync(temporaryDirectory, { mode: 0o700 });
    const temporaryPrevious = path.join(temporaryDirectory, "previous");
    fs.cpSync(baselinePath, temporaryPrevious, {
      recursive: true,
      errorOnExist: true,
      preserveTimestamps: true,
    });
    assertWebArtifactReady(
      temporaryPrevious,
      "WEB_ARTIFACT_BASELINE_COPY_INVALID",
    );
    fs.writeFileSync(
      path.join(temporaryDirectory, "metadata.json"),
      `${JSON.stringify({ version: 2, id, createdAt: new Date().toISOString() })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    fs.renameSync(temporaryDirectory, releaseDirectory);
    fsyncDirectory(releasesRoot);
    if (!existingActiveLink) {
      const temporaryLink = path.join(
        runtimeRoot,
        `.web-current-stage-${randomUUID()}`,
      );
      createWebDirectoryLink(previousPath, temporaryLink);
      fs.renameSync(temporaryLink, activeLinkPath);
      fsyncDirectory(runtimeRoot);
    }
  } catch (error) {
    if (fs.existsSync(temporaryDirectory)) {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    throw codedError("WEB_ARTIFACT_SNAPSHOT_FAILED", error);
  }
  return Object.freeze({
    id,
    projectRoot: resolvedRoot,
    runtimeRoot,
    releasesRoot,
    releaseDirectory,
    legacyDistPath,
    activeLinkPath,
    previousPath,
    candidatePath,
  });
}

function validateWebArtifactSnapshot(snapshot) {
  const roots = ensureWebReleaseRoot(snapshot?.projectRoot ?? "");
  if (!WEB_ARTIFACT_ID.test(snapshot?.id ?? "")) {
    throw codedError("WEB_ARTIFACT_SNAPSHOT_INVALID");
  }
  const expectedRelease = path.join(roots.releasesRoot, snapshot.id);
  if (
    path.resolve(snapshot.runtimeRoot) !== roots.runtimeRoot ||
    path.resolve(snapshot.releasesRoot) !== roots.releasesRoot ||
    path.resolve(snapshot.releaseDirectory) !== expectedRelease ||
    path.resolve(snapshot.legacyDistPath) !==
      path.join(roots.projectRoot, "dist") ||
    path.resolve(snapshot.activeLinkPath) !==
      path.join(roots.runtimeRoot, "web-current") ||
    path.resolve(snapshot.previousPath) !==
      path.join(expectedRelease, "previous") ||
    path.resolve(snapshot.candidatePath) !==
      path.join(expectedRelease, "candidate")
  ) {
    throw codedError("WEB_ARTIFACT_SNAPSHOT_INVALID");
  }
  assertPlainDirectory(expectedRelease, "WEB_ARTIFACT_SNAPSHOT_INVALID");
  assertWebArtifactReady(
    snapshot.previousPath,
    "WEB_ARTIFACT_BASELINE_INVALID",
  );
  const activeStat = fs.lstatSync(snapshot.activeLinkPath);
  if (!activeStat.isSymbolicLink()) {
    throw codedError("WEB_ARTIFACT_CURRENT_LINK_INVALID");
  }
  return roots;
}

function createWebDirectoryLink(target, link) {
  if (process.platform === "win32") {
    fs.symlinkSync(path.resolve(target), link, "junction");
    return;
  }
  fs.symlinkSync(path.relative(path.dirname(link), target), link, "dir");
}

function replaceWebCurrentLink(activeLinkPath, target, runtimeRoot) {
  const temporaryLink = path.join(
    runtimeRoot,
    `.web-current-stage-${randomUUID()}`,
  );
  try {
    createWebDirectoryLink(target, temporaryLink);
    if (process.platform === "win32") {
      // Production deployment is Linux-only. Windows lacks POSIX atomic
      // replacement of an existing directory junction; this branch exists
      // solely so the cross-platform unit suite can exercise release logic.
      if (lstatOrNull(activeLinkPath)) fs.unlinkSync(activeLinkPath);
      fs.renameSync(temporaryLink, activeLinkPath);
    } else {
      fs.renameSync(temporaryLink, activeLinkPath);
    }
    fsyncDirectory(runtimeRoot);
  } finally {
    if (lstatOrNull(temporaryLink)) fs.unlinkSync(temporaryLink);
  }
}

export function isWebCandidateActive(snapshot) {
  validateWebArtifactSnapshot(snapshot);
  const stat = lstatOrNull(snapshot.activeLinkPath);
  if (!stat?.isSymbolicLink()) return false;
  return (
    path.resolve(
      path.dirname(snapshot.activeLinkPath),
      fs.readlinkSync(snapshot.activeLinkPath),
    ) === path.resolve(snapshot.candidatePath)
  );
}

function ensureWebCandidateRoot(projectRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  assertPlainDirectory(resolvedRoot, "WEB_CANDIDATE_PROJECT_ROOT_INVALID");
  const runtimeRoot = path.join(resolvedRoot, ".runtime");
  if (fs.existsSync(runtimeRoot)) {
    assertPlainDirectory(runtimeRoot, "WEB_CANDIDATE_RUNTIME_ROOT_INVALID");
  } else {
    fs.mkdirSync(runtimeRoot, { mode: 0o700 });
  }
  const candidatesRoot = path.join(runtimeRoot, "web-candidates");
  if (fs.existsSync(candidatesRoot)) {
    assertPlainDirectory(candidatesRoot, "WEB_CANDIDATE_ROOT_INVALID");
  } else {
    fs.mkdirSync(candidatesRoot, { mode: 0o700 });
  }
  if (fs.lstatSync(resolvedRoot).dev !== fs.lstatSync(candidatesRoot).dev) {
    throw codedError("WEB_CANDIDATE_CROSS_DEVICE");
  }
  return { projectRoot: resolvedRoot, candidatesRoot };
}

export function defaultWebCandidateOperations(
  projectRoot,
  viteBuildEnvironment = {},
  options = {},
) {
  const executeFile = options.execFileSync ?? execFileSync;
  const parentEnvironment = options.parentEnvironment ?? process.env;
  const publicViteBuildEnvironment =
    normalizeViteBuildEnvironment(viteBuildEnvironment);
  const sentryBuildEnvironment = normalizeSentryBuildEnvironment(
    options.sentryBuildEnvironment ?? parentEnvironment,
  );
  return Object.freeze({
    createWorktree: (sourceRoot, expectedSha) =>
      executeFile(
        "git",
        ["worktree", "add", "--detach", sourceRoot, expectedSha],
        {
          cwd: projectRoot,
          stdio: "inherit",
          timeout: 60_000,
        },
      ),
    linkDependencies: (sourceRoot) => {
      const dependencies = path.join(projectRoot, "node_modules");
      assertPlainDirectory(dependencies, "WEB_CANDIDATE_DEPENDENCIES_INVALID");
      fs.symlinkSync(
        dependencies,
        path.join(sourceRoot, "node_modules"),
        "dir",
      );
      const environment = path.join(projectRoot, ".env");
      assertPlainFile(environment, "WEB_CANDIDATE_ENVIRONMENT_INVALID");
      fs.symlinkSync(environment, path.join(sourceRoot, ".env"), "file");
    },
    build: (sourceRoot) =>
      executeFile("pnpm", ["build"], {
        cwd: sourceRoot,
        stdio: "inherit",
        timeout: 10 * 60_000,
        env: {
          ...controlSubprocessEnvironment(parentEnvironment),
          ...publicViteBuildEnvironment,
          // build-only allowlist: auth token reaches the Sentry uploader child only. It is
          // neither VITE-prefixed nor inherited by PM2/runtime.
          ...sentryBuildEnvironment,
          [VITE_DISABLE_DOTENV_ENV_KEY]: VITE_DISABLE_DOTENV_ENV_VALUE,
        },
      }),
    removeWorktree: (sourceRoot) =>
      executeFile("git", ["worktree", "remove", "--force", sourceRoot], {
        cwd: projectRoot,
        stdio: "ignore",
        timeout: 60_000,
      }),
  });
}

function validateWebCandidate(candidate) {
  const roots = ensureWebCandidateRoot(candidate?.projectRoot ?? "");
  if (!WEB_CANDIDATE_ID.test(candidate?.id ?? "")) {
    throw codedError("WEB_CANDIDATE_INVALID");
  }
  const expectedDirectory = path.join(roots.candidatesRoot, candidate.id);
  const expectedSourceRoot = path.join(expectedDirectory, "source");
  if (
    path.resolve(candidate.candidateDirectory) !== expectedDirectory ||
    path.resolve(candidate.sourceRoot) !== expectedSourceRoot ||
    path.resolve(candidate.distPath) !== path.join(expectedSourceRoot, "dist")
  ) {
    throw codedError("WEB_CANDIDATE_INVALID");
  }
  assertPlainDirectory(expectedDirectory, "WEB_CANDIDATE_INVALID");
  assertPlainDirectory(expectedSourceRoot, "WEB_CANDIDATE_INVALID");
  assertWebArtifactReady(candidate.distPath, "WEB_CANDIDATE_ARTIFACT_INVALID");
  return roots;
}

export function prepareWebCandidate(projectRoot, options = {}) {
  const roots = ensureWebCandidateRoot(projectRoot);
  const expectedSha = options.expectedSha;
  if (!SHA.test(expectedSha ?? ""))
    throw codedError("WEB_CANDIDATE_SHA_INVALID");
  const id =
    options.id ?? `candidate-${Date.now()}-${randomUUID().slice(0, 12)}`;
  if (!WEB_CANDIDATE_ID.test(id)) throw codedError("WEB_CANDIDATE_ID_INVALID");
  const candidateDirectory = path.join(roots.candidatesRoot, id);
  const sourceRoot = path.join(candidateDirectory, "source");
  const operations =
    options.operations ??
    defaultWebCandidateOperations(
      roots.projectRoot,
      options.viteBuildEnvironment,
    );
  if (fs.existsSync(candidateDirectory))
    throw codedError("WEB_CANDIDATE_EXISTS");
  fs.mkdirSync(candidateDirectory, { mode: 0o700 });
  let worktreeCreated = false;
  try {
    operations.createWorktree(sourceRoot, expectedSha);
    worktreeCreated = true;
    assertPlainDirectory(sourceRoot, "WEB_CANDIDATE_WORKTREE_INVALID");
    operations.linkDependencies(sourceRoot);
    operations.build(sourceRoot);
    const distPath = path.join(sourceRoot, "dist");
    assertWebArtifactReady(distPath, "WEB_CANDIDATE_BUILD_INVALID");
    fsyncDirectory(candidateDirectory);
    return Object.freeze({
      id,
      projectRoot: roots.projectRoot,
      candidatesRoot: roots.candidatesRoot,
      candidateDirectory,
      sourceRoot,
      distPath,
      operations,
    });
  } catch (error) {
    if (worktreeCreated) {
      try {
        operations.removeWorktree(sourceRoot);
      } catch {
        // The candidate directory is ignored and never becomes live. Retain it
        // when the worktree registry cannot be cleaned safely.
      }
    }
    if (fs.existsSync(candidateDirectory) && !fs.existsSync(sourceRoot)) {
      fs.rmSync(candidateDirectory, { recursive: true, force: false });
    }
    throw codedError("WEB_CANDIDATE_BUILD_FAILED", error);
  }
}

export function installWebCandidate(snapshot, candidate) {
  const snapshotRoots = validateWebArtifactSnapshot(snapshot);
  const candidateRoots = validateWebCandidate(candidate);
  if (snapshotRoots.projectRoot !== candidateRoots.projectRoot) {
    throw codedError("WEB_CANDIDATE_PROJECT_MISMATCH");
  }
  if (
    fs.lstatSync(snapshot.releaseDirectory).dev !==
      fs.lstatSync(candidate.distPath).dev ||
    fs.existsSync(snapshot.candidatePath)
  ) {
    throw codedError("WEB_CANDIDATE_ATOMIC_SWAP_INVALID");
  }
  try {
    fs.renameSync(candidate.distPath, snapshot.candidatePath);
    assertWebArtifactReady(
      snapshot.candidatePath,
      "WEB_CANDIDATE_ARTIFACT_INVALID",
    );
    fsyncDirectory(snapshot.releaseDirectory);
    writeWebActivationJournal(snapshot);
    replaceWebCurrentLink(
      snapshot.activeLinkPath,
      snapshot.candidatePath,
      snapshot.runtimeRoot,
    );
  } catch (error) {
    throw codedError("WEB_CANDIDATE_ATOMIC_SWAP_FAILED", error);
  }
  fsyncDirectory(snapshotRoots.runtimeRoot);
  return snapshot;
}

export function cleanupWebCandidate(candidate) {
  if (!candidate) return;
  const roots = ensureWebCandidateRoot(candidate.projectRoot);
  const expectedDirectory = path.join(roots.candidatesRoot, candidate.id);
  if (
    !WEB_CANDIDATE_ID.test(candidate.id ?? "") ||
    path.resolve(candidate.candidateDirectory) !== expectedDirectory ||
    path.resolve(candidate.sourceRoot) !==
      path.join(expectedDirectory, "source")
  ) {
    throw codedError("WEB_CANDIDATE_INVALID");
  }
  if (fs.existsSync(candidate.sourceRoot)) {
    candidate.operations.removeWorktree(candidate.sourceRoot);
  }
  if (fs.existsSync(candidate.candidateDirectory)) {
    assertPlainDirectory(candidate.candidateDirectory, "WEB_CANDIDATE_INVALID");
    fs.rmSync(candidate.candidateDirectory, { recursive: true, force: false });
  }
  fsyncDirectory(roots.candidatesRoot);
}

export function restoreInventoryWebArtifact(snapshot, priorJournal) {
  const { releasesRoot } = validateWebArtifactSnapshot(snapshot);
  if (priorJournal && !["RELEASED", "ROLLED_BACK"].includes(priorJournal.phase)) {
    throw codedError("INVENTORY_WEB_ROLLBACK_TARGET_INVALID");
  }
  const active = activeInventoryManifest(priorJournal);
  let target = snapshot.previousPath;
  if (active) {
    const web = active.artifacts.find(artifact => artifact.name === "erp-server");
    const parts = path.relative(releasesRoot, web.bundle).split(path.sep);
    if (
      parts.length !== 3 ||
      !WEB_ARTIFACT_ID.test(parts[0]) ||
      !["candidate", "previous"].includes(parts[1]) ||
      parts[2] !== "index.js" ||
      web.bundle !== path.join(releasesRoot, ...parts) ||
      web.script !== web.bundle
    ) {
      throw codedError("INVENTORY_WEB_ROLLBACK_TARGET_INVALID");
    }
    assertPlainDirectory(path.join(releasesRoot, parts[0]), "INVENTORY_WEB_ROLLBACK_TARGET_INVALID");
    target = path.dirname(web.bundle);
    assertWebArtifactReady(target, "INVENTORY_WEB_ROLLBACK_TARGET_INVALID");
    const actualHash = hashFile(web.bundle);
    if (actualHash !== web.hash || actualHash !== web.scriptHash) {
      throw codedError("INVENTORY_WEB_ROLLBACK_TARGET_INVALID");
    }
  }
  // PM2 and the retained inventory manifest still name the original immutable
  // artifact. Restore that same target so retention continues to protect it.
  replaceWebCurrentLink(snapshot.activeLinkPath, target, snapshot.runtimeRoot);
  clearWebActivationJournal(snapshot);
}

export function rollbackWebArtifact(snapshot, operations) {
  assertActivationRecoveryAllowed(inventoryJournalFile());
  const roots = validateWebArtifactSnapshot(snapshot);
  if (
    typeof operations?.reload !== "function" ||
    typeof operations?.health !== "function"
  ) {
    throw codedError("WEB_ARTIFACT_ROLLBACK_OPERATIONS_INVALID");
  }
  try {
    replaceWebCurrentLink(
      snapshot.activeLinkPath,
      snapshot.previousPath,
      snapshot.runtimeRoot,
    );
  } catch (error) {
    throw codedError("WEB_ARTIFACT_SWAP_FAILED", error);
  }
  fsyncDirectory(roots.runtimeRoot);
  try {
    operations.reload();
    operations.health();
    clearWebActivationJournal(snapshot);
  } catch (error) {
    throw codedError("WEB_ARTIFACT_ROLLBACK_RUNTIME_FAILED", error);
  }
  return snapshot;
}

export function commitWebArtifact(snapshot) {
  if (!isWebCandidateActive(snapshot)) {
    throw codedError("WEB_ACTIVATION_CANDIDATE_NOT_ACTIVE");
  }
  clearWebActivationJournal(snapshot);
  return snapshot;
}

export function finalizeReleasedInventoryWebArtifact(
  projectRoot,
  { journalFile = inventoryJournalFile() } = {},
) {
  const snapshot = pendingWebActivationSnapshot(projectRoot);
  if (!snapshot) return false;
  const journal = assertInventoryPrePullReconciliationAllowed(journalFile);
  if (journal?.phase !== "RELEASED") return false;
  const web = activeInventoryManifest(journal).artifacts.find(artifact => artifact.name === "erp-server");
  const bundle = path.join(snapshot.candidatePath, "index.js");
  if (!isWebCandidateActive(snapshot) || web.script !== bundle || web.bundle !== bundle ||
    hashFile(bundle) !== web.hash || hashFile(bundle) !== web.scriptHash) {
    throw codedError("INVENTORY_WEB_RELEASE_RECONCILIATION_MISMATCH");
  }
  // RELEASED authorizes current candidates only. Never run legacy rollback here.
  commitWebArtifact(snapshot);
  return true;
}

export function recoverPendingWebActivation(projectRoot, operations) {
  const snapshot = pendingWebActivationSnapshot(projectRoot);
  if (!snapshot) return null;
  assertActivationRecoveryAllowed(inventoryJournalFile());
  if (
    typeof operations?.reload !== "function" ||
    typeof operations?.health !== "function"
  ) {
    throw codedError("WEB_ACTIVATION_RECOVERY_OPERATIONS_INVALID");
  }
  try {
    replaceWebCurrentLink(
      snapshot.activeLinkPath,
      snapshot.previousPath,
      snapshot.runtimeRoot,
    );
    operations.reload();
    operations.health();
    clearWebActivationJournal(snapshot);
    return snapshot;
  } catch (error) {
    throw codedError("WEB_ACTIVATION_RECOVERY_FAILED", error);
  }
}

function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" ? address?.port : null;
      server.close((error) => {
        if (error) reject(error);
        else if (!Number.isSafeInteger(port) || port < 1) {
          reject(codedError("WEB_ROLLBACK_PREFLIGHT_PORT_INVALID"));
        } else resolve(port);
      });
    });
  });
}

function rollbackProbeHeaders(environment) {
  const headers = {
    Accept: "application/json",
    "User-Agent": "Alroya-Deploy-Rollback-Preflight/1.0",
  };
  if (environment.REQUIRE_INTERNAL_PROXY_SECRET === "1") {
    const secret = environment.INTERNAL_PROXY_SECRET ?? "";
    if (!/^[a-f0-9]{64}$/i.test(secret)) {
      throw codedError("WEB_ROLLBACK_PREFLIGHT_SECRET_INVALID");
    }
    headers["X-Internal-Proxy-Secret"] = secret;
  }
  return headers;
}

function rollbackProbeTrpcUrl(origin, procedure, input) {
  const encoded = encodeURIComponent(JSON.stringify({ json: input }));
  return `${origin}/api/trpc/${procedure}?input=${encoded}`;
}

async function readRollbackProbeJson(url, headers) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw codedError("WEB_ROLLBACK_PREFLIGHT_HTTP_INVALID");
  try {
    return await response.json();
  } catch (error) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_JSON_INVALID", error);
  }
}

async function probeRollbackWebServer(child, context) {
  const origin = `http://127.0.0.1:${context.port}`;
  const headers = rollbackProbeHeaders(context.environment);
  let healthy = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    if (child.rollbackPreflightSpawnError) {
      throw codedError(
        "WEB_ROLLBACK_PREFLIGHT_START_FAILED",
        child.rollbackPreflightSpawnError,
      );
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw codedError("WEB_ROLLBACK_PREFLIGHT_PROCESS_EXITED");
    }
    try {
      const payload = await readRollbackProbeJson(`${origin}/healthz`, headers);
      if (payload?.ok === true) {
        healthy = true;
        break;
      }
    } catch {
      // Startup is asynchronous; retry until the bounded readiness deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (!healthy) throw codedError("WEB_ROLLBACK_PREFLIGHT_HEALTH_FAILED");

  const [settingsPayload, categoriesPayload, catalogPayload] =
    await Promise.all([
      readRollbackProbeJson(
        rollbackProbeTrpcUrl(origin, "storefront.settings", null),
        headers,
      ),
      readRollbackProbeJson(
        rollbackProbeTrpcUrl(origin, "storefront.categories", null),
        headers,
      ),
      readRollbackProbeJson(
        rollbackProbeTrpcUrl(origin, "storefront.catalog", { limit: 1 }),
        headers,
      ),
    ]);
  const settings = settingsPayload?.result?.data?.json;
  const categories = categoriesPayload?.result?.data?.json;
  const catalog = catalogPayload?.result?.data?.json;
  if (
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings) ||
    !Array.isArray(categories) ||
    !catalog ||
    !Array.isArray(catalog.items)
  ) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_STOREFRONT_INVALID");
  }
}

async function stopRollbackProbe(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const onExit = () => {
        child.off("exit", onExit);
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      child.once("exit", onExit);
      if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  child.kill("SIGTERM");
  if (await waitForExit(15_000)) return;
  child.kill("SIGKILL");
  if (!(await waitForExit(5_000))) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_STOP_FAILED");
  }
}

function defaultRollbackPreflightOperations(snapshot, environment) {
  const forbiddenEnvironment = Object.fromEntries(
    WEB_FORBIDDEN_ENVIRONMENT_KEYS.map((key) => [key, ""]),
  );
  return Object.freeze({
    reservePort: reserveLoopbackPort,
    start: (port) => {
      const child = spawn(
        process.execPath,
        [path.join(snapshot.previousPath, "index.js")],
        {
          cwd: snapshot.projectRoot,
          env: {
            ...controlSubprocessEnvironment(),
            ...forbiddenEnvironment,
            ...environment,
            NODE_ENV: "production",
            HOST: "127.0.0.1",
            PORT: String(port),
            ALLOW_PUBLIC_BIND: "0",
            NODE_APP_INSTANCE: "rollback-preflight",
            WEB_INSTANCES: "1",
          },
          stdio: "ignore",
        },
      );
      child.once("error", (error) => {
        child.rollbackPreflightSpawnError = error;
      });
      return child;
    },
    probe: probeRollbackWebServer,
    stop: stopRollbackProbe,
  });
}

export async function verifyRollbackWebArtifactCompatibility(
  snapshot,
  environment,
  options = {},
) {
  validateWebArtifactSnapshot(snapshot);
  if (
    !environment ||
    !["0", "1"].includes(environment.REQUIRE_INTERNAL_PROXY_SECRET)
  ) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_ENVIRONMENT_INVALID");
  }
  const operations =
    options.operations ??
    defaultRollbackPreflightOperations(snapshot, environment);
  if (
    typeof operations.reservePort !== "function" ||
    typeof operations.start !== "function" ||
    typeof operations.probe !== "function" ||
    typeof operations.stop !== "function"
  ) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_OPERATIONS_INVALID");
  }
  let child;
  let failure = null;
  try {
    const port = await operations.reservePort();
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw codedError("WEB_ROLLBACK_PREFLIGHT_PORT_INVALID");
    }
    child = await operations.start(port);
    if (!child) throw codedError("WEB_ROLLBACK_PREFLIGHT_START_FAILED");
    await operations.probe(child, { port, environment, snapshot });
  } catch (error) {
    failure = error;
  }
  if (child) {
    try {
      await operations.stop(child);
    } catch (error) {
      failure = failure ? new AggregateError([failure, error]) : error;
    }
  }
  if (failure) {
    throw codedError("WEB_ROLLBACK_PREFLIGHT_FAILED", failure);
  }
  return snapshot;
}

export function pruneWebArtifactSnapshots(projectRoot, options = {}) {
  const { runtimeRoot, releasesRoot } = ensureWebReleaseRoot(projectRoot);
  const keepRecent = options.keepRecent ?? WEB_ARTIFACT_RETENTION;
  if (!Number.isSafeInteger(keepRecent) || keepRecent < 1 || keepRecent > 20) {
    throw codedError("WEB_ARTIFACT_RETENTION_INVALID");
  }
  const protectedIds = new Set(options.protectedIds ?? []);
  if ([...protectedIds].some((id) => !WEB_ARTIFACT_ID.test(id))) {
    throw codedError("WEB_ARTIFACT_RETENTION_PROTECTION_INVALID");
  }
  const activeLinkPath = path.join(runtimeRoot, "web-current");
  const activeLinkStat = lstatOrNull(activeLinkPath);
  if (activeLinkStat) {
    const stat = activeLinkStat;
    if (!stat.isSymbolicLink()) {
      throw codedError("WEB_ARTIFACT_CURRENT_LINK_INVALID");
    }
    const activeTarget = path.resolve(
      path.dirname(activeLinkPath),
      fs.readlinkSync(activeLinkPath),
    );
    const relative = path.relative(releasesRoot, activeTarget);
    const activeId = relative.split(path.sep)[0];
    if (
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !WEB_ARTIFACT_ID.test(activeId)
    ) {
      throw codedError("WEB_ARTIFACT_CURRENT_LINK_INVALID");
    }
    protectedIds.add(activeId);
  }
  const entries = [];
  const temporaryEntries = [];
  for (const name of fs.readdirSync(releasesRoot)) {
    if (/^\.tmp-web-[a-z0-9][a-z0-9._-]*-[0-9a-f-]{36}$/i.test(name)) {
      const directory = path.join(releasesRoot, name);
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw codedError("WEB_ARTIFACT_RELEASE_ENTRY_INVALID");
      }
      temporaryEntries.push(directory);
      continue;
    }
    if (!WEB_ARTIFACT_ID.test(name)) continue;
    const directory = path.join(releasesRoot, name);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw codedError("WEB_ARTIFACT_RELEASE_ENTRY_INVALID");
    }
    entries.push({ name, directory, mtimeMs: stat.mtimeMs });
  }
  entries.sort(
    (left, right) =>
      right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name),
  );
  const kept = new Set(
    entries
      .filter((entry) => protectedIds.has(entry.name))
      .map((entry) => entry.name),
  );
  for (const entry of entries) {
    if (kept.size >= keepRecent) break;
    kept.add(entry.name);
  }
  let removed = 0;
  for (const directory of temporaryEntries) {
    fs.rmSync(directory, { recursive: true, force: false });
    removed++;
  }
  for (const entry of entries) {
    if (kept.has(entry.name)) continue;
    fs.rmSync(entry.directory, { recursive: true, force: false });
    removed++;
  }
  if (removed > 0) fsyncDirectory(releasesRoot);
  return { kept: kept.size, removed };
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: PROJECT_ROOT,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: options.capture ? "utf8" : undefined,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
    env: options.env ?? process.env,
  });
}

function capture(command, args, timeoutMs = 15_000) {
  return String(run(command, args, { capture: true, timeoutMs })).trim();
}

function git(args, timeoutMs = 30_000) {
  return capture("git", args, timeoutMs);
}

function assertDeploymentIdentity() {
  if (process.platform !== "linux") {
    throw new Error("DEPLOY_PLATFORM_UNSUPPORTED");
  }
  const account = userInfo();
  const expectedHome = path.resolve(account.homedir);
  const effectiveHome = path.resolve(process.env.HOME || "");
  const expectedPm2Home = path.join(expectedHome, ".pm2");
  const effectivePm2Home = path.resolve(
    process.env.PM2_HOME?.trim() || path.join(effectiveHome, ".pm2"),
  );
  if (
    process.getuid?.() === 0 ||
    account.username !== "deploy" ||
    effectiveHome !== expectedHome ||
    effectivePm2Home !== expectedPm2Home
  ) {
    throw new Error("DEPLOY_IDENTITY_INVALID");
  }
}

function assertRepository(expectedSha = null) {
  const top = path.resolve(git(["rev-parse", "--show-toplevel"]));
  const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const head = git(["rev-parse", "HEAD"]);
  const remote = git(["rev-parse", "refs/remotes/origin/main"]);
  const dirty = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  if (top !== PROJECT_ROOT) throw new Error("DEPLOY_REPOSITORY_ROOT_INVALID");
  if (branch !== "main") throw new Error("DEPLOY_BRANCH_MUST_BE_MAIN");
  if (dirty) throw new Error("DEPLOY_WORKTREE_NOT_CLEAN");
  if (expectedSha && head !== expectedSha) {
    throw new Error("DEPLOY_REEXEC_SHA_MISMATCH");
  }
  return { head, remote };
}

function readPm2DumpRowsBeforePull() {
  const home =
    process.env.PM2_HOME?.trim() ||
    (process.env.HOME ? path.join(process.env.HOME, ".pm2") : "");
  if (!home) throw new Error("PM2_HOME_INVALID");
  const dumpPath = path.join(path.resolve(home), "dump.pm2");
  if (!fs.existsSync(dumpPath)) return [];
  const stat = fs.lstatSync(dumpPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
    throw new Error("PM2_DUMP_INVALID");
  }
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(dumpPath, "utf8"));
  } catch {
    throw new Error("PM2_DUMP_INVALID");
  }
  if (!Array.isArray(rows)) throw new Error("PM2_DUMP_INVALID");
  return rows;
}

function assertImmutableBaselineOwnsBridge(current, liveRows, dumpRows) {
  if (current) return;
  if (
    liveRows.some((row) => row?.name === BRIDGE_PROCESS_NAME) ||
    dumpRows.some((row) => row?.name === BRIDGE_PROCESS_NAME)
  ) {
    throw new Error("HR_BRIDGE_LEGACY_ADOPTION_REQUIRED");
  }
}

function assertBridgeBaselineBeforePull() {
  const adoptionJournal = path.join(
    PROJECT_ROOT,
    ".runtime",
    "hr-bridge",
    "legacy-adoption.json",
  );
  if (fs.existsSync(adoptionJournal)) {
    throw new Error("HR_BRIDGE_LEGACY_ADOPTION_INCOMPLETE");
  }
  const stateFile = path.join(
    PROJECT_ROOT,
    ".runtime",
    "hr-bridge",
    "state.json",
  );
  let state = null;
  if (fs.existsSync(stateFile)) {
    const stat = fs.lstatSync(stateFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
      throw new Error("HR_BRIDGE_RELEASE_STATE_INVALID");
    }
    try {
      state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      throw new Error("HR_BRIDGE_RELEASE_STATE_INVALID");
    }
    if (state?.version !== 2) {
      throw new Error("HR_BRIDGE_RELEASE_STATE_INVALID");
    }
    if (state.pending) return { pending: true };
  }
  if (hasReleasedInventoryBridgeBaseline()) return { pending: false, reconcile: true };
  const allRows = pm2Rows();
  const dumpRows = readPm2DumpRowsBeforePull();
  const rows = allRows.filter((row) => row?.name === BRIDGE_PROCESS_NAME);
  const current = state?.current ?? null;
  assertImmutableBaselineOwnsBridge(current, allRows, dumpRows);
  if (!current) {
    return { pending: false };
  }
  if (
    !/^[a-f0-9]{64}$/.test(current.id || "") ||
    !["enabled", "disabled"].includes(current.mode)
  ) {
    throw new Error("HR_BRIDGE_RELEASE_STATE_INVALID");
  }
  if (current.mode === "disabled") {
    return { pending: false, reconcile: true };
  }
  const expected = path.resolve(
    PROJECT_ROOT,
    ".runtime",
    "hr-bridge",
    "releases",
    current.id,
    "hr-bridge-worker.mjs",
  );
  const releaseBootstrap = fs.lstatSync(expected);
  if (!releaseBootstrap.isFile() || releaseBootstrap.isSymbolicLink()) {
    throw new Error("HR_BRIDGE_RELEASE_FILE_INVALID");
  }
  return {
    pending: false,
    // Full live+dump/lifecycle attestation is deliberately done while both
    // sync and deployment locks are held, before git can mutate the checkout.
    reconcile: true,
  };
}

function runPrePullGuardSelftest() {
  let legacyDumpBlocked = false;
  try {
    assertImmutableBaselineOwnsBridge(
      null,
      [],
      [{ name: BRIDGE_PROCESS_NAME, pm_exec_path: "/legacy/worker.mjs" }],
    );
  } catch (error) {
    legacyDumpBlocked = error?.message === "HR_BRIDGE_LEGACY_ADOPTION_REQUIRED";
  }
  if (!legacyDumpBlocked) {
    throw new Error("HR_BRIDGE_PREPULL_DUMP_GUARD_SELFTEST_FAILED");
  }
  console.log(
    "hr bridge pre-pull guard selftest: legacy dump blocks source mutation",
  );
}

function syncLockProcessIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function syncLockWait(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function fsyncSyncLockDirectory(directory) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readSyncLock(lockPath) {
  const stat = fs.lstatSync(lockPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) {
    throw new Error("HR_BRIDGE_DEPLOY_SYNC_LOCK_INVALID");
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    throw new Error("HR_BRIDGE_DEPLOY_SYNC_LOCK_INVALID");
  }
  if (
    parsed?.version !== 1 ||
    parsed?.namespace !== "sync" ||
    typeof parsed.token !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(parsed.token) ||
    typeof parsed.createdNs !== "string" ||
    !/^\d+$/.test(parsed.createdNs) ||
    typeof parsed.held !== "boolean" ||
    !Array.isArray(parsed.pids) ||
    parsed.pids.length === 0 ||
    parsed.pids.some((pid) => !Number.isInteger(pid) || pid <= 0)
  ) {
    throw new Error("HR_BRIDGE_DEPLOY_SYNC_LOCK_INVALID");
  }
  return parsed;
}

function writeSyncLock(directory, lockPath, payload, replace = false) {
  const destination = replace
    ? `${lockPath}.tmp-${process.pid}-${randomUUID()}`
    : lockPath;
  const fd = fs.openSync(destination, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (replace) fs.renameSync(destination, lockPath);
  fsyncSyncLockDirectory(directory);
}

function compareSyncLocks(left, right) {
  const leftTime = BigInt(left.record.createdNs);
  const rightTime = BigInt(right.record.createdNs);
  if (leftTime < rightTime) return -1;
  if (leftTime > rightTime) return 1;
  return left.record.token.localeCompare(right.record.token);
}

function syncLockCandidateWins(entries, ownFile) {
  if (entries.some((entry) => entry.file !== ownFile && entry.record.held)) {
    return false;
  }
  return [...entries].sort(compareSyncLocks)[0]?.file === ownFile;
}

function liveSyncLocks(directory, ownFile = null) {
  const live = [];
  for (const name of fs.readdirSync(directory)) {
    if (name.includes(".tmp-")) continue;
    const match = name.match(/^([0-9]+)-([0-9a-f-]{36})\.json$/i);
    if (!match) throw new Error("HR_BRIDGE_DEPLOY_SYNC_LOCK_INVALID");
    const file = path.join(directory, name);
    let record;
    try {
      record = readSyncLock(file);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (record.token !== match[2] || !record.pids.includes(Number(match[1]))) {
      throw new Error("HR_BRIDGE_DEPLOY_SYNC_LOCK_INVALID");
    }
    if (record.pids.some(syncLockProcessIsAlive)) {
      live.push({ file, record });
      continue;
    }
    if (file === ownFile) continue;
    try {
      fs.unlinkSync(file);
      fsyncSyncLockDirectory(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return live;
}

function acquirePrePullLock(directoryOverride = null) {
  const root = path.resolve(
    directoryOverride || path.join(PROJECT_ROOT, ".runtime", "hr-bridge"),
  );
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = path.join(root, "sync-locks");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const inheritedToken = process.env[SYNC_LOCK_TOKEN_ENV]?.trim();
  const inheritedParentPid = Number(process.env[SYNC_LOCK_PARENT_PID_ENV]);
  delete process.env[SYNC_LOCK_TOKEN_ENV];
  delete process.env[SYNC_LOCK_PARENT_PID_ENV];
  if (inheritedToken) {
    const matches = liveSyncLocks(directory).filter(
      (entry) => entry.record.token === inheritedToken,
    );
    if (matches.length !== 1) {
      throw new Error("HR_BRIDGE_DEPLOY_SYNC_HANDOFF_INVALID");
    }
    const [{ file: lockPath, record: existing }] = matches;
    if (
      !existing.held ||
      !Number.isInteger(inheritedParentPid) ||
      inheritedParentPid <= 0 ||
      !existing.pids.includes(inheritedParentPid) ||
      !syncLockProcessIsAlive(inheritedParentPid)
    ) {
      throw new Error("HR_BRIDGE_DEPLOY_SYNC_HANDOFF_INVALID");
    }
    writeSyncLock(
      directory,
      lockPath,
      {
        ...existing,
        pids: [...new Set([...existing.pids, process.pid])],
      },
      true,
    );
    return Object.freeze({
      token: inheritedToken,
      inherited: true,
      release() {},
    });
  }
  if (Number.isFinite(inheritedParentPid)) {
    throw new Error("HR_BRIDGE_DEPLOY_SYNC_HANDOFF_INVALID");
  }

  const token = randomUUID();
  const lockPath = path.join(directory, `${process.pid}-${token}.json`);
  let record = {
    version: 1,
    namespace: "sync",
    token,
    createdNs: process.hrtime.bigint().toString(),
    held: false,
    pids: [process.pid],
  };
  writeSyncLock(directory, lockPath, record);
  try {
    const candidates = liveSyncLocks(directory, lockPath);
    if (!syncLockCandidateWins(candidates, lockPath)) {
      throw new Error("HR_BRIDGE_DEPLOY_SYNC_ALREADY_RUNNING");
    }
    record = { ...record, held: true };
    writeSyncLock(directory, lockPath, record, true);
    syncLockWait(20);
    const held = liveSyncLocks(directory, lockPath)
      .filter((entry) => entry.record.held)
      .sort(compareSyncLocks);
    if (held[0]?.file !== lockPath) {
      throw new Error("HR_BRIDGE_DEPLOY_SYNC_ALREADY_RUNNING");
    }
  } catch (error) {
    try {
      fs.unlinkSync(lockPath);
      fsyncSyncLockDirectory(directory);
    } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") throw cleanupError;
    }
    throw error;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const existing = readSyncLock(lockPath);
      if (existing.token === token) {
        fs.unlinkSync(lockPath);
        fsyncSyncLockDirectory(directory);
      }
    } catch {
      // Fail closed: never remove a lock whose ownership cannot be proven.
    }
  };
  return Object.freeze({ token, inherited: false, release });
}

export function synchronizeAndMaybeReexec(syncLock, {
  args = process.argv.slice(2), repository = assertRepository, execute = run,
  spawnChild = spawnSync, exit = code => process.exit(code),
} = {}) {
  const resumeSchemaCutover = args[0] === "--resume-fractional-schema-cutover";
  if (resumeSchemaCutover) args = args.slice(1);
  if (args.length === 0) {
    const before = repository().head;
    execute("git", ["pull", "--ff-only", "origin", "main"], {
      timeoutMs: 60_000,
    });
    const afterState = repository();
    if (afterState.head !== afterState.remote) {
      throw new Error("DEPLOY_HEAD_NOT_ORIGIN_MAIN");
    }
    if (afterState.head !== before) {
      const child = spawnChild(
        process.execPath,
        [DEPLOY_SCRIPT, ...(resumeSchemaCutover ? ["--resume-fractional-schema-cutover"] : []), "--after-pull", afterState.head],
        {
          cwd: PROJECT_ROOT,
          stdio: "inherit",
          env: {
            ...process.env,
            [SYNC_LOCK_TOKEN_ENV]: syncLock.token,
            [SYNC_LOCK_PARENT_PID_ENV]: String(process.pid),
          },
        },
      );
      if (child.error) throw child.error;
      syncLock.release();
      exit(child.status ?? 1);
    }
    return afterState.head;
  }

  if (args.length !== 2 || args[0] !== "--after-pull" || !SHA.test(args[1])) {
    throw new Error("DEPLOY_ARGUMENTS_INVALID");
  }
  const state = repository(args[1]);
  if (state.head !== state.remote) {
    throw new Error("DEPLOY_HEAD_NOT_ORIGIN_MAIN");
  }
  return state.head;
}

async function runSyncLockSelftest() {
  const directory = fs.mkdtempSync(
    path.join(tmpdir(), "hr-bridge-sync-lock-selftest-"),
  );
  const parentLock = acquirePrePullLock(directory);
  let child = null;
  try {
    child = spawn(
      process.execPath,
      [DEPLOY_SCRIPT, "--sync-lock-child", directory],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          [SYNC_LOCK_TOKEN_ENV]: parentLock.token,
          [SYNC_LOCK_PARENT_PID_ENV]: String(process.pid),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_TIMEOUT")),
        20_000,
      );
      child.once("error", reject);
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("SYNC_LOCK_CHILD_READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const contender = spawnSync(
      process.execPath,
      [DEPLOY_SCRIPT, "--sync-lock-contender", directory],
      { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 5_000 },
    );
    if (
      contender.error ||
      contender.status !== 0 ||
      !contender.stdout.includes("SYNC_LOCK_CONTENDER_BLOCKED")
    ) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_CONTENDER_NOT_BLOCKED");
    }
    const childStatus = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    });
    if (childStatus !== 0) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_CHILD_FAILED");
    }

    const heldPriorityRoot = path.join(directory, "held-priority");
    const heldPriorityDirectory = path.join(heldPriorityRoot, "sync-locks");
    fs.mkdirSync(heldPriorityDirectory, { recursive: true, mode: 0o700 });
    const heldPriorityToken = randomUUID();
    fs.writeFileSync(
      path.join(
        heldPriorityDirectory,
        `${process.pid}-${heldPriorityToken}.json`,
      ),
      `${JSON.stringify({
        version: 1,
        namespace: "sync",
        token: heldPriorityToken,
        createdNs: "9".repeat(30),
        held: true,
        pids: [process.pid],
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    let heldPriorityBlocked = false;
    try {
      acquirePrePullLock(heldPriorityRoot);
    } catch (error) {
      heldPriorityBlocked =
        error?.message === "HR_BRIDGE_DEPLOY_SYNC_ALREADY_RUNNING";
    }
    if (!heldPriorityBlocked) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_HELD_PRIORITY_SELFTEST_FAILED");
    }

    const stalePid = 2_147_483_647;
    const staleToken = randomUUID();
    const locksDirectory = path.join(directory, "race", "sync-locks");
    fs.mkdirSync(locksDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(locksDirectory, `${stalePid}-${staleToken}.json`),
      `${JSON.stringify({
        version: 1,
        namespace: "sync",
        token: staleToken,
        createdNs: "1",
        held: true,
        pids: [stalePid],
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    const gate = path.join(directory, "race-gate");
    const winner = path.join(directory, "race-winner");
    const blocked = path.join(directory, "race-blocked");
    const racers = [0, 3_500].map((delayMs) =>
      spawn(
        process.execPath,
        [
          DEPLOY_SCRIPT,
          "--sync-lock-race-contender",
          path.join(directory, "race"),
          gate,
          winner,
          blocked,
          String(delayMs),
        ],
        {
          cwd: PROJECT_ROOT,
          env: controlSubprocessEnvironment(),
          stdio: ["ignore", "pipe", "pipe"],
        },
      ),
    );
    const readyDeadline = Date.now() + 10_000;
    while (
      fs.readdirSync(directory).filter((name) => name.endsWith(".ready"))
        .length < 2
    ) {
      if (Date.now() >= readyDeadline) {
        throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_RACE_READY_TIMEOUT");
      }
      sleep(20);
    }
    fs.writeFileSync(gate, "go\n", { flag: "wx" });
    const raceResults = await Promise.all(
      racers.map(
        (racer) =>
          new Promise((resolve, reject) => {
            let stdout = "";
            let stderr = "";
            racer.stdout.on("data", (chunk) => {
              stdout += String(chunk);
            });
            racer.stderr.on("data", (chunk) => {
              stderr += String(chunk);
            });
            racer.once("error", reject);
            racer.once("exit", (code) => resolve({ code, stdout, stderr }));
          }),
      ),
    );
    if (
      raceResults.some((result) => result.code !== 0) ||
      raceResults.filter((result) => result.stdout.includes("RACE_WINNER"))
        .length !== 1 ||
      raceResults.filter((result) => result.stdout.includes("RACE_BLOCKED"))
        .length !== 1
    ) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_RACE_FAILED");
    }
  } finally {
    if (child?.exitCode == null) child?.kill();
    parentLock.release();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log(
    "hr bridge sync lock selftest: handoff, nested selftest, and fenced stale race passed",
  );
}

function assertPm2Version(expectedVersion) {
  const launcher = fs.realpathSync(capture("which", ["pm2"], 10_000));
  let packageRoot = path.dirname(launcher);
  while (true) {
    const packageFile = path.join(packageRoot, "package.json");
    if (fs.existsSync(packageFile)) {
      const candidate = JSON.parse(fs.readFileSync(packageFile, "utf8"));
      if (candidate?.name === "pm2") break;
    }
    const parent = path.dirname(packageRoot);
    if (parent === packageRoot) throw new Error("PM2_PACKAGE_NOT_RESOLVED");
    packageRoot = parent;
  }
  const cliOutput = capture("pm2", ["--version"], 10_000);
  const cliVersion = cliOutput.match(/\b\d+\.\d+\.\d+\b/g)?.at(-1);
  const packageVersion = JSON.parse(
    fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ).version;
  const probe = String.raw`
const pm2 = require(process.argv[1]);
const fail = () => { try { pm2.disconnect(); } catch {} process.exit(1); };
pm2.connect((connectError) => {
  if (connectError) return fail();
  pm2.getVersion((versionError, version) => {
    if (versionError) return fail();
    pm2.disconnect();
    process.stdout.write(String(version));
  });
});`;
  const daemonProbe = spawnSync(process.execPath, ["-e", probe, packageRoot], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    env: process.env,
  });
  const daemonVersion = daemonProbe.stdout?.match(/\b\d+\.\d+\.\d+\b/g)?.at(-1);
  if (
    daemonProbe.error ||
    daemonProbe.status !== 0 ||
    cliVersion !== expectedVersion ||
    packageVersion !== expectedVersion ||
    daemonVersion !== expectedVersion
  ) {
    throw new Error(
      `PM2_VERSION_UNSUPPORTED:expected=${expectedVersion}:cli=${cliVersion ?? "unknown"}:package=${packageVersion ?? "unknown"}:daemon=${daemonVersion ?? "unknown"}`,
    );
  }
}

function pm2Rows() {
  const rows = JSON.parse(capture("pm2", ["jlist"], 10_000));
  if (!Array.isArray(rows)) throw new Error("PM2_JSON_INVALID");
  return rows;
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function stopBridge(policy) {
  const matches = pm2Rows().filter((row) => row?.name === BRIDGE_PROCESS_NAME);
  for (const row of matches) {
    const id = Number(row?.pm_id);
    if (!Number.isInteger(id) || id < 0) {
      throw new Error("PM2_BRIDGE_ID_INVALID");
    }
    run("pm2", ["delete", String(id)], {
      timeoutMs: policy.pm2KillTimeoutMs + 15_000,
    });
  }
  const deadline = Date.now() + policy.pm2KillTimeoutMs + 10_000;
  while (Date.now() < deadline) {
    if (!pm2Rows().some((row) => row?.name === BRIDGE_PROCESS_NAME)) return;
    sleep(250);
  }
  throw new Error("PM2_BRIDGE_DELETE_TIMEOUT");
}

function controlSubprocessEnvironment(environment = process.env) {
  const keys = [
    "HOME",
    "PM2_HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
  ];
  return Object.fromEntries(
    keys
      .filter((key) => typeof environment[key] === "string")
      .map((key) => [key, environment[key]]),
  );
}

function runControlEnvironmentSelftest() {
  const probe = spawnSync(
    process.execPath,
    [
      "-e",
      "if (process.env.NODE_OPTIONS || process.env.NODE_PATH || process.env.HR_BRIDGE_PRELOAD_CANARY) process.exit(2)",
    ],
    {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      timeout: 5_000,
      env: controlSubprocessEnvironment(),
    },
  );
  if (probe.error || probe.status !== 0) {
    throw new Error("HR_BRIDGE_CONTROL_ENVIRONMENT_SELFTEST_FAILED");
  }
  console.log(
    "hr bridge control environment selftest: NODE_OPTIONS/NODE_PATH stripped",
  );
}

function readDeploymentEnvironmentFile(dotenvConfig, projectRoot = PROJECT_ROOT) {
  const environmentFile = path.join(projectRoot, ".env");
  const stat = fs.lstatSync(environmentFile);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > 1024 * 1024 ||
    (process.platform === "linux" && (stat.mode & 0o077) !== 0)
  ) {
    throw new Error("HR_BRIDGE_ENV_FILE_SECURITY_INVALID");
  }
  const parsed = {};
  const result = dotenvConfig({
    path: environmentFile,
    processEnv: parsed,
    quiet: true,
  });
  if (result.error) throw new Error("HR_BRIDGE_ENV_FILE_NOT_READABLE");
  return parsed;
}

function normalizeBridgeDeploymentEnvironment(policy, parsed) {
  const environment = {};
  for (const key of policy.allowedEnvironmentKeys) {
    if (typeof parsed[key] === "string") environment[key] = parsed[key];
  }
  environment.NODE_ENV = "production";
  environment.TZ = "UTC";
  environment.HR_BRIDGE_LOAD_DOTENV = "0";
  return environment;
}

/** Controller-only credentials: callers must pass this clone only to the inventory host. */
export function normalizeInventoryControlEnvironment(environment) {
  const flag = environment.ERP_INVENTORY_CONTROL_USE_BACKUP_CREDENTIALS ?? "0";
  if (flag !== "0" && flag !== "1") {
    throw codedError("INVENTORY_BACKUP_CONTROL_FLAG_INVALID");
  }
  if (flag === "0") return { ...environment };
  if (
    environment.ERP_INVENTORY_CONTROL_DATABASE_URL != null &&
    environment.ERP_INVENTORY_CONTROL_DATABASE_URL !== ""
  ) {
    throw codedError("INVENTORY_BACKUP_CONTROL_CONFIGURATION_AMBIGUOUS");
  }
  if (environment.CONTROL_DATABASE_URL) {
    throw codedError("INVENTORY_MULTI_DATABASE_CLASSIFICATION_REQUIRED");
  }
  const password = environment.DB_ROOT_PW;
  if (typeof password !== "string" || !password.trim()) {
    throw codedError("INVENTORY_BACKUP_CONTROL_PASSWORD_REQUIRED");
  }
  let url;
  try {
    const raw = environment.DATABASE_URL;
    if (typeof raw !== "string") throw new Error();
    url = new URL(raw);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (
      url.protocol !== "mysql:" || !url.username ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.port === "0" || raw.includes("?") || raw.includes("#") ||
      !/^[A-Za-z0-9_$-]+$/.test(database)
    ) throw new Error();
  } catch {
    throw codedError("INVENTORY_BACKUP_CONTROL_TARGET_INVALID");
  }
  try {
    url.username = "root";
    url.password = encodeURIComponent(password);
  } catch {
    throw codedError("INVENTORY_BACKUP_CONTROL_CREDENTIAL_INVALID");
  }
  return { ...environment, ERP_INVENTORY_CONTROL_DATABASE_URL: url.toString() };
}

function readWebHealthEnvironment(dotenvConfig) {
  const parsed = readDeploymentEnvironmentFile(dotenvConfig);
  return normalizeWebHealthEnvironment(parsed);
}

export function normalizeWebHealthEnvironment(parsed) {
  const port = Number(parsed.PORT || 3000);
  const secret = parsed.INTERNAL_PROXY_SECRET?.trim() ?? "";
  const rawRequireSecret = parsed.REQUIRE_INTERNAL_PROXY_SECRET?.trim();
  const requireSecret =
    rawRequireSecret === "1" || (!rawRequireSecret && Boolean(secret))
      ? "1"
      : "0";
  const previousSecret = parsed.INTERNAL_PROXY_SECRET_PREVIOUS?.trim() ?? "";
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw codedError("WEB_HEALTH_PORT_INVALID");
  }
  if (requireSecret === "1" && !/^[a-f0-9]{64}$/i.test(secret)) {
    throw codedError("WEB_HEALTH_PROXY_SECRET_INVALID");
  }
  if (
    previousSecret &&
    (!/^[a-f0-9]{64}$/i.test(previousSecret) || previousSecret === secret)
  ) {
    throw codedError("WEB_HEALTH_PROXY_PREVIOUS_SECRET_INVALID");
  }
  return {
    PORT: String(port),
    REQUIRE_INTERNAL_PROXY_SECRET: requireSecret,
    ...(requireSecret === "1" ? { INTERNAL_PROXY_SECRET: secret } : {}),
  };
}

export function normalizeViteBuildEnvironment(parsed) {
  const environment = {};
  for (const [key, value] of Object.entries(parsed ?? {})) {
    if (/^VITE_[A-Z0-9_]+$/.test(key) && typeof value === "string") {
      environment[key] = value;
    }
  }
  return environment;
}

const SENTRY_BUILD_ENV_KEYS = [
  "SENTRY_AUTH_TOKEN",
  "SENTRY_ORG",
  "SENTRY_PROJECT",
  "SENTRY_RELEASE",
];

export function normalizeSentryBuildEnvironment(environment) {
  return Object.fromEntries(
    SENTRY_BUILD_ENV_KEYS.filter(
      (key) =>
        typeof environment?.[key] === "string" && environment[key].trim(),
    ).map((key) => [key, environment[key].trim()]),
  );
}

function reloadWebProcess() {
  assertActivationRecoveryAllowed(inventoryJournalFile());
  assertInstalledLegacyWebTopology();
  run(
    "pm2",
    ["reload", "ecosystem.config.cjs", "--only", "erp-server", "--update-env"],
    { timeoutMs: 2 * 60_000 },
  );
}

/** Split activation needs a measured maintenance/rollback plan; legacy reload
 * also starts transient compatibility workers and must not silently operate it. */
export function assertLegacyWebDeployment(environment, processes = [], inherited = process.env) {
  // dotenv.config() in ecosystem preserves every inherited key, including "".
  environment = { ...environment, ...inherited };
  const mode = environment.WEB_RUNTIME_MODE || "legacy";
  const role = environment.WEB_RUNTIME_ROLE || "legacy";
  if (mode !== "legacy" || role !== "legacy" || processes.some((entry) =>
    ["erp-public", "erp-admin"].includes(entry.name) ||
    ["public", "admin"].includes(entry.pm2_env?.WEB_RUNTIME_ROLE)))
    throw codedError("WEB_RUNTIME_SPLIT_DEPLOY_REQUIRES_VERIFIED_MAINTENANCE_PLAN");
}

function assertInstalledLegacyWebTopology() {
  const file = path.join(PROJECT_ROOT, ".env");
  assertPlainFile(file, "WEB_RUNTIME_ENV_INVALID");
  // Same parser and inherited-value precedence as ecosystem's dotenv.config().
  // Resolve lazily: controller synchronization still loads only Node built-ins.
  const environment = createRequire(import.meta.url)("dotenv").parse(fs.readFileSync(file));
  const rows = JSON.parse(capture("pm2", ["jlist"], 10_000));
  if (!Array.isArray(rows)) throw codedError("WEB_RUNTIME_PM2_INVENTORY_INVALID");
  assertLegacyWebDeployment(environment, rows);
}

const INTERNAL_WEB_HEALTH_SCRIPT = String.raw`
const port = Number(process.env.PORT || 3000);
const headers = {};
if (process.env.REQUIRE_INTERNAL_PROXY_SECRET === "1") {
  const secret = process.env.INTERNAL_PROXY_SECRET || "";
  if (!/^[a-f0-9]{64}$/i.test(secret)) process.exit(2);
  headers["X-Internal-Proxy-Secret"] = secret;
}
let healthy = false;
for (let attempt = 0; attempt < 10; attempt++) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/healthz", {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    if (response.ok && body?.ok === true) {
      healthy = true;
      break;
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
if (!healthy) process.exit(3);
`;

function verifyInternalWebHealth(environment) {
  run(
    process.execPath,
    ["--input-type=module", "-e", INTERNAL_WEB_HEALTH_SCRIPT],
    {
      timeoutMs: 20_000,
      env: { ...controlSubprocessEnvironment(), ...environment },
    },
  );
}

function runPreflight(descriptor, releaseTools) {
  const release = releaseTools.validateRelease(PROJECT_ROOT, descriptor.id);
  const policy = releaseTools.loadReleasePolicy(PROJECT_ROOT, descriptor.id);
  const result = spawnSync(
    process.execPath,
    [release.bootstrapPath, "--preflight"],
    {
      cwd: PROJECT_ROOT,
      stdio: "inherit",
      env: controlSubprocessEnvironment(),
      timeout: policy.startupTimeoutMs + 10_000,
    },
  );
  if (result.error) throw result.error;
  const mode =
    result.status === 0
      ? "enabled"
      : result.status === policy.disabledExitCode
        ? "disabled"
        : null;
  if (!mode) throw new Error("HR_BRIDGE_PREFLIGHT_FAILED");
  return mode;
}

function bridgePm2ContractOptions(descriptor, fallbackReleaseId, releaseTools) {
  const selected = descriptor ?? {
    id: fallbackReleaseId,
    mode: "disabled",
  };
  const release = releaseTools.validateRelease(PROJECT_ROOT, selected.id);
  return {
    release: { ...release, mode: selected.mode },
    policy: releaseTools.loadReleasePolicy(PROJECT_ROOT, selected.id),
    projectRoot: PROJECT_ROOT,
    pm2Home: path.resolve(
      process.env.PM2_HOME || path.join(process.env.HOME, ".pm2"),
    ),
  };
}

function verifySavedDump(
  descriptor,
  fallbackReleaseId,
  releaseTools,
  pm2Contract,
) {
  const pm2Home = path.resolve(
    process.env.PM2_HOME || path.join(process.env.HOME, ".pm2"),
  );
  const dumpPath = path.join(pm2Home, "dump.pm2");
  const stat = fs.lstatSync(dumpPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
    throw new Error("PM2_DUMP_INVALID");
  }
  const rows = JSON.parse(fs.readFileSync(dumpPath, "utf8"));
  if (!Array.isArray(rows)) throw new Error("PM2_DUMP_INVALID");
  pm2Contract.assertDumpBridgePm2Rows(
    rows,
    bridgePm2ContractOptions(descriptor, fallbackReleaseId, releaseTools),
  );
}

function makeActivationOperations(
  fallbackReleaseId,
  releaseTools,
  pm2Contract,
  protectedReleaseIds = [],
) {
  let lastVerified = null;
  const verify = (descriptor) => {
    const releaseId = descriptor?.id ?? fallbackReleaseId;
    releaseTools.validateRelease(PROJECT_ROOT, releaseId);
    const args = [
      "scripts/verify-hr-bridge-runtime.mjs",
      "--release-id",
      releaseId,
    ];
    if (!descriptor || descriptor.mode === "disabled") {
      args.push("--expect-disabled");
    }
    run(process.execPath, args, {
      timeoutMs:
        releaseTools.loadReleasePolicy(PROJECT_ROOT, releaseId)
          .runtimeGateTimeoutMs + 15_000,
    });
    lastVerified = descriptor;
  };
  return {
    stop() {
      const ids = [
        fallbackReleaseId,
        lastVerified?.id,
        ...protectedReleaseIds,
      ].filter(Boolean);
      const policies = ids.map((id) =>
        releaseTools.loadReleasePolicy(PROJECT_ROOT, id),
      );
      const longest = policies.reduce(
        (selected, candidate) =>
          candidate.pm2KillTimeoutMs > selected.pm2KillTimeoutMs
            ? candidate
            : selected,
        policies[0],
      );
      stopBridge(longest);
    },
    start(descriptor) {
      const release = releaseTools.validateRelease(PROJECT_ROOT, descriptor.id);
      assertInventoryRestartTarget(release.bootstrapPath);
      const policy = releaseTools.loadReleasePolicy(
        PROJECT_ROOT,
        descriptor.id,
      );
      run(
        "pm2",
        ["start", release.pm2ConfigPath, "--only", BRIDGE_PROCESS_NAME],
        {
          timeoutMs: policy.pm2ListenTimeoutMs + 15_000,
          env: controlSubprocessEnvironment(),
        },
      );
    },
    verify,
    save() {
      run("pm2", ["save"], { timeoutMs: 30_000 });
      const pm2Home = path.resolve(
        process.env.PM2_HOME || path.join(process.env.HOME, ".pm2"),
      );
      const dumpPath = path.join(pm2Home, "dump.pm2");
      const dumpFd = fs.openSync(dumpPath, "r");
      try {
        fs.fsyncSync(dumpFd);
      } finally {
        fs.closeSync(dumpFd);
      }
      if (process.platform === "linux") {
        const homeFd = fs.openSync(pm2Home, "r");
        try {
          fs.fsyncSync(homeFd);
        } finally {
          fs.closeSync(homeFd);
        }
      }
      verify(lastVerified);
      verifySavedDump(
        lastVerified,
        fallbackReleaseId,
        releaseTools,
        pm2Contract,
      );
    },
  };
}

const ALLOWED_DEPLOY_CHECK_CONCLUSIONS = new Set([
  "success",
  "neutral",
  "skipped",
]);

const IGNORED_DEPLOY_DIAGNOSTIC_CHECKS = new Set([
  "diagnose",
  "CI Failure Diagnostics",
]);

const REQUIRED_DEPLOY_CHECKS = ["check-test-build", "audit"];

function parseDeployTimestampMs(raw) {
  if (!raw) return null;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function shouldReplaceDeployCheckRun(existing, candidate) {
  const existingStartedMs = parseDeployTimestampMs(existing?.startedAt);
  const candidateStartedMs = parseDeployTimestampMs(candidate?.startedAt);
  if (
    existingStartedMs !== null &&
    candidateStartedMs !== null &&
    existingStartedMs !== candidateStartedMs
  ) {
    return candidateStartedMs > existingStartedMs;
  }
  if (
    existing.id !== null &&
    candidate.id !== null &&
    existing.id !== candidate.id
  ) {
    return candidate.id > existing.id;
  }
  if (candidateStartedMs !== null && existingStartedMs === null) {
    return true;
  }
  if (existingStartedMs !== null && candidateStartedMs === null) {
    return false;
  }
  const existingCompletedMs = parseDeployTimestampMs(existing?.completedAt);
  const candidateCompletedMs = parseDeployTimestampMs(candidate?.completedAt);
  if (
    existingCompletedMs !== null &&
    candidateCompletedMs !== null &&
    existingCompletedMs !== candidateCompletedMs
  ) {
    return candidateCompletedMs > existingCompletedMs;
  }
  if (candidateCompletedMs !== null && existingCompletedMs === null) {
    return true;
  }
  if (existingCompletedMs !== null && candidateCompletedMs === null) {
    return false;
  }
  const existingPending = existing.status !== "completed";
  const candidatePending = candidate.status !== "completed";
  if (existingPending !== candidatePending) {
    return candidatePending;
  }
  return true;
}

export function evaluateDeployCiCheckRuns(headCheckRuns) {
  const normalize = (runs) =>
    Array.isArray(runs)
      ? runs.map((r) => ({
          id:
            r?.id != null &&
            String(r.id).trim() !== "" &&
            Number.isFinite(Number(r.id))
              ? Number(r.id)
              : null,
          name: String(r?.name ?? "").trim(),
          appSlug: String(r?.app?.slug ?? r?.appSlug ?? "")
            .trim()
            .toLowerCase(),
          status: String(r?.status ?? "").toLowerCase(),
          conclusion: String(r?.conclusion ?? "").toLowerCase(),
          event: String(r?.event ?? r?.check_suite?.event ?? "")
            .trim()
            .toLowerCase(),
          headBranch: String(
            r?.head_branch ??
              r?.headBranch ??
              r?.check_suite?.head_branch ??
              "",
          ).trim(),
          workflowName: String(
            r?.workflow_name ?? r?.workflowName ?? "",
          ).trim(),
          hasCheckSuite:
            r?.check_suite != null && typeof r.check_suite === "object",
          hasPullRequests:
            (Array.isArray(r?.pull_requests) && r.pull_requests.length > 0) ||
            (Array.isArray(r?.check_suite?.pull_requests) &&
              r.check_suite.pull_requests.length > 0),
          completedAt: String(r?.completed_at ?? r?.completedAt ?? "").trim(),
          startedAt: String(
            r?.started_at ??
              r?.startedAt ??
              r?.created_at ??
              r?.createdAt ??
              "",
          ).trim(),
        }))
      : [];

  const head = normalize(headCheckRuns).filter(
    (r) =>
      Boolean(r.name) &&
      !IGNORED_DEPLOY_DIAGNOSTIC_CHECKS.has(r.name) &&
      !IGNORED_DEPLOY_DIAGNOSTIC_CHECKS.has(r.workflowName),
  );

  const isMainPushRun = (r) => {
    if (r.hasPullRequests) return false;
    const hasProvenanceMetadata = Boolean(
      r.hasCheckSuite || r.event || r.headBranch,
    );
    if (!hasProvenanceMetadata) return true;
    const validEvent = r.event === "push";
    const validBranch =
      r.headBranch === "main" || r.headBranch === "refs/heads/main";
    return validEvent && validBranch;
  };

  const NON_MAIN_DEPLOY_EVENTS = new Set([
    "pull_request",
    "pull_request_target",
    "merge_group",
    "dynamic",
  ]);
  const isExplicitNonMainOrPrRun = (r) => {
    if (r.hasPullRequests) return true;
    if (NON_MAIN_DEPLOY_EVENTS.has(r.event)) return true;
    if (
      r.headBranch &&
      r.headBranch !== "main" &&
      r.headBranch !== "refs/heads/main"
    ) {
      return true;
    }
    return false;
  };

  // فحوص main المؤكّدة وحدها تُشبِع الفحوص المطلوبة (audit و check-test-build)،
  // بينما الفحوص الخارجية غير المربوطة بـ Actions (مثل GitGuardian عبر check_suite بلا
  // provenance من /actions/runs) لا تُشبِع الفحوص المطلوبة لكنها تحجب النشر إن فشلت أو عُلِّقت.
  const eligibleMainPushRuns = head.filter(isMainPushRun);
  const extraBlockingRuns = head.filter(
    (r) => !isMainPushRun(r) && !isExplicitNonMainOrPrRun(r),
  );

  const dedupedMainPushByName = new Map();
  for (const run of eligibleMainPushRuns) {
    const existing = dedupedMainPushByName.get(run.name);
    if (!existing || shouldReplaceDeployCheckRun(existing, run)) {
      dedupedMainPushByName.set(run.name, run);
    }
  }

  const dedupedExtraBlockingByKey = new Map();
  for (const run of extraBlockingRuns) {
    const key = `${run.appSlug}::${run.name}`;
    const existing = dedupedExtraBlockingByKey.get(key);
    if (!existing || shouldReplaceDeployCheckRun(existing, run)) {
      dedupedExtraBlockingByKey.set(key, run);
    }
  }

  const latestBlockingRuns = [
    ...dedupedMainPushByName.values(),
    ...dedupedExtraBlockingByKey.values(),
  ];

  const failedOnHead = latestBlockingRuns.filter(
    (r) =>
      r.status === "completed" &&
      !ALLOWED_DEPLOY_CHECK_CONCLUSIONS.has(r.conclusion),
  );
  if (failedOnHead.length > 0) {
    return {
      ok: false,
      code: "DEPLOY_CI_FAILED_ON_HEAD",
      failedChecks: [...new Set(failedOnHead.map((r) => r.name))],
    };
  }

  const pendingOnHead = latestBlockingRuns.filter(
    (r) => r.status !== "completed",
  );
  if (pendingOnHead.length > 0) {
    return {
      ok: false,
      code: "DEPLOY_CI_NOT_GREEN",
    };
  }

  if (eligibleMainPushRuns.length === 0) {
    return {
      ok: false,
      code: "DEPLOY_CI_NOT_GREEN",
    };
  }

  const allRequiredGreen = REQUIRED_DEPLOY_CHECKS.every((reqName) => {
    const match = dedupedMainPushByName.get(reqName);
    return Boolean(
      match && match.status === "completed" && match.conclusion === "success",
    );
  });

  if (allRequiredGreen) {
    return { ok: true, code: "OK", source: "head" };
  }

  return {
    ok: false,
    code: "DEPLOY_CI_NOT_GREEN",
  };
}

async function fetchWorkflowRunsBySha(sha, headers, fetchImpl = fetch) {
  const workflowRuns = [];
  const suiteMap = new Map();
  let page = 1;
  while (page <= 5) {
    const response = await fetchImpl(
      `https://api.github.com/repos/ahrrfy/business_management_system/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100&page=${page}`,
      {
        headers,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `DEPLOY_CI_WORKFLOW_RUNS_FETCH_FAILED:${response.status}`,
      );
    }
    const payload = await response.json();
    const batch = Array.isArray(payload?.workflow_runs)
      ? payload.workflow_runs
      : [];
    for (const wfRun of batch) {
      workflowRuns.push(wfRun);
      if (wfRun?.check_suite_id != null) {
        suiteMap.set(Number(wfRun.check_suite_id), {
          event: String(wfRun.event ?? "").trim(),
          head_branch: String(wfRun.head_branch ?? "").trim(),
          workflow_name: String(wfRun.name ?? "").trim(),
        });
      }
    }
    const totalCount = Number(payload?.total_count ?? workflowRuns.length);
    if (batch.length < 100 || workflowRuns.length >= totalCount) {
      break;
    }
    page += 1;
  }
  return { workflowRuns, suiteMap };
}

async function fetchWorkflowRunJobsFallback(
  sha,
  workflowRuns,
  headers,
  fetchImpl = fetch,
) {
  const collected = [];
  for (const wfRun of workflowRuns) {
    const runId = wfRun?.id;
    if (runId == null || String(wfRun?.event ?? "").trim() === "dynamic") {
      continue;
    }
    let page = 1;
    while (page <= 5) {
      const response = await fetchImpl(
        `https://api.github.com/repos/ahrrfy/business_management_system/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100&page=${page}`,
        {
          headers,
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!response.ok) {
        throw new Error(`DEPLOY_CI_JOBS_FETCH_FAILED:${response.status}`);
      }
      const payload = await response.json();
      const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
      for (const job of jobs) {
        collected.push({
          id: job?.id,
          name: job?.name,
          status: job?.status,
          conclusion: job?.conclusion ?? null,
          head_sha: job?.head_sha ?? wfRun?.head_sha ?? sha,
          started_at: job?.started_at ?? null,
          completed_at: job?.completed_at ?? null,
          check_suite:
            wfRun?.check_suite_id != null
              ? {
                  id: Number(wfRun.check_suite_id),
                  event: String(wfRun.event ?? "").trim(),
                  head_branch: String(wfRun.head_branch ?? "").trim(),
                }
              : undefined,
          event: String(wfRun.event ?? "").trim(),
          head_branch: String(wfRun.head_branch ?? "").trim(),
          workflow_name: String(wfRun.name ?? "").trim(),
        });
      }
      const totalCount = Number(payload?.total_count ?? jobs.length);
      if (jobs.length < 100 || page * 100 >= totalCount) {
        break;
      }
      page += 1;
    }
  }
  return collected;
}

export async function fetchCommitCheckRuns(
  sha,
  { env = process.env, fetchImpl = fetch } = {},
) {
  const token = String(env?.GITHUB_TOKEN || env?.GH_TOKEN || "").trim();
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "alroya-erp-safe-deploy-gate",
    ...(token
      ? {
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        }
      : {}),
  };
  const { workflowRuns, suiteMap } = await fetchWorkflowRunsBySha(
    sha,
    headers,
    fetchImpl,
  );
  const allRuns = [];
  let checkRunsForbidden = false;
  let page = 1;
  while (page <= 10) {
    const response = await fetchImpl(
      `https://api.github.com/repos/ahrrfy/business_management_system/commits/${encodeURIComponent(sha)}/check-runs?per_page=100&page=${page}`,
      {
        headers,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (response.status === 403 && page === 1 && token) {
      checkRunsForbidden = true;
      break;
    }
    if (!response.ok) {
      throw new Error(`DEPLOY_CI_STATUS_FETCH_FAILED:${response.status}`);
    }
    const payload = await response.json();
    const runs = Array.isArray(payload?.check_runs)
      ? payload.check_runs
      : [];
    allRuns.push(...runs);
    const totalCount = Number(payload?.total_count ?? allRuns.length);
    if (runs.length < 100 || allRuns.length >= totalCount) {
      break;
    }
    page += 1;
  }

  if (checkRunsForbidden) {
    return fetchWorkflowRunJobsFallback(sha, workflowRuns, headers, fetchImpl);
  }

  return allRuns.map((run) => {
    const suiteId = Number(run?.check_suite?.id ?? NaN);
    const suiteMeta = Number.isFinite(suiteId) ? suiteMap.get(suiteId) : null;
    return {
      ...run,
      event: run?.event ?? run?.check_suite?.event ?? suiteMeta?.event ?? "",
      head_branch:
        run?.head_branch ??
        run?.check_suite?.head_branch ??
        suiteMeta?.head_branch ??
        "",
      workflow_name: run?.workflow_name ?? suiteMeta?.workflow_name ?? "",
    };
  });
}

export async function assertRemoteCiGreenForDeploy(
  expectedHead,
  { env = process.env, fetchRuns = fetchCommitCheckRuns } = {},
) {
  if (env?.SKIP_DEPLOY_CI_GATE === "1") {
    console.warn(
      "⚠️ تم تجاوز بوابة فحص CI عن بُعد بطلب صريح (SKIP_DEPLOY_CI_GATE=1).",
    );
    return { ok: true, code: "SKIPPED" };
  }
  const headRuns = await fetchRuns(expectedHead, { env });
  const verdict = evaluateDeployCiCheckRuns(headRuns);
  if (!verdict.ok) {
    throw codedError(verdict.code, new Error(verdict.code));
  }
  console.log(`   بوابة CI خضراء (${expectedHead.slice(0, 9)}).`);
  return verdict;
}

function step(label, action) {
  console.log(`\n▶ ${label}…`);
  return action();
}

export function hasReleasedInventoryBridgeBaseline(journalFile = inventoryJournalFile()) {
  const journal = assertInventoryPrePullReconciliationAllowed(journalFile);
  return journal?.phase === "RELEASED" && journal.bridgeBaseline !== undefined;
}

export function settleReleasedInventoryBridgeBaseline(
  releaseTools,
  { projectRoot = PROJECT_ROOT, journalFile = inventoryJournalFile() } = {},
) {
  const journal = assertInventoryPrePullReconciliationAllowed(journalFile);
  const state = releaseTools.readState(projectRoot);
  if (journal?.phase !== "RELEASED" || journal.bridgeBaseline === undefined) return state.current;
  const proof = journal.bridgeBaseline;
  if (!proof || !Object.hasOwn(proof, "prior") || !Object.hasOwn(proof, "candidateSourceCommit")) {
    throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
  }
  const candidate = releaseTools.normalizeDescriptor(proof.candidate);
  const prior = proof.prior === null ? null : releaseTools.normalizeDescriptor(proof.prior);
  const matches = (left, right) => left?.id === right?.id && left?.mode === right?.mode;
  if (state.pending || (!matches(state.current, prior) && !matches(state.current, candidate))) {
    throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
  }
  const verify = (descriptor, artifacts) => {
    if (!Array.isArray(artifacts)) throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
    const bridges = artifacts.filter(artifact => artifact.name === BRIDGE_PROCESS_NAME);
    if (bridges.length !== (descriptor?.mode === "enabled" ? 1 : 0)) {
      throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
    }
    if (!descriptor) return null;
    const release = releaseTools.validateRelease(projectRoot, descriptor.id);
    const bridge = bridges[0];
    if (release.id !== descriptor.id || release.mode !== descriptor.mode || (bridge && (
      bridge.instances !== 1 || release.bootstrapPath !== bridge.script || release.artifactPath !== bridge.bundle ||
      hashFile(release.bootstrapPath) !== bridge.scriptHash || hashFile(release.artifactPath) !== bridge.hash
    ))) throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
    return release;
  };
  const release = verify(candidate, activeInventoryManifest(journal).artifacts);
  verify(prior, journal.priorArtifacts);
  // Content-addressed releases may be reused across web commits. Bind the
  // prepared release's own source commit, rather than guessing it from latest.
  if (release.sourceCommit !== proof.candidateSourceCommit) {
    throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
  }
  releaseTools.commitInventoryBaseline(projectRoot, candidate, prior);
  return candidate;
}

export function reconcileCommittedBridge(
  descriptor,
  releaseTools,
  pm2Contract,
  { journalFile = inventoryJournalFile(), createOperations = makeActivationOperations } = {},
) {
  const active = activeInventoryManifest(
    assertInventoryPrePullReconciliationAllowed(journalFile),
  );
  if (active) {
    const bridge = active.artifacts.find(artifact => artifact.name === BRIDGE_PROCESS_NAME);
    if (
      (descriptor?.mode === "enabled") !== Boolean(bridge) ||
      (descriptor && (!/^[a-f0-9]{64}$/.test(descriptor.id || "") ||
        !["enabled", "disabled"].includes(descriptor.mode)))
    ) throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
    if (bridge) {
      const release = releaseTools.validateRelease(PROJECT_ROOT, descriptor.id);
      if (
        release.id !== descriptor.id || release.mode !== "enabled" || bridge.instances !== 1 ||
        path.resolve(release.bootstrapPath) !== path.resolve(bridge.script) ||
        path.resolve(release.artifactPath) !== path.resolve(bridge.bundle) ||
        hashFile(release.bootstrapPath) !== bridge.scriptHash ||
        hashFile(release.artifactPath) !== bridge.hash
      ) throw codedError("INVENTORY_BRIDGE_RECONCILIATION_MISMATCH");
    }
  }
  if (!descriptor) return;
  const operations = createOperations(
    descriptor.id,
    releaseTools,
    pm2Contract,
    [descriptor.id],
  );
  const exactLiveShape = pm2Contract.auditLiveBridgePm2Rows(
    pm2Rows(),
    bridgePm2ContractOptions(descriptor, descriptor.id, releaseTools),
  ).ok;
  if (!exactLiveShape) {
    operations.stop();
    if (descriptor.mode === "enabled") operations.start(descriptor);
    operations.verify(descriptor);
  } else {
    try {
      operations.verify(descriptor);
    } catch {
      operations.stop();
      if (descriptor.mode === "enabled") operations.start(descriptor);
      operations.verify(descriptor);
    }
  }
  operations.save();
}

async function deploy(expectedHead, { forwardRecovery = null } = {}) {
  assertInstalledLegacyWebTopology();
  // Import repository release helpers only after synchronization/re-exec.
  const { prepareStorefrontRelease, activateStorefrontRelease, pruneStorefrontReleases } = await import("./storefront-release.mjs");
  const [
    { default: policy },
    releaseModule,
    activationModule,
    pm2ContractModule,
  ] = await Promise.all([
    import("./hr-bridge-runtime-policy.cjs"),
    import("./hr-bridge-release.cjs"),
    import("./hr-bridge-activation.cjs"),
    import("./hr-bridge-pm2-contract.cjs"),
  ]);
  const releaseTools = releaseModule.default;
  const activation = activationModule.default;
  const pm2Contract = pm2ContractModule.default;
  assertPm2Version(policy.pm2Version);
  step("0/12 مطابقة عقد Nginx الحي مع المستودع", () => {
    try {
      run(process.execPath, ["scripts/nginx-contract.mjs", "--live"], {
        timeoutMs: 30_000,
      });
    } catch (error) {
      throw codedError("NGINX_LIVE_CONTRACT_DRIFT", error);
    }
  });
  await step("0.5/12 التحقق من اخضرار بوابة CI والأمان على GitHub", () =>
    assertRemoteCiGreenForDeploy(expectedHead),
  );
  step("0.6/12 التحقق من تطابق حارس إقلاع PM2 مع المستودع", () =>
    assertBootInterlock({ projectRoot: PROJECT_ROOT }),
  );
  const releaseLock = releaseTools.acquireDeploymentLock(PROJECT_ROOT);
  try {
    if (!forwardRecovery) settleReleasedInventoryBridgeBaseline(releaseTools);
    const initialState = releaseTools.readState(PROJECT_ROOT);
    if (initialState.pending) {
      if (forwardRecovery) throw codedError("FRACTIONAL_FORWARD_RECOVERY_BRIDGE_STATE_PENDING");
      step("استعادة آخر إصدار ملتزم بعد نشر منقطع", () => {
        const operations = makeActivationOperations(
          initialState.pending.candidate.id,
          releaseTools,
          pm2Contract,
          [initialState.pending.prior?.id].filter(Boolean),
        );
        activation.recoverInterruptedActivation(
          PROJECT_ROOT,
          operations,
          releaseTools,
        );
      });
    }
    const settledState = releaseTools.readState(PROJECT_ROOT);
    if (settledState.current && !forwardRecovery) {
      reconcileCommittedBridge(settledState.current, releaseTools, pm2Contract);
    }
    step("1/12 تثبيت الاعتماديات المقفلة", () =>
      run("pnpm", ["install", "--frozen-lockfile"], {
        timeoutMs: 5 * 60_000,
      }),
    );
    const { executeInventoryDeployment } = await import("./lib/inventory-activation-host.mjs");
    const { resolveDbTarget, withLocalPublicKeyRetrievalUrl } = await import("./lib/db-target.mjs");
    const dotenvModule = await import("dotenv");
    const parsedDeploymentEnvironment = readDeploymentEnvironmentFile(
      dotenvModule.config,
    );
    const pinnedDeploymentTarget = await resolveDbTarget(parsedDeploymentEnvironment.DATABASE_URL, { adapter: "native" });
    if (forwardRecovery) assertForwardSchemaRecovery(forwardRecovery, { database: pinnedDeploymentTarget.db, serverUuid: pinnedDeploymentTarget.serverUuid });
    const mysql = await import("mysql2/promise");
    const inspectFractionalSchema = async () => {
      const connection = await mysql.createConnection(
        withLocalPublicKeyRetrievalUrl(parsedDeploymentEnvironment.DATABASE_URL),
      );
      try { return await readFractionalInventorySchema(connection, PROJECT_ROOT, pinnedDeploymentTarget.db); }
      finally { await connection.end(); }
    };
    const requiresSchemaCutover = (await inspectFractionalSchema()).pending || Boolean(forwardRecovery);
    process.env.DB_TARGET_EXPECTED_UUID = pinnedDeploymentTarget.serverUuid;
    const deploymentEnvironment = normalizeBridgeDeploymentEnvironment(
      policy,
      parsedDeploymentEnvironment,
    );
    const webHealthEnvironment = normalizeWebHealthEnvironment(
      parsedDeploymentEnvironment,
    );
    const viteBuildEnvironment = normalizeViteBuildEnvironment(
      parsedDeploymentEnvironment,
    );
    let webArtifact = null;
    let webCandidate = null;
    let storefrontRelease = null;
    let candidate = null;
    let committed = null;
    let smokeStarted = false;
    let webSwapped = false;
    let inventoryStarted = false;
    try {
      step("2/12 بناء مرشح الويب المعزول ثم حفظ الإصدار السابق", () => {
        webCandidate = prepareWebCandidate(PROJECT_ROOT, {
          expectedSha: expectedHead,
          viteBuildEnvironment,
        });
        storefrontRelease = prepareStorefrontRelease(PROJECT_ROOT, path.join(webCandidate.distPath, "storefront"));
        webArtifact = snapshotWebArtifact(PROJECT_ROOT, {
          id: `web-${Date.now()}-${expectedHead.slice(0, 12)}`,
        });
        pruneWebArtifactSnapshots(PROJECT_ROOT, {
          keepRecent: WEB_ARTIFACT_RETENTION,
          protectedIds: [webArtifact.id, ...retainedForwardRecoveryWebIds(PROJECT_ROOT, forwardRecovery)],
        });
        run(
          process.execPath,
          [
            path.join(
              webCandidate.sourceRoot,
              "scripts/verify-nginx-abuse-controls.mjs",
            ),
          ],
          {
            timeoutMs: 30_000,
          },
        );
      });
      const repository = assertRepository(expectedHead);
      if (repository.head !== repository.remote) {
        throw new Error("DEPLOY_HEAD_NOT_ORIGIN_MAIN");
      }
      const candidateRelease = releaseTools.prepareRelease(PROJECT_ROOT, {
        sourceCommit: expectedHead,
        deploymentEnvironment,
        sourceRoot: webCandidate.sourceRoot,
      });
      const provisional = { id: candidateRelease.id, mode: "enabled" };
      const beforeMode = step("3/12 فحص المرشح قبل لمس قاعدة البيانات", () =>
        runPreflight(provisional, releaseTools),
      );

      const prepareDatabase = async () => {
      step("4/12 تجهيز عميل النسخ ثم إنشاء نسخة احتياطية", () => {
        run(process.execPath, ["scripts/provision-backup-client.mjs", "--pull"]);
        run("pnpm", ["db:backup"]);
      });
      step("5/12 تطبيق الهجرات الآمنة وإصلاح الاستقبال والتوصيل", () => {
        run("pnpm", ["db:migrate:safe"]);
        run("node", [
          "scripts/ci-apply-extra-migrations.mjs",
          "--only=drizzle/migrations/0178_repair_reception_schema_drift.sql",
        ]);
      });
      step("6/12 التحقق من مخطط قاعدة البيانات", () =>
        run("pnpm", ["db:verify"], { timeoutMs: 5 * 60_000 }),
      );

      const afterMode = step("7/12 فحص المرشح بعد الهجرات", () =>
        runPreflight(provisional, releaseTools),
      );
      if (beforeMode !== afterMode) {
        throw new Error("HR_BRIDGE_MODE_CHANGED_DURING_DEPLOY");
      }
      if ((await inspectFractionalSchema()).pending) throw codedError("FRACTIONAL_SCHEMA_CUTOVER_INCOMPLETE");
      };
      candidate = { id: candidateRelease.id, mode: beforeMode };
      committed = releaseTools.readState(PROJECT_ROOT).current;
      if (!requiresSchemaCutover) {
      await prepareDatabase();
      await step(
        "8/12 إثبات صلاحية إصداري الرجوع مع المخطط الجديد",
        async () => {
          await verifyRollbackWebArtifactCompatibility(
            webArtifact,
            webHealthEnvironment,
          );
          if (!committed) return;
          const rollbackMode = runPreflight(committed, releaseTools);
          if (rollbackMode !== committed.mode) {
            throw new Error("HR_BRIDGE_ROLLBACK_MODE_DRIFT");
          }
        },
      );
      } else {
        console.log("FRACTIONAL_SCHEMA_CUTOVER_DEFERRED_UNTIL_QUIESCENT:FORWARD_ONLY");
      }

      await step("9/12 تفعيل المخزون تحت حاجز العمليات والإقلاع", async () => {
        const require = createRequire(import.meta.url);
        const app = require(path.join(PROJECT_ROOT, "ecosystem.config.cjs")).apps.find(a => a.name === "erp-server");
        const count = Number(app.instances);
        if (!Number.isSafeInteger(count) || count < 1 || count > 32) throw codedError("INVENTORY_WEB_INSTANCE_COUNT_UNSUPPORTED");
        const bundle = path.join(webArtifact.candidatePath, "index.js");
        const bundleHash = hashFile(path.join(webCandidate.distPath, "index.js"));
        const artifacts = [{ name: "erp-server", script: bundle, bundle, hash: bundleHash, scriptHash: bundleHash, instances: count }];
        const priorJournal = readActivationJournal(inventoryJournalFile());
        const priorActive = forwardRecovery ? forwardRecovery.priorActive : activeInventoryManifest(priorJournal);
        const priorArtifacts = forwardRecovery ? forwardRecovery.priorArtifacts : priorActive ? [...priorActive.artifacts] : [{ name: "erp-server", script: path.join(PROJECT_ROOT, ".runtime/web-current/index.js"), bundle: path.join(webArtifact.previousPath, "index.js"), hash: hashFile(path.join(webArtifact.previousPath, "index.js")), scriptHash: hashFile(path.join(webArtifact.previousPath, "index.js")), instances: pm2Rows().filter(r => r.name === "erp-server").length }];
        const bridge = releaseTools.validateRelease(PROJECT_ROOT, candidate.id);
        if (candidate.mode === "enabled") artifacts.push({ name: BRIDGE_PROCESS_NAME, script: bridge.bootstrapPath, bundle: bridge.artifactPath, hash: hashFile(bridge.artifactPath), scriptHash: hashFile(bridge.bootstrapPath), instances: 1 });
        if (committed?.mode === "enabled" && !priorActive && !forwardRecovery) {
          const previousBridge = releaseTools.validateRelease(PROJECT_ROOT, committed.id);
          priorArtifacts.push({ name: BRIDGE_PROCESS_NAME, script: previousBridge.bootstrapPath, bundle: previousBridge.artifactPath, hash: hashFile(previousBridge.artifactPath), scriptHash: hashFile(previousBridge.bootstrapPath), instances: 1 });
        }
        inventoryStarted = true;
        await executeInventoryDeployment({
          projectRoot: PROJECT_ROOT,
          pm2Home: path.dirname(inventoryJournalFile()),
          environment: normalizeInventoryControlEnvironment(parsedDeploymentEnvironment),
          commit: expectedHead,
          expectedServerUuid: pinnedDeploymentTarget.serverUuid,
          artifacts,
          priorArtifacts,
          schemaTransition: requiresSchemaCutover ? { id: FRACTIONAL_SCHEMA_TRANSITION, rollbackPolicy: "FORWARD_ONLY", started: Boolean(forwardRecovery) } : undefined,
          forwardRecoveryActivationId: forwardRecovery?.id,
          prepareSchema: requiresSchemaCutover ? async () => {
            if (forwardRecovery) archiveInterruptedWebActivationForForwardRecovery(PROJECT_ROOT, forwardRecovery);
            await prepareDatabase();
          } : undefined,
          bridgeBaseline: { candidate, prior: committed, candidateSourceCommit: bridge.sourceCommit },
          candidateWebApp: { ...app, script: bundle, cwd: PROJECT_ROOT, instances: count, filter_env: [...app.filter_env, "ERP_INVENTORY_CONTROL_DATABASE_URL", "ERP_INVENTORY_CONTROL_USE_BACKUP_CREDENTIALS"], env: { ...app.env, ERP_INVENTORY_CONTROL_DATABASE_URL: "", ERP_INVENTORY_CONTROL_USE_BACKUP_CREDENTIALS: "", DATABASE_URL: parsedDeploymentEnvironment.DATABASE_URL } },
          bridgeConfigPath: candidate.mode === "enabled" ? bridge.pm2ConfigPath : null,
          installCandidate: async () => {
            try { installWebCandidate(webArtifact, webCandidate); }
            finally { webSwapped = isWebCandidateActive(webArtifact); }
          },
          restoreArtifact: async () => {
            restoreInventoryWebArtifact(webArtifact, priorJournal);
          },
        });
        settleReleasedInventoryBridgeBaseline(releaseTools);
        commitWebArtifact(webArtifact);
        verifyInternalWebHealth(webHealthEnvironment);
      });

      smokeStarted = true;
      step("10/12 فحص المتجر خارجياً عبر المضيفين", () => {
        // The inventory fence has released and new workers are healthy. Until
        // now the public origin keeps its prior complete frontend. A backend
        // or administrative-only change leaves this content pointer untouched.
        const frontend = activateStorefrontRelease(PROJECT_ROOT, storefrontRelease.fingerprint);
        console.log(`STOREFRONT_RELEASE ${frontend.fingerprint} changed=${frontend.changed}`);
        run(
          process.execPath,
          ["scripts/verify-nginx-storefront-readiness.mjs"],
          {
            timeoutMs: 5 * 60_000,
          },
        );
        commitWebArtifact(webArtifact);
        try { pruneStorefrontReleases(PROJECT_ROOT); }
        catch { console.warn("STOREFRONT_RELEASE_RETENTION_DEFERRED"); }
      });
    } catch (candidateError) {
      // The fence alone owns rollback/invalidation. After RELEASED, business
      // writes may exist: a later smoke failure must never revive old binaries.
      if (inventoryStarted) throw candidateError;
      const activationPending =
        webArtifact && hasPendingWebActivation(webArtifact.projectRoot);
      if (!webArtifact || (!webSwapped && !activationPending)) {
        throw candidateError;
      }
      try {
        step("رجوع آمن إلى إصدار الويب السابق والتحقق الداخلي", () =>
          rollbackWebArtifact(webArtifact, {
            reload: reloadWebProcess,
            health: () => verifyInternalWebHealth(webHealthEnvironment),
          }),
        );
        try {
          pruneWebArtifactSnapshots(PROJECT_ROOT, {
            keepRecent: WEB_ARTIFACT_RETENTION,
            protectedIds: [webArtifact.id],
          });
        } catch {
          console.warn("WEB_ARTIFACT_RETENTION_DEFERRED");
        }
      } catch (rollbackError) {
        throw codedError(
          "WEB_CANDIDATE_FAILED_ROLLBACK_FAILED",
          new AggregateError([candidateError, rollbackError]),
        );
      }
      throw codedError(
        smokeStarted
          ? "WEB_STOREFRONT_SMOKE_FAILED_ROLLBACK_OK"
          : "WEB_CANDIDATE_FAILED_ROLLBACK_OK",
        candidateError,
      );
    } finally {
      if (webCandidate) {
        try {
          cleanupWebCandidate(webCandidate);
        } catch {
          console.warn("WEB_CANDIDATE_CLEANUP_DEFERRED");
        }
      }
    }

    // ٣/٩/٢٦ — إعادةُ ختم بصمات طلبات التحكّم المعلَّقة بعد إصلاح `idempotencyHash`
    // (الصفوفُ المختومة قبل الإصلاح لا يمكن اعتمادُها أبداً). تُنفَّذ **بعد** تبديل العمال
    // (مراجعة Codex على #956، P2): لو سبقت التبديل لكتب عاملٌ قديم صفّاً بالبصمة القديمة بعد
    // المسح فبقي عالقاً. تعمل مرّةً واحدة لكلّ قاعدة (علامة إتمام في idempotencyKeys — P1)
    // فلا تُعيد توقيع أيّ تعارضٍ مستقبليّ، وخارج كتلة التراجع عمداً: فشلُها لا يُرجع الويب
    // القديم (وهو الذي كان يعطّل الاعتمادات) بل يُسقط النشر برسالةٍ صريحة، والإعادة يدوياً:
    //   pnpm repair:control-request-hashes -- --apply
    step("10b/12 إعادة ختم طلبات التحكّم المعلَّقة (مرّة واحدة)", () =>
      run("node", [
        "--import",
        "tsx",
        "scripts/repair-control-request-payload-hashes.ts",
        "--apply",
      ]),
    );

    step("11/12 تثبيت خط أساس الجسر المفعّل تحت الحاجز", () =>
      settleReleasedInventoryBridgeBaseline(releaseTools),
    );
    const retention = releaseTools.pruneBridgeReleasesAfterCommit(
      PROJECT_ROOT,
      { committedCandidateId: candidate.id, keepRecent: 2 },
    );
    if (retention.failed > 0) {
      console.warn("HR_BRIDGE_RELEASE_RETENTION_DEFERRED");
    }
    try {
      pruneWebArtifactSnapshots(PROJECT_ROOT, {
        keepRecent: WEB_ARTIFACT_RETENTION,
        protectedIds: [webArtifact.id],
      });
    } catch {
      console.warn("WEB_ARTIFACT_RETENTION_DEFERRED");
    }
  } finally {
    releaseLock();
  }
}

async function recoverBeforePull() {
  assertInventoryPrePullReconciliationAllowed(inventoryJournalFile());
  const [
    { default: policy },
    releaseModule,
    activationModule,
    pm2ContractModule,
  ] = await Promise.all([
    import("./hr-bridge-runtime-policy.cjs"),
    import("./hr-bridge-release.cjs"),
    import("./hr-bridge-activation.cjs"),
    import("./hr-bridge-pm2-contract.cjs"),
  ]);
  const releaseTools = releaseModule.default;
  const activation = activationModule.default;
  const pm2Contract = pm2ContractModule.default;
  assertPm2Version(policy.pm2Version);
  const unlock = releaseTools.acquireDeploymentLock(PROJECT_ROOT);
  try {
    settleReleasedInventoryBridgeBaseline(releaseTools);
    const state = releaseTools.readState(PROJECT_ROOT);
    if (state.pending) {
      assertInventoryPrePullReconciliationAllowed(inventoryJournalFile(), {
        hasPendingBridgeRecovery: true,
      });
      const operations = makeActivationOperations(
        state.pending.candidate.id,
        releaseTools,
        pm2Contract,
        [state.pending.prior?.id].filter(Boolean),
      );
      activation.recoverInterruptedActivation(
        PROJECT_ROOT,
        operations,
        releaseTools,
      );
    }
    const settled = releaseTools.readState(PROJECT_ROOT);
    reconcileCommittedBridge(settled.current, releaseTools, pm2Contract);
  } finally {
    unlock();
  }
}

async function recoverPendingWebActivationBeforePull() {
  if (!hasPendingWebActivation(PROJECT_ROOT)) return;
  if (finalizeReleasedInventoryWebArtifact(PROJECT_ROOT)) return;
  const dotenvModule = await import("dotenv");
  const webHealthEnvironment = readWebHealthEnvironment(dotenvModule.config);
  recoverPendingWebActivation(PROJECT_ROOT, {
    reload: reloadWebProcess,
    health: () => verifyInternalWebHealth(webHealthEnvironment),
  });
}

function isPathInsideDirectory(root, target) {
  const rel = path.relative(root, target);
  return (
    rel !== "" &&
    !rel.startsWith(`..${path.sep}`) &&
    rel !== ".." &&
    !path.isAbsolute(rel)
  );
}

export async function recoverNonschemaActivation({
  projectRoot = PROJECT_ROOT,
  journalFile = inventoryJournalFile(),
  pm2Home = path.dirname(journalFile),
  procRoot = "/proc",
  uid = process.getuid?.(),
  platform = process.platform,
  installedHelperPath = "/usr/local/libexec/erp/pm2-systemd-start.mjs",
  forcePrereleaseRecovery = false,
  drainTimeoutMs = 45_000,
  execute = (file, args) =>
    execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    }),
  environment = null,
  createConnection = null,
  releaseTools: injectedReleaseTools = null,
  verifyWebHealth = null,
  verifyBridgeRuntime = null,
} = {}) {
  if (platform !== "linux" || !Number.isInteger(uid)) {
    throw codedError("DEPLOY_PLATFORM_UNSUPPORTED");
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedPm2Home = path.resolve(pm2Home);
  const journal = readActivationJournal(journalFile);
  if (!journal) {
    throw codedError("NON_SCHEMA_RECOVERY_JOURNAL_MISSING");
  }
  if (["RELEASED", "ROLLED_BACK"].includes(journal.phase)) {
    throw codedError(`NON_SCHEMA_RECOVERY_NOT_NEEDED:${journal.phase}`);
  }
  if (journal.schemaTransition?.started === true) {
    throw codedError("NON_SCHEMA_RECOVERY_REFUSED_SCHEMA_STARTED");
  }
  if (journal.phase === "PRE_RELEASE" && !forcePrereleaseRecovery) {
    throw codedError("NON_SCHEMA_RECOVERY_PRERELEASE_REQUIRES_FORCE");
  }
  if (![0, 1].includes(journal.initialReadyVersion)) {
    throw codedError("NON_SCHEMA_RECOVERY_JOURNAL_UNSUPPORTED");
  }
  if (journal.initialReadyVersion === 1) {
    activeInventoryManifest({
      ...journal,
      phase: "ROLLED_BACK",
      initialReadyVersion: 1,
      active: journal.priorActive,
    });
  } else {
    if (
      !Array.isArray(journal.priorArtifacts) ||
      !journal.priorArtifacts.some((a) => a.name === "erp-server")
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACTS_INVALID");
    }
    const seenNames = new Set();
    for (const a of journal.priorArtifacts) {
      if (
        !["erp-server", BRIDGE_PROCESS_NAME].includes(a.name) ||
        seenNames.has(a.name) ||
        !path.isAbsolute(a.script) ||
        !path.isAbsolute(a.bundle) ||
        !/^[a-f0-9]{64}$/.test(a.hash) ||
        !/^[a-f0-9]{64}$/.test(a.scriptHash) ||
        !Number.isSafeInteger(a.instances) ||
        a.instances < 1
      ) {
        throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACTS_INVALID");
      }
      seenNames.add(a.name);
    }
  }

  let parsedEnv = environment;
  if (!parsedEnv) {
    const dotenvModule = await import("dotenv");
    parsedEnv = readDeploymentEnvironmentFile(dotenvModule.config, resolvedRoot);
  }
  if (parsedEnv.CONTROL_DATABASE_URL) {
    throw codedError("INVENTORY_MULTI_DATABASE_CLASSIFICATION_REQUIRED");
  }
  const url =
    parsedEnv.ERP_INVENTORY_CONTROL_DATABASE_URL || parsedEnv.DATABASE_URL;
  if (!url) throw codedError("INVENTORY_DATABASE_UNCONFIGURED");
  const webHealthEnv = normalizeWebHealthEnvironment(parsedEnv);

  const [
    { parseDbTarget, withLocalPublicKeyRetrievalUrl },
    {
      buildAllowedUidProcesses,
      processInventory,
      readProcessIdentity,
      savePm2Dump,
      verifyUidProcessOwnership,
      withInventoryConnectionDeadline,
    },
    releaseModule,
  ] = await Promise.all([
    import("./lib/db-target.mjs"),
    import("./lib/inventory-activation-host.mjs"),
    injectedReleaseTools
      ? Promise.resolve({ default: injectedReleaseTools })
      : import("./hr-bridge-release.cjs"),
  ]);
  const releaseTools = releaseModule.default;
  const runtimeTarget = parseDbTarget(parsedEnv.DATABASE_URL);
  const controlTarget = parseDbTarget(url);
  if (
    runtimeTarget.host !== controlTarget.host ||
    runtimeTarget.port !== controlTarget.port ||
    runtimeTarget.db !== controlTarget.db
  ) {
    throw codedError("INVENTORY_RUNTIME_DATABASE_TARGET_MISMATCH");
  }

  const connect =
    createConnection ??
    (await import("mysql2/promise")).default.createConnection;
  const connection = withInventoryConnectionDeadline(
    await connect(createConnection ? url : withLocalPublicKeyRetrievalUrl(url)),
  );
  try {
    const [[target]] = await connection.query(
      "SELECT DATABASE() AS databaseName, @@server_uuid AS serverUuid",
    );
    if (
      target?.databaseName !== journal.database ||
      target?.serverUuid !== journal.serverUuid ||
      target?.databaseName !== runtimeTarget.db
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_DB_IDENTITY_MISMATCH");
    }
    const [[state]] = await connection.query(
      "SELECT readyVersion, activatedCommit FROM inventoryProjectionState WHERE id=1",
    );
    if (!state) {
      throw codedError("NON_SCHEMA_RECOVERY_PROJECTION_STATE_MISSING");
    }
    if (journal.initialReadyVersion === 1) {
      if (
        Number(state.readyVersion) !== 1 ||
        state.activatedCommit !== journal.priorActive.projectionCommit
      ) {
        throw codedError("NON_SCHEMA_RECOVERY_PROJECTION_STATE_MISMATCH");
      }
    } else if (Number(state.readyVersion) !== 0) {
      throw codedError("NON_SCHEMA_RECOVERY_PROJECTION_STATE_MISMATCH");
    }
  } finally {
    await connection.end().catch(() => {});
  }

  assertBootInterlock({
    projectRoot: resolvedRoot,
    installedHelperPath,
    execute,
  });

  const rows = () => {
    const parsed = JSON.parse(execute("pm2", ["jlist"]));
    if (!Array.isArray(parsed)) throw codedError("INVENTORY_PM2_LIST_INVALID");
    return parsed;
  };
  const currentIdentity = (pid) => readProcessIdentity(pid, procRoot);
  const initialInventory = processInventory(procRoot);
  const initialRows = rows();
  const erpRows = [];
  const erpIdentities = [];
  const allowPriorStop = ["PREPARED", "LOCKED", "FATAL"].includes(journal.phase);
  for (const row of initialRows) {
    const env = row.pm2_env ?? row;
    const name = row.name ?? env.name;
    const cwd = env.pm_cwd;
    const script = env.pm_exec_path;
    const ownsRoot =
      typeof cwd === "string" && path.resolve(cwd) === resolvedRoot;
    const scriptInside =
      typeof script === "string" &&
      script.length > 0 &&
      isPathInsideDirectory(resolvedRoot, path.resolve(script));
    if (name === "erp-provision-worker") {
      throw codedError("INVENTORY_PROVISIONING_CLASSIFICATION_REQUIRED");
    }
    if (name === "erp-server" || name === BRIDGE_PROCESS_NAME) {
      if (
        !ownsRoot ||
        !Number.isSafeInteger(row.pm_id ?? env.pm_id) ||
        !scriptInside
      ) {
        throw codedError("INVENTORY_PM2_OWNERSHIP_AMBIGUOUS");
      }
      const resolvedScript = path.resolve(script);
      const matchesCandidate = journal.artifacts.some(
        (a) => a.name === name && path.resolve(a.script) === resolvedScript,
      );
      const matchesPrior =
        allowPriorStop &&
        journal.priorArtifacts.some(
          (a) => a.name === name && path.resolve(a.script) === resolvedScript,
        );
      if (!matchesCandidate && !matchesPrior) {
        throw codedError("INVENTORY_UNKNOWN_ERP_PROCESS");
      }
      const identity =
        Number(row.pid) > 0 ? currentIdentity(Number(row.pid)) : null;
      if (
        Number(row.pid) > 0 &&
        (!identity || identity.uid !== uid || identity.state === "Z")
      ) {
        throw codedError("INVENTORY_PROCESS_IDENTITY_AMBIGUOUS");
      }
      erpRows.push(row);
      if (identity) erpIdentities.push(identity);
    } else if (ownsRoot || scriptInside) {
      throw codedError("INVENTORY_UNKNOWN_ERP_PROCESS");
    }
  }

  const allowedProcesses = buildAllowedUidProcesses({
    pm2Home: resolvedPm2Home,
    procRoot,
    uid,
    inventory: initialInventory,
    initialRows,
    excludedRows: erpRows,
    excludedIdentities: erpIdentities,
    currentIdentity,
  });
  verifyUidProcessOwnership({
    inventory: initialInventory,
    uid,
    erpIdentities,
    allowedProcesses,
    allowErp: true,
    allowHousekeeping: true,
    procRoot,
    currentIdentity,
  });

  // Validate all read-only restoration prerequisites BEFORE deleting any running workers.
  for (const artifact of journal.priorArtifacts) {
    assertPlainFile(artifact.bundle, "NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    if (hashFile(artifact.bundle) !== artifact.hash) {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    }
  }
  const priorWeb = journal.priorArtifacts.find((a) => a.name === "erp-server");
  const runtimeRoot = path.join(resolvedRoot, ".runtime");
  const releasesRoot = path.join(runtimeRoot, "web-releases");
  const bundleParts = path.relative(releasesRoot, priorWeb.bundle).split(path.sep);
  if (
    bundleParts.length !== 3 ||
    !WEB_ARTIFACT_ID.test(bundleParts[0]) ||
    !["candidate", "previous"].includes(bundleParts[1]) ||
    bundleParts[2] !== "index.js" ||
    path.resolve(priorWeb.bundle) !== path.join(releasesRoot, ...bundleParts)
  ) {
    throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
  }
  assertPlainDirectory(
    path.join(releasesRoot, bundleParts[0]),
    "NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH",
  );
  const priorWebDir = path.dirname(path.resolve(priorWeb.bundle));
  assertWebArtifactReady(priorWebDir, "NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
  const pendingWeb = hasPendingWebActivation(resolvedRoot)
    ? pendingWebActivationSnapshot(resolvedRoot)
    : null;
  const activeLinkPath = path.join(runtimeRoot, "web-current");
  if (!pendingWeb) {
    const linkStat = lstatOrNull(activeLinkPath);
    if (
      !linkStat?.isSymbolicLink() ||
      fs.realpathSync(activeLinkPath) !== fs.realpathSync(priorWebDir)
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_WEB_POINTER_MISMATCH");
    }
  }
  for (const artifact of journal.priorArtifacts) {
    if (pendingWeb && artifact.name === "erp-server") continue;
    assertPlainFile(artifact.script, "NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    if (hashFile(artifact.script) !== artifact.scriptHash) {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    }
  }

  const bridgeState = releaseTools.readState(resolvedRoot);
  if (bridgeState.pending != null) {
    throw codedError("NON_SCHEMA_RECOVERY_HR_BRIDGE_PENDING");
  }
  const priorBridge = journal.priorArtifacts.find(
    (a) => a.name === BRIDGE_PROCESS_NAME,
  );
  if (priorBridge) {
    if (bridgeState.current?.mode !== "enabled") {
      throw codedError("NON_SCHEMA_RECOVERY_HR_BRIDGE_STATE_MISMATCH");
    }
    const bridgeRelease = releaseTools.validateRelease(
      resolvedRoot,
      bridgeState.current.id,
    );
    if (
      path.resolve(bridgeRelease.bootstrapPath) !==
        path.resolve(priorBridge.script) ||
      path.resolve(bridgeRelease.artifactPath) !==
        path.resolve(priorBridge.bundle)
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_HR_BRIDGE_STATE_MISMATCH");
    }
  } else if (bridgeState.current?.mode === "enabled") {
    throw codedError("NON_SCHEMA_RECOVERY_HR_BRIDGE_STATE_MISMATCH");
  }

  const oldConfigPath = path.join(
    runtimeRoot,
    `inventory-prior-${journal.id}.json`,
  );
  let oldConfigStat;
  try {
    oldConfigStat = fs.lstatSync(oldConfigPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_CONFIG_MISSING", error);
    }
    throw error;
  }
  if (
    !oldConfigStat.isFile() ||
    oldConfigStat.isSymbolicLink() ||
    oldConfigStat.size > 1024 * 1024 ||
    (platform !== "win32" && (oldConfigStat.mode & 0o022) !== 0)
  ) {
    throw codedError("NON_SCHEMA_RECOVERY_PRIOR_CONFIG_INVALID");
  }
  let oldConfigParsed;
  try {
    oldConfigParsed = JSON.parse(fs.readFileSync(oldConfigPath, "utf8"));
  } catch (error) {
    throw codedError("NON_SCHEMA_RECOVERY_PRIOR_CONFIG_INVALID", error);
  }
  const apps = oldConfigParsed?.apps;
  if (
    !Array.isArray(apps) ||
    apps.length !== journal.priorArtifacts.length ||
    new Set(apps.map((a) => a?.name)).size !== apps.length ||
    apps.some((a) => a?.name === "erp-provision-worker")
  ) {
    throw codedError("NON_SCHEMA_RECOVERY_PRIOR_CONFIG_INVALID");
  }
  for (const artifact of journal.priorArtifacts) {
    const app = apps.find((a) => a?.name === artifact.name);
    if (
      !app ||
      path.resolve(app.script ?? "") !== path.resolve(artifact.script) ||
      Number(app.instances) !== artifact.instances ||
      path.resolve(app.cwd ?? "") !== resolvedRoot
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_CONFIG_INVALID");
    }
  }

  for (const row of erpRows) {
    const pmId = row.pm_id ?? row.pm2_env?.pm_id;
    execute("pm2", ["delete", String(pmId)]);
  }
  const drainDeadline = Date.now() + drainTimeoutMs;
  while (
    erpIdentities.some((i) => {
      const curr = currentIdentity(i.pid);
      return curr && curr.startTime === i.startTime && curr.uid === i.uid;
    })
  ) {
    verifyUidProcessOwnership({
      inventory: processInventory(procRoot),
      uid,
      erpIdentities,
      allowedProcesses,
      allowErp: true,
      allowHousekeeping: true,
      procRoot,
      currentIdentity,
    });
    if (Date.now() >= drainDeadline) {
      throw codedError("INVENTORY_OLD_PROCESS_STILL_ALIVE");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  verifyUidProcessOwnership({
    inventory: processInventory(procRoot),
    uid,
    erpIdentities,
    allowedProcesses,
    allowErp: false,
    allowHousekeeping: true,
    procRoot,
    currentIdentity,
  });
  if (
    rows().some((r) =>
      ["erp-server", BRIDGE_PROCESS_NAME, "erp-provision-worker"].includes(
        r.name ?? r.pm2_env?.name,
      ),
    )
  ) {
    throw codedError("INVENTORY_ERP_DEFINITION_REAPPEARED");
  }

  if (pendingWeb) {
    replaceWebCurrentLink(pendingWeb.activeLinkPath, priorWebDir, pendingWeb.runtimeRoot);
    clearWebActivationJournal(pendingWeb);
    assertPlainFile(priorWeb.script, "NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    if (hashFile(priorWeb.script) !== priorWeb.scriptHash) {
      throw codedError("NON_SCHEMA_RECOVERY_PRIOR_ARTIFACT_MISMATCH");
    }
  }

  const rolledBackJournal = {
    ...journal,
    phase: "ROLLED_BACK",
    active: journal.initialReadyVersion === 1 ? journal.priorActive : null,
  };
  activeInventoryManifest(rolledBackJournal);
  writeActivationJournal(journalFile, rolledBackJournal);

  try {
    execute("pm2", ["start", oldConfigPath]);
    savePm2Dump(resolvedPm2Home, execute);
    const dumpPath = path.join(resolvedPm2Home, "dump.pm2");
    const dumpStat = fs.lstatSync(dumpPath);
    if (
      !dumpStat.isFile() ||
      dumpStat.isSymbolicLink() ||
      dumpStat.size > 16 * 1024 * 1024
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_DUMP_INVALID");
    }
    const dumpRows = JSON.parse(fs.readFileSync(dumpPath, "utf8"));
    if (
      !Array.isArray(dumpRows) ||
      dumpRows.some((r) => r?.name === "erp-provision-worker")
    ) {
      throw codedError("NON_SCHEMA_RECOVERY_DUMP_INVALID");
    }
    for (const artifact of journal.priorArtifacts) {
      const matches = dumpRows.filter((r) => r?.name === artifact.name);
      if (
        matches.length !== artifact.instances ||
        matches.some(
          (r) =>
            path.resolve(r.pm_exec_path ?? "") !==
              path.resolve(artifact.script) ||
            (r.pm_cwd && path.resolve(r.pm_cwd) !== resolvedRoot),
        )
      ) {
        throw codedError("NON_SCHEMA_RECOVERY_DUMP_INVALID");
      }
    }

    if (verifyWebHealth) {
      await verifyWebHealth(webHealthEnv);
    } else {
      verifyInternalWebHealth(webHealthEnv);
    }

    if (priorBridge) {
      if (verifyBridgeRuntime) {
        await verifyBridgeRuntime(bridgeState.current.id);
      } else {
        const policy = releaseTools.loadReleasePolicy(
          resolvedRoot,
          bridgeState.current.id,
        );
        run(
          process.execPath,
          [
            "scripts/verify-hr-bridge-runtime.mjs",
            "--release-id",
            bridgeState.current.id,
          ],
          { timeoutMs: policy.runtimeGateTimeoutMs + 15_000 },
        );
      }
    }
  } catch (startError) {
    try {
      writeActivationJournal(journalFile, {
        ...journal,
        phase: "FATAL",
        active: null,
      });
    } catch {}
    throw startError;
  }

  return {
    journal: rolledBackJournal,
    restoredApps: journal.priorArtifacts.map((a) => a.name),
  };
}

async function runRecoverNonschemaActivationCli({
  forcePrereleaseRecovery = false,
} = {}) {
  assertDeploymentIdentity();
  process.chdir(PROJECT_ROOT);
  assertDeploymentNodeRuntime();
  assertInstalledLegacyWebTopology();
  const releaseSyncLock = acquirePrePullLock();
  try {
    const releaseTools = (await import("./hr-bridge-release.cjs")).default;
    const releaseLock = releaseTools.acquireDeploymentLock(PROJECT_ROOT);
    try {
      const result = await recoverNonschemaActivation({
        forcePrereleaseRecovery,
      });
      console.log(
        `✓ تمت استعادة النشر غير المخططي بنجاح (${result.restoredApps.join(", ")}).`,
      );
      return result;
    } finally {
      releaseLock();
    }
  } finally {
    releaseSyncLock.release();
  }
}

function assertDeploymentNodeRuntime() {
  const requiredNodeVersion = fs
    .readFileSync(path.join(PROJECT_ROOT, ".node-version"), "utf8")
    .trim();
  if (process.versions.node !== requiredNodeVersion) {
    throw codedError(
      `DEPLOY_NODE_VERSION_MISMATCH:expected=${requiredNodeVersion}:actual=${process.versions.node}`,
    );
  }
  // Pin all child tools (pnpm, PM2 and build workers) to this ERP runtime.
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`;
  const daemonPid = fs
    .readFileSync(path.join(process.env.HOME, ".pm2", "pm2.pid"), "utf8")
    .trim();
  if (
    !/^\d+$/.test(daemonPid) ||
    fs.realpathSync(`/proc/${daemonPid}/exe`) !==
      fs.realpathSync(process.execPath)
  ) {
    throw codedError("DEPLOY_PM2_NODE_RUNTIME_MISMATCH");
  }
}

async function main({ resumeSchemaCutover = false } = {}) {
  assertDeploymentIdentity();
  process.chdir(PROJECT_ROOT);
  assertDeploymentNodeRuntime();
  // Before recovery, package installation, backups, migrations or web changes.
  assertInstalledLegacyWebTopology();
  const releaseSyncLock = acquirePrePullLock();
  try {
    const forwardRecovery = resumeSchemaCutover ? assertForwardSchemaRecovery(readActivationJournal(inventoryJournalFile())) : null;
    if (!forwardRecovery) {
      assertActivationRecoveryAllowed(inventoryJournalFile(), { allowReleased: true });
      await recoverPendingWebActivationBeforePull();
      const baseline = assertBridgeBaselineBeforePull();
      if (baseline?.pending || baseline?.reconcile) {
        await recoverBeforePull();
      }
    }
    const expectedHead = synchronizeAndMaybeReexec(releaseSyncLock);
    assertDeploymentNodeRuntime();
    console.log("🚀 نشر إنتاجي هندسي — بداية");
    const startedAt = Date.now();
    await deploy(expectedHead, { forwardRecovery });
    console.log(
      `\n✓ اكتمل النشر في ${((Date.now() - startedAt) / 1000).toFixed(1)} ثانية.`,
    );
    console.log(
      "   جسر الحضور يعمل من إصدار immutable وتم حفظ PM2 بعد بوابة الاستقرار.",
    );
  } finally {
    releaseSyncLock.release();
  }
}

async function dispatch() {
  const [mode, directory, ...rest] = process.argv.slice(2);
  if (mode === "--selftest-sync-lock") {
    if (directory || rest.length > 0) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_ARGUMENTS_INVALID");
    }
    await runSyncLockSelftest();
    return;
  }
  if (mode === "--selftest-control-environment") {
    if (directory || rest.length > 0) {
      throw new Error(
        "HR_BRIDGE_CONTROL_ENVIRONMENT_SELFTEST_ARGUMENTS_INVALID",
      );
    }
    runControlEnvironmentSelftest();
    return;
  }
  if (mode === "--selftest-ci-gate") {
    const green = [
      { name: "audit", status: "completed", conclusion: "success" },
      { name: "check-test-build", status: "completed", conclusion: "success" },
    ];
    if (
      !evaluateDeployCiCheckRuns(green).ok ||
      !evaluateDeployCiCheckRuns([
        ...green,
        { name: "diagnose", status: "completed", conclusion: "failure" },
      ]).ok ||
      evaluateDeployCiCheckRuns([
        ...green,
        { name: "test-shard-1-of-8", status: "in_progress", conclusion: "" },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      evaluateDeployCiCheckRuns([
        { name: "audit", status: "completed", conclusion: "success" },
        {
          name: "test-shard-2-of-8",
          status: "completed",
          conclusion: "failure",
        },
      ]).code !== "DEPLOY_CI_FAILED_ON_HEAD" ||
      evaluateDeployCiCheckRuns([
        ...green,
        {
          name: "authz-guard",
          status: "completed",
          conclusion: "startup_failure",
        },
      ]).code !== "DEPLOY_CI_FAILED_ON_HEAD" ||
      evaluateDeployCiCheckRuns([
        ...green,
        { name: "authz-guard", status: "completed", conclusion: "stale" },
      ]).code !== "DEPLOY_CI_FAILED_ON_HEAD" ||
      evaluateDeployCiCheckRuns([
        { name: "audit", status: "completed", conclusion: "success" },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      evaluateDeployCiCheckRuns([
        {
          name: "audit",
          status: "completed",
          conclusion: "success",
          event: "pull_request",
          head_branch: "fix/branch",
        },
        {
          name: "check-test-build",
          status: "completed",
          conclusion: "success",
          event: "pull_request",
          head_branch: "fix/branch",
        },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      !evaluateDeployCiCheckRuns([
        {
          id: 1,
          name: "audit",
          status: "completed",
          conclusion: "success",
          completed_at: "2026-10-22T10:00:00Z",
        },
        {
          id: 2,
          name: "check-test-build",
          status: "completed",
          conclusion: "failure",
          completed_at: "2026-10-22T10:05:00Z",
        },
        {
          id: 3,
          name: "check-test-build",
          status: "completed",
          conclusion: "success",
          completed_at: "2026-10-22T10:20:00Z",
        },
      ]).ok ||
      evaluateDeployCiCheckRuns([
        {
          name: "audit",
          status: "completed",
          conclusion: "success",
          check_suite: { id: 999 },
        },
        {
          name: "check-test-build",
          status: "completed",
          conclusion: "success",
          check_suite: { id: 999 },
        },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      evaluateDeployCiCheckRuns([
        {
          name: "audit",
          status: "completed",
          conclusion: "success",
          pull_requests: [{ number: 1530 }],
        },
        {
          name: "check-test-build",
          status: "completed",
          conclusion: "success",
          pull_requests: [{ number: 1530 }],
        },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      evaluateDeployCiCheckRuns([
        {
          id: 10,
          name: "audit",
          status: "completed",
          conclusion: "success",
          started_at: "2026-10-22T10:00:00Z",
          completed_at: "2026-10-22T10:05:00Z",
        },
        {
          id: 11,
          name: "check-test-build",
          status: "completed",
          conclusion: "success",
          started_at: "2026-10-22T10:00:00Z",
          completed_at: "2026-10-22T10:10:00Z",
        },
        {
          id: 12,
          name: "check-test-build",
          status: "in_progress",
          conclusion: "",
          started_at: "2026-10-22T10:05:00Z",
          completed_at: "",
        },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      evaluateDeployCiCheckRuns([
        ...green,
        {
          id: 20,
          name: "GitGuardian Security Checks",
          app: { slug: "gitguardian" },
          status: "completed",
          conclusion: "failure",
          check_suite: { id: 888 },
        },
      ]).code !== "DEPLOY_CI_FAILED_ON_HEAD" ||
      evaluateDeployCiCheckRuns([
        ...green,
        {
          id: 21,
          name: "GitGuardian Security Checks",
          app: { slug: "gitguardian" },
          status: "in_progress",
          conclusion: "",
          check_suite: { id: 888 },
        },
      ]).code !== "DEPLOY_CI_NOT_GREEN" ||
      !evaluateDeployCiCheckRuns([
        ...green,
        {
          id: 22,
          name: "GitGuardian Security Checks",
          app: { slug: "gitguardian" },
          status: "completed",
          conclusion: "success",
          check_suite: { id: 888 },
        },
      ]).ok
    ) {
      throw new Error("DEPLOY_CI_GATE_SELFTEST_FAILED");
    }
    console.log("deploy ci-gate selftest: OK");
    return;
  }
  if (mode === "--selftest-prepull-guard") {
    if (directory || rest.length > 0) {
      throw new Error("HR_BRIDGE_PREPULL_GUARD_SELFTEST_ARGUMENTS_INVALID");
    }
    runPrePullGuardSelftest();
    return;
  }
  if (mode === "--sync-lock-child") {
    if (!directory || rest.length > 0) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_ARGUMENTS_INVALID");
    }
    const inherited = acquirePrePullLock(directory);
    if (
      process.env[SYNC_LOCK_TOKEN_ENV] ||
      process.env[SYNC_LOCK_PARENT_PID_ENV]
    ) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_HANDOFF_ENV_NOT_SANITIZED");
    }
    if (process.env.HR_BRIDGE_SYNC_LOCK_NESTED !== "1") {
      const nested = spawnSync(
        process.execPath,
        [DEPLOY_SCRIPT, "--selftest-sync-lock"],
        {
          cwd: PROJECT_ROOT,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            HR_BRIDGE_SYNC_LOCK_NESTED: "1",
          },
        },
      );
      if (nested.error || nested.status !== 0) {
        throw new Error("HR_BRIDGE_SYNC_LOCK_NESTED_SELFTEST_FAILED");
      }
    }
    process.stdout.write("SYNC_LOCK_CHILD_READY\n");
    sleep(2_000);
    inherited.release();
    return;
  }
  if (mode === "--sync-lock-contender") {
    if (!directory || rest.length > 0) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_ARGUMENTS_INVALID");
    }
    try {
      const unexpected = acquirePrePullLock(directory);
      unexpected.release();
    } catch (error) {
      if (error?.message === "HR_BRIDGE_DEPLOY_SYNC_ALREADY_RUNNING") {
        process.stdout.write("SYNC_LOCK_CONTENDER_BLOCKED\n");
        return;
      }
      throw error;
    }
    throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_CONTENDER_NOT_BLOCKED");
  }
  if (mode === "--sync-lock-race-contender") {
    const [gate, winner, blocked, delayRaw, ...extra] = rest;
    const delayMs = Number(delayRaw);
    if (
      !directory ||
      !gate ||
      !winner ||
      !blocked ||
      !Number.isSafeInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > 5_000 ||
      extra.length > 0
    ) {
      throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_ARGUMENTS_INVALID");
    }
    const ready = path.join(
      path.dirname(gate),
      `${path.basename(gate)}.${process.pid}.ready`,
    );
    fs.writeFileSync(ready, "ready\n", { flag: "wx" });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(gate)) {
      if (Date.now() >= deadline) {
        throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_RACE_GATE_TIMEOUT");
      }
      sleep(10);
    }
    if (delayMs > 0) sleep(delayMs);
    try {
      const lock = acquirePrePullLock(directory);
      try {
        fs.writeFileSync(winner, `${process.pid}\n`, { flag: "wx" });
        const blockedDeadline = Date.now() + 10_000;
        while (!fs.existsSync(blocked)) {
          if (Date.now() >= blockedDeadline) {
            throw new Error("HR_BRIDGE_SYNC_LOCK_SELFTEST_BLOCKED_TIMEOUT");
          }
          sleep(10);
        }
        process.stdout.write("RACE_WINNER\n");
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error?.message === "HR_BRIDGE_DEPLOY_SYNC_ALREADY_RUNNING") {
        fs.writeFileSync(blocked, `${process.pid}\n`, { flag: "wx" });
        process.stdout.write("RACE_BLOCKED\n");
        return;
      }
      throw error;
    }
    return;
  }
  if (mode === "--recover-nonschema-activation") {
    const extraArgs = [directory, ...rest].filter((v) => v !== undefined);
    if (
      extraArgs.length > 1 ||
      extraArgs.some((arg) => arg !== "--force-prerelease-recovery")
    ) {
      throw codedError("DEPLOY_ARGUMENTS_INVALID");
    }
    await runRecoverNonschemaActivationCli({
      forcePrereleaseRecovery: extraArgs.includes("--force-prerelease-recovery"),
    });
    return;
  }
  await main({ resumeSchemaCutover: mode === "--resume-fractional-schema-cutover" });
}

const MAX_FAILURE_UNWRAP_DEPTH = 5;

function extractFailureDiagnosticNode(error, label, depth, seen) {
  if (depth > MAX_FAILURE_UNWRAP_DEPTH) {
    return { label, truncated: "MAX_DEPTH_EXCEEDED" };
  }
  if (error == null || typeof error !== "object") {
    return { label, message: redactDiagnosticText(String(error)) };
  }
  if (seen.has(error)) {
    return { label, circularRef: true };
  }
  seen.add(error);
  const node = {
    label,
    name: redactDiagnosticText(String(error.name || "Error")),
    ...(error.code !== undefined
      ? { code: redactDiagnosticText(String(error.code)) }
      : {}),
    message: redactDiagnosticText(String(error.message ?? "")),
    ...(error.journalPhase !== undefined
      ? { journalPhase: redactDiagnosticText(String(error.journalPhase)) }
      : {}),
    ...(Array.isArray(error.unownedSessionIds)
      ? { unownedSessionIds: error.unownedSessionIds }
      : {}),
    ...(error.unownedSessionDetails !== undefined
      ? {
          unownedSessionDetails: redactDiagnosticValue(
            error.unownedSessionDetails,
          ),
        }
      : {}),
    ...(error.unclassifiedProcesses !== undefined
      ? {
          unclassifiedProcesses: redactDiagnosticValue(
            error.unclassifiedProcesses,
          ),
        }
      : {}),
    ...(error.offendingProcesses !== undefined
      ? {
          offendingProcesses: redactDiagnosticValue(error.offendingProcesses),
        }
      : {}),
    ...(typeof error.stack === "string"
      ? { stack: redactDiagnosticText(error.stack) }
      : {}),
  };
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    node.errors = error.errors.map((child, index) =>
      extractFailureDiagnosticNode(
        child,
        index === 0
          ? "PRIMARY_ERROR"
          : index === 1
            ? "RECOVERY_ERROR"
            : `ERROR_${index}`,
        depth + 1,
        seen,
      ),
    );
  }
  if (error.cause !== undefined) {
    node.cause = extractFailureDiagnosticNode(
      error.cause,
      "CAUSE",
      depth + 1,
      seen,
    );
  }
  return node;
}

function printFailureDiagnosticTree(node, indent = "   ") {
  if (!node) return;
  if (node.truncated) {
    console.error(`${indent}[${node.label}] truncated=${node.truncated}`);
    return;
  }
  if (node.circularRef) {
    console.error(`${indent}[${node.label}] circularRef=true`);
    return;
  }
  const codePart = node.code ? ` code=${node.code}` : "";
  const phasePart = node.journalPhase
    ? ` journalPhase=${node.journalPhase}`
    : "";
  console.error(
    `${indent}[${node.label}]${codePart}${phasePart} message=${node.message}`,
  );
  if (Array.isArray(node.unownedSessionIds)) {
    console.error(
      `${indent}  unownedSessionIds=${JSON.stringify(node.unownedSessionIds)}`,
    );
  }
  if (node.unownedSessionDetails !== undefined) {
    console.error(
      `${indent}  unownedSessionDetails=${JSON.stringify(node.unownedSessionDetails)}`,
    );
  }
  if (node.unclassifiedProcesses !== undefined) {
    console.error(
      `${indent}  unclassifiedProcesses=${JSON.stringify(node.unclassifiedProcesses)}`,
    );
  }
  if (node.offendingProcesses !== undefined) {
    console.error(
      `${indent}  offendingProcesses=${JSON.stringify(node.offendingProcesses)}`,
    );
  }
  if (node.stack) {
    for (const line of String(node.stack).split("\n")) {
      console.error(`${indent}  ${line}`);
    }
  }
  if (Array.isArray(node.errors)) {
    for (const child of node.errors) {
      printFailureDiagnosticTree(child, `${indent}  `);
    }
  }
  if (node.cause) {
    printFailureDiagnosticTree(node.cause, `${indent}  `);
  }
}

export function reportDeploymentFailure(error) {
  const code = redactDiagnosticText(
    String(error?.code || error?.message || "DEPLOY_FAILED"),
  );
  console.error(`\n⛔ فشل النشر: ${code}`);
  const errorTree = extractFailureDiagnosticNode(
    error,
    "FAILURE",
    0,
    new Set(),
  );
  printFailureDiagnosticTree(errorTree);

  if (
    code === "INVENTORY_ACTIVATION_FATAL" ||
    String(code).startsWith("FRACTIONAL_")
  ) {
    const journalFile = inventoryJournalFile();
    let journal = null;
    let journalReadError = null;
    try {
      journal = readActivationJournal(journalFile);
    } catch (readError) {
      journalReadError = readError;
    }

    let recommendedCommand = null;
    if (
      journal?.schemaTransition?.started === true &&
      !["RELEASED", "ROLLED_BACK"].includes(journal?.phase)
    ) {
      recommendedCommand =
        "node scripts/deploy.mjs --resume-fractional-schema-cutover";
      console.error(
        "   أبقِ حاجز الإقلاع وسجل التفعيل محفوظين؛ التعافي الأمامي الموثق: node scripts/deploy.mjs --resume-fractional-schema-cutover (docs/fractional-materials-cutover.md).",
      );
    } else if (
      journal &&
      !journal?.schemaTransition?.started &&
      !["RELEASED", "ROLLED_BACK"].includes(journal?.phase)
    ) {
      recommendedCommand =
        journal.phase === "PRE_RELEASE"
          ? "node scripts/deploy.mjs --recover-nonschema-activation --force-prerelease-recovery"
          : "node scripts/deploy.mjs --recover-nonschema-activation";
      console.error(
        `   أبقِ حاجز الإقلاع وسجل التفعيل محفوظين؛ هذه الترقية غير مرتبطة بتحول مخطط. التعافي الموثق: ${recommendedCommand}`,
      );
    }
    if (code === "FRACTIONAL_FORWARD_RECOVERY_NOT_AUTHORIZED") {
      if (!journal) {
        console.error(
          "   التعافي الأمامي للتحول الكسري غير مخوّل لغياب سجل التفعيل أو غياب schemaTransition.",
        );
      } else if (!journal.schemaTransition) {
        console.error(
          `   التعافي الأمامي للتحول الكسري غير مخوّل لأن schemaTransition غائب في سجل التفعيل (phase=${journal.phase}, initialReadyVersion=${journal.initialReadyVersion ?? "unknown"})؛ التعافي الأمامي مخصص فقط لتحول المخطط الكسري عند schemaTransition.started === true.`,
        );
      } else if (journal.schemaTransition.started !== true) {
        console.error(
          `   التعافي الأمامي للتحول الكسري غير مخوّل لأن schemaTransition.started !== true (phase=${journal.phase}).`,
        );
      } else if (["RELEASED", "ROLLED_BACK"].includes(journal.phase)) {
        console.error(
          `   التعافي الأمامي للتحول الكسري غير مخوّل لأن سجل التفعيل في حالة منتهية (phase=${journal.phase}).`,
        );
      }
    }
    if (journalReadError) {
      console.error(
        `   تعذر قراءة سجل التفعيل أثناء تشخيص التعافي: ${redactDiagnosticText(journalReadError.message ?? String(journalReadError))}`,
      );
    }

    try {
      const failureFile = path.join(
        path.dirname(journalFile),
        "last-activation-failure.json",
      );
      const failureDir = path.dirname(failureFile);
      const dirStat = lstatOrNull(failureDir);
      const existingStat = lstatOrNull(failureFile);
      if (
        dirStat?.isDirectory() &&
        !dirStat.isSymbolicLink() &&
        !existingStat?.isSymbolicLink()
      ) {
        const payload = {
          version: 1,
          recordedAt: new Date().toISOString(),
          code,
          journalPhase: journal?.phase ?? errorTree.journalPhase ?? null,
          journalId: journal?.id ?? null,
          initialReadyVersion: journal?.initialReadyVersion ?? null,
          schemaTransitionStarted: Boolean(journal?.schemaTransition?.started),
          recommendedCommand,
          error: errorTree,
        };
        const tmp = `${failureFile}.tmp-${process.pid}-${randomUUID()}`;
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
          if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
          fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        try {
          fs.renameSync(tmp, failureFile);
        } finally {
          if (lstatOrNull(tmp)) fs.unlinkSync(tmp);
        }
        fsyncDirectory(failureDir);
      }
    } catch {
      // Best-effort forensic snapshot; never mask the deployment failure exit code.
    }
  }
  if (String(code).startsWith("PM2_VERSION_UNSUPPORTED")) {
    console.error("   نفّذ كـ root: sudo npm install -g pm2@7.0.3");
    console.error("   ثم: sudo -iu deploy pm2 update");
  }
  if (code === "DEPLOY_IDENTITY_INVALID") {
    console.error(
      "   نفّذ: sudo -iu deploy bash -lc 'cd /home/deploy/erp && pnpm prod:deploy'",
    );
  }
  if (code === "DEPLOY_CI_NOT_GREEN" || code === "DEPLOY_CI_FAILED_ON_HEAD") {
    console.error(
      "   أُوقف النشر لأن الالتزام على origin/main لم يجتز بوابتي check-test-build وaudit باللون الأخضر بعد.",
    );
  }
  if (code === "NGINX_LIVE_CONTRACT_DRIFT") {
    console.error(
      "   أُوقف النشر قبل البناء والهجرات لأن إعداد Nginx الحي لا يطابق العقد الملتزم.",
    );
    console.error(
      "   أصلحه بالمثبت root-owned: sudo /usr/bin/node /usr/local/libexec/erp/nginx/install-nginx-contract.mjs install",
    );
  }
  if (code === "HR_BRIDGE_ACTIVATION_FAILED_ROLLBACK_OK") {
    console.error(
      "   فشل المرشح، لكن الإصدار السابق أُعيد وتحقق ثم حُفظ بنجاح.",
    );
  }
  if (code === "HR_BRIDGE_ACTIVATION_FAILED_NO_BASELINE") {
    console.error(
      "   فشل أول مرشح بعد إثبات غياب العامل؛ أزيل المرشح ولم يُسمَّ ذلك rollback.",
    );
  }
  if (code === "HR_BRIDGE_LEGACY_ADOPTION_REQUIRED") {
    console.error(
      "   بقي عامل legacy بلا baseline؛ لم يُنفَّذ git pull ولم تُمس العملية. اتبع قسم adopter في docs/deployment-vps.md.",
    );
  }
  if (code === "HR_BRIDGE_ACTIVATION_FAILED_ROLLBACK_FAILED") {
    console.error(
      "   فشل المرشح وفشل الرجوع؛ بقي journal لمنع أي نشر جديد حتى التعافي.",
    );
    process.exitCode = 2;
    return;
  }
  if (code === "WEB_STOREFRONT_SMOKE_FAILED_ROLLBACK_OK") {
    console.error(
      "   فشل فحص المتجر؛ أُعيد إصدار الويب السابق وتحققت صحته داخلياً، وحُفظ المرشح الفاشل للتشخيص.",
    );
  }
  if (code === "WEB_CANDIDATE_FAILED_ROLLBACK_OK") {
    console.error(
      "   فشل مرشح الويب قبل الجاهزية؛ أُعيد الإصدار السابق وتحققت صحته داخلياً.",
    );
  }
  if (code === "WEB_CANDIDATE_FAILED_ROLLBACK_FAILED") {
    console.error(
      "   فشل مرشح الويب وفشل الرجوع أو التحقق الداخلي؛ يلزم تدخل تشغيلي فوري.",
    );
    process.exitCode = 2;
    return;
  }
  if (String(code).startsWith("WEB_ACTIVATION_")) {
    console.error(
      "   بقي journal تفعيل الويب مانعاً للنشر؛ لا تحذفه يدوياً قبل إثبات مساري previous/current وصحة الإصدار السابق.",
    );
    process.exitCode = 2;
    return;
  }
  console.error(
    "   لا تنفّذ db:restore تلقائياً؛ الاستعادة تتطلب إثبات تلف بيانات وقراراً موثقاً.",
  );
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === DEPLOY_SCRIPT) {
  dispatch().catch(reportDeploymentFailure);
}
