import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IngestionFailure } from "../src/ingestion/failures.js";
import {
  removeSnapshot,
  saveSnapshot,
  sha256File,
  verifiedSnapshot,
} from "../src/ingestion/snapshot.js";

const TEMPORARY_DIRECTORIES: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  TEMPORARY_DIRECTORIES.push(directory);
  return directory;
}

async function failureOf(
  run: () => Promise<unknown>,
): Promise<IngestionFailure> {
  const error = await run().then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(IngestionFailure);
  return error as IngestionFailure;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

afterEach(async () => {
  await Promise.all(
    TEMPORARY_DIRECTORIES.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("snapshot", () => {
  it("saves a private copy and returns its extension and content hash", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const source = path.join(sources, "quarterly.PDF");
    const content = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0x01]);
    await writeFile(source, content);
    const jobId = randomUUID();

    const saved = await saveSnapshot(root, jobId, source);

    expect(saved).toEqual({ extension: ".pdf", contentHash: sha256(content) });
    const target = path.join(root, jobId, "snapshot.pdf");
    expect((await readFile(target)).equals(content)).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect((await stat(path.join(root, jobId))).mode & 0o777).toBe(0o700);
    }
  });

  it("streams large files into the snapshot", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const content = randomBytes(4 * 1024 * 1024);
    const source = path.join(sources, "report.pdf");
    await writeFile(source, content);
    const jobId = randomUUID();

    const saved = await saveSnapshot(root, jobId, source);

    expect(saved.contentHash).toBe(sha256(content));
    const snapshot = await readFile(path.join(root, jobId, "snapshot.pdf"));
    expect(snapshot.equals(content)).toBe(true);
  });

  it("refuses to overwrite an existing snapshot", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const jobId = randomUUID();
    const first = path.join(sources, "first.md");
    const second = path.join(sources, "second.md");
    await writeFile(first, "first version");
    await writeFile(second, "second version");
    await saveSnapshot(root, jobId, first);

    const failure = await failureOf(() => saveSnapshot(root, jobId, second));

    expect(failure.code).toBe("snapshot_exists");
    expect(await readFile(path.join(root, jobId, "snapshot.md"), "utf8")).toBe(
      "first version",
    );
  });

  it("rejects job ids and extensions that escape the root", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const source = path.join(sources, "note.md");
    await writeFile(source, "note");

    const jobId = await failureOf(() =>
      saveSnapshot(root, "../../escape", source),
    );
    expect(jobId.code).toBe("invalid_request");

    const relative = await failureOf(() =>
      verifiedSnapshot(root, randomUUID(), "../../escape", sha256("note")),
    );
    expect(relative.code).toBe("invalid_request");

    const absolute = await failureOf(() =>
      verifiedSnapshot(root, randomUUID(), "/tmp/escape.md", sha256("note")),
    );
    expect(absolute.code).toBe("invalid_request");

    expect(await readdir(root)).toEqual([]);
  });

  it("rejects unsupported source types", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const executable = path.join(sources, "payload.exe");
    const extensionless = path.join(sources, "payload");
    await writeFile(executable, "MZ");
    await writeFile(extensionless, "data");

    expect(
      (await failureOf(() => saveSnapshot(root, randomUUID(), executable)))
        .code,
    ).toBe("unsupported_format");
    expect(
      (await failureOf(() => saveSnapshot(root, randomUUID(), extensionless)))
        .code,
    ).toBe("unsupported_format");
    expect(await readdir(root)).toEqual([]);
  });

  it("returns the verified absolute path for the parser", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const source = path.join(sources, "notes.md");
    await writeFile(source, "# notes");
    const jobId = randomUUID();
    const saved = await saveSnapshot(root, jobId, source);

    const verified = await verifiedSnapshot(
      root,
      jobId,
      saved.extension,
      saved.contentHash,
    );

    expect(path.isAbsolute(verified)).toBe(true);
    expect(verified).toBe(path.join(root, jobId, "snapshot.md"));
    expect(await readFile(verified, "utf8")).toBe("# notes");
    expect(await verifiedSnapshot(root, jobId, ".MD", saved.contentHash)).toBe(
      verified,
    );
  });

  it("reports a missing snapshot without exposing storage paths", async () => {
    const root = await temporaryDirectory("borges-snapshot-");

    const failure = await failureOf(() =>
      verifiedSnapshot(root, randomUUID(), ".md", sha256("missing")),
    );

    expect(failure.code).toBe("snapshot_missing");
    expect(failure.message).not.toContain(root);
  });

  it("reports a tampered snapshot", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const source = path.join(sources, "notes.md");
    await writeFile(source, "# notes");
    const jobId = randomUUID();
    const saved = await saveSnapshot(root, jobId, source);
    await writeFile(path.join(root, jobId, "snapshot.md"), "# tampered");

    const failure = await failureOf(() =>
      verifiedSnapshot(root, jobId, saved.extension, saved.contentHash),
    );

    expect(failure.code).toBe("snapshot_corrupted");
    expect(failure.message).not.toContain(root);
  });

  it("rejects malformed verification inputs", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const jobId = randomUUID();

    expect(
      (
        await failureOf(() =>
          verifiedSnapshot(root, jobId, ".md", "not-a-hash"),
        )
      ).code,
    ).toBe("invalid_request");
    expect(
      (
        await failureOf(() =>
          verifiedSnapshot(root, jobId, ".exe", sha256("x")),
        )
      ).code,
    ).toBe("invalid_request");
    expect(
      (
        await failureOf(() =>
          verifiedSnapshot(root, "not-a-uuid", ".md", sha256("x")),
        )
      ).code,
    ).toBe("invalid_request");
  });

  it("removes snapshots idempotently and keeps foreign files", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const first = path.join(sources, "first.md");
    const second = path.join(sources, "second.md");
    await writeFile(first, "first");
    await writeFile(second, "second");
    const jobId = randomUUID();
    const otherJobId = randomUUID();
    const saved = await saveSnapshot(root, jobId, first);
    await saveSnapshot(root, otherJobId, second);
    const jobDirectory = path.join(root, jobId);
    const foreign = path.join(jobDirectory, "notes.txt");
    await writeFile(foreign, "keep me");

    await removeSnapshot(root, jobId, saved.extension);

    expect(existsSync(path.join(jobDirectory, "snapshot.md"))).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(path.join(root, otherJobId, "snapshot.md"))).toBe(true);

    await expect(
      removeSnapshot(root, jobId, saved.extension),
    ).resolves.toBeUndefined();
    await expect(
      removeSnapshot(root, randomUUID(), ".md"),
    ).resolves.toBeUndefined();

    await rm(foreign);
    await removeSnapshot(root, jobId, ".md");
    expect(existsSync(jobDirectory)).toBe(false);
  });

  it("hashes files for the synchronous ingestion flow", async () => {
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const source = path.join(sources, "notes.md");
    await writeFile(source, "# notes");

    expect(await sha256File(source)).toBe(sha256("# notes"));

    // The synchronous flow keeps raw errno semantics from the original helper.
    const missing = await sha256File(path.join(sources, "ghost.md")).then(
      () => null,
      (error: unknown) => error,
    );
    expect((missing as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(missing).not.toBeInstanceOf(IngestionFailure);
  });

  it("cleans up a snapshot whose copy fails", async () => {
    const root = await temporaryDirectory("borges-snapshot-");
    const sources = await temporaryDirectory("borges-snapshot-source-");
    const jobId = randomUUID();

    const failure = await failureOf(() =>
      saveSnapshot(root, jobId, path.join(sources, "ghost.pdf")),
    );

    expect(failure.code).toBe("snapshot_write_failed");
    expect(failure.message).not.toContain(root);
    expect(existsSync(path.join(root, jobId))).toBe(false);
  });
});
