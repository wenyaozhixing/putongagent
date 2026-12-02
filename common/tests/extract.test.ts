import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { converterFor, extractText } from "../server/extract.js";

const run = promisify(execFile);

// Detected at module scope, not in beforeAll: `skipIf` is evaluated while the suite is collected.
const hasOffice = await run("soffice", ["--version"], { timeout: 60_000 }).then(() => true).catch(() => false);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "extract-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("converterFor", () => {
  it("routes office documents to the office converter", () => {
    for (const name of ["a.docx", "a.doc", "a.pptx", "a.ppt", "a.xlsx", "a.xls", "a.odt", "a.ods", "a.odp"]) {
      expect(converterFor(name)).toBe("office");
    }
  });

  it("routes pdf to pdftotext", () => {
    expect(converterFor("a.pdf")).toBe("pdf");
  });

  it("asks for nothing on formats that are already text, or that we cannot read", () => {
    for (const name of ["a.txt", "a.md", "a.csv", "a.json", "a.png", "a.zip", "noextension"]) {
      expect(converterFor(name)).toBeNull();
    }
  });

  it("is case insensitive", () => {
    expect(converterFor("A.DOCX")).toBe("office");
    expect(converterFor("A.PDF")).toBe("pdf");
  });
});

describe("extractText", () => {
  it("skips formats that need no extraction", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "notes.md");
    await writeFile(file, "# hello");
    expect(await extractText(file, "notes.md")).toBeNull();
  });

  it("returns null instead of throwing when the file is missing", async () => {
    // Exercises the converter-failure path: the upload must survive a converter that cannot run.
    expect(await extractText("/nonexistent/missing.docx", "missing.docx")).toBeNull();
  }, 60_000);

  it.skipIf(!hasOffice)("returns null when the conversion yields nothing usable", async () => {
    // LibreOffice is lenient — it will convert a file that is not really a docx — so this checks the
    // empty-result branch rather than a rejection.
    const dir = await tempDir();
    const file = path.join(dir, "empty.docx");
    await writeFile(file, "");
    expect(await extractText(file, "empty.docx")).toBeNull();
  }, 60_000);

  it.skipIf(!hasOffice)("extracts real text out of a real docx", async () => {
    const dir = await tempDir();
    const source = path.join(dir, "source.txt");
    await writeFile(source, "季度目标是增长百分之二十", "utf8");
    await run("soffice", ["--headless", `-env:UserInstallation=file://${path.join(dir, "profile")}`, "--convert-to", "docx", "--outdir", dir, source], { timeout: 60_000 });

    const docx = path.join(dir, "source.docx");
    expect((await readFile(docx)).length).toBeGreaterThan(0);

    expect(await extractText(docx, "source.docx")).toContain("季度目标是增长百分之二十");
  }, 120_000);
});
