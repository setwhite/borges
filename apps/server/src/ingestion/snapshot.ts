import { type Hash, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, open, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { isUuid } from "../contracts/ids.js";
import { resolveSourceFormat } from "./directText.js";
import { IngestionFailure } from "./failures.js";

const SNAPSHOT_FILE_NAME = "snapshot";
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const EXTENSION_PATTERN = /^\.[a-z0-9]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export async function saveSnapshot(
  root: string,
  jobId: string,
  filePath: string,
): Promise<{ extension: string; contentHash: string }> {
  const extension = sourceExtension(filePath);
  const { jobDirectory, target } = snapshotLocation(root, jobId, extension);
  try {
    await mkdir(jobDirectory, { recursive: true, mode: DIRECTORY_MODE });
  } catch (error) {
    throw writeFailure(error);
  }
  try {
    return { extension, contentHash: await writeSnapshot(filePath, target) };
  } catch (error) {
    // Only this job writes here, and rmdir never deletes foreign files.
    await removeIfEmpty(jobDirectory);
    if (error instanceof IngestionFailure) throw error;
    throw writeFailure(error);
  }
}

export async function verifiedSnapshot(
  root: string,
  jobId: string,
  extension: string,
  contentHash: string,
): Promise<string> {
  const { target } = snapshotLocation(root, jobId, extension);
  const expected = contentHash.toLowerCase();
  if (!SHA256_PATTERN.test(expected)) {
    throw new IngestionFailure("invalid_request", "contentHash must be sha256");
  }
  let actual: string;
  try {
    actual = await sha256File(target);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    throw new IngestionFailure("snapshot_missing", "snapshot is missing");
  }
  if (actual !== expected) {
    throw new IngestionFailure("snapshot_corrupted", "snapshot hash mismatch");
  }
  return target;
}

export async function removeSnapshot(
  root: string,
  jobId: string,
  extension: string,
): Promise<void> {
  const { jobDirectory, target } = snapshotLocation(root, jobId, extension);
  try {
    await unlink(target);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
  await removeIfEmpty(jobDirectory);
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function writeSnapshot(source: string, target: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await openSnapshotForWrite(target);
  try {
    await handle.writeFile(hashingChunks(source, hash));
  } catch (error) {
    // O_EXCL proved the partial file is ours; an existing snapshot is never touched.
    await handle.close();
    await unlink(target);
    throw writeFailure(error);
  }
  await handle.close();
  return hash.digest("hex");
}

async function openSnapshotForWrite(target: string): Promise<FileHandle> {
  try {
    return await open(target, "wx", FILE_MODE);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw writeFailure(error);
    throw new IngestionFailure("snapshot_exists", "snapshot already exists");
  }
}

async function* hashingChunks(source: string, hash: Hash) {
  for await (const chunk of createReadStream(source)) {
    hash.update(chunk);
    yield chunk as Buffer;
  }
}

function snapshotLocation(root: string, jobId: string, extension: string) {
  if (!isUuid(jobId)) {
    throw new IngestionFailure("invalid_request", "jobId must be a UUID");
  }
  const jobDirectory = path.join(path.resolve(root), jobId);
  const name = `${SNAPSHOT_FILE_NAME}${requireExtension(extension)}`;
  return { jobDirectory, target: path.join(jobDirectory, name) };
}

function sourceExtension(filePath: string): string {
  if (resolveSourceFormat(filePath).kind === "unsupported") {
    throw new IngestionFailure("unsupported_format", "unsupported source type");
  }
  return requireExtension(path.extname(filePath));
}

// Only a known lowercase suffix can reach the snapshot name, so it never leaves the job directory.
function requireExtension(extension: string): string {
  const normalized = extension.toLowerCase();
  const known = resolveSourceFormat(`x${normalized}`).kind !== "unsupported";
  if (!EXTENSION_PATTERN.test(normalized) || !known) {
    throw new IngestionFailure("invalid_request", "unsupported extension");
  }
  return normalized;
}

function writeFailure(error: unknown): IngestionFailure {
  // Errno names stay path-free, unlike filesystem error messages.
  const reason = errnoCode(error) ?? "unknown error";
  return new IngestionFailure(
    "snapshot_write_failed",
    `snapshot write failed: ${reason}`,
  );
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}
