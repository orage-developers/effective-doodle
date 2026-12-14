// @ts-check
// Docker access through the docker CLI. Containers are found by their
// Compose project label, so recreated containers (new id, new PID) are found.

import { run } from "./exec.js";

/**
 * @typedef {object} ContainerInfo
 * @property {string} id
 * @property {string} name
 * @property {string} service   Compose service name.
 * @property {boolean} running
 * @property {number} pid       Host PID of the container's main process (0 when stopped).
 * @property {string} status    Docker state, for example "running" or "exited".
 * @property {string} health    "healthy", "unhealthy", "starting" or "" when there is no healthcheck.
 * @property {string} startedAt
 */

/** @returns {Promise<boolean>} true when the Docker daemon answers */
export async function dockerAvailable() {
  try {
    const result = await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
    return result.code === 0;
  } catch {
    return false;
  }
}

/**
 * Lists every container (running or not) of a Compose project.
 * @param {string} project
 * @returns {Promise<ContainerInfo[]>}
 */
export async function listContainers(project) {
  const ids = await run("docker", [
    "ps",
    "-a",
    "-q",
    "--no-trunc",
    "--filter",
    `label=com.docker.compose.project=${project}`,
  ]);
  if (ids.code !== 0) {
    throw new Error(`docker ps failed: ${ids.stderr.trim()}`);
  }
  const list = ids.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (list.length === 0) {
    return [];
  }
  const inspect = await run("docker", ["inspect", ...list]);
  if (inspect.code !== 0) {
    throw new Error(`docker inspect failed: ${inspect.stderr.trim()}`);
  }
  /** @type {any[]} */
  const raw = JSON.parse(inspect.stdout);
  return raw.map((item) => ({
    id: String(item.Id),
    name: String(item.Name ?? "").replace(/^\//, ""),
    service: String(item.Config?.Labels?.["com.docker.compose.service"] ?? ""),
    running: item.State?.Running === true,
    pid: Number(item.State?.Pid ?? 0),
    status: String(item.State?.Status ?? "unknown"),
    health: String(item.State?.Health?.Status ?? ""),
    startedAt: String(item.State?.StartedAt ?? ""),
  }));
}

/**
 * Base arguments for "docker compose" on one stack.
 * @param {import("./config.js").StackConfig} stack
 * @returns {string[]}
 */
export function composeArgs(stack) {
  if (!stack.compose) {
    throw new Error(`Stack ${stack.name} has no compose section`);
  }
  const args = ["compose", "--project-name", stack.compose.project, "--project-directory", stack.dir];
  for (const file of stack.compose.files) {
    args.push("--file", file);
  }
  for (const profile of stack.compose.profiles) {
    args.push("--profile", profile);
  }
  return args;
}

/**
 * Service names declared in the stack's compose files (and profiles).
 * @param {import("./config.js").StackConfig} stack
 * @returns {Promise<string[]>}
 */
export async function composeServices(stack) {
  const result = await run("docker", [...composeArgs(stack), "config", "--services"], { cwd: stack.dir });
  if (result.code !== 0) {
    throw new Error(`docker compose config failed: ${result.stderr.trim()}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort();
}
