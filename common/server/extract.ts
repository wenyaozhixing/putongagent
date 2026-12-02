import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const CONVERT_TIMEOUT_MS = 15_000;

/**
 * Which converter turns a file into plain text. Formats absent from this table are either already
 * text (nothing to extract) or unreadable to us.
 */
type Converter = "office" | "pdf";

const CONVERTER_BY_EXTENSION: Record<string, Converter> = {
  ".doc": "office",
  ".docx": "office",
  ".ppt": "office",
  ".pptx": "office",
  ".xls": "office",
  ".xlsx": "office",
  ".odt": "office",
  ".ods": "office",
  ".odp": "office",
  ".pdf": "pdf",
};

export function converterFor(fileName: string): Converter | null {
  return CONVERTER_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? null;
}

/**
 * Best-effort plain text for an uploaded file, so the Agent has something it can read directly.
 *
 * Returns null when the format needs no extraction, when the converter is not installed, or when it
 * fails or times out. The original file is kept either way, so a null only costs convenience — the
 * Agent can still fall back to its own tools. Nothing here ever parses what the Agent produces.
 */
export async function extractText(sourcePath: string, fileName: string): Promise<string | null> {
  const converter = converterFor(fileName);
  if (!converter) return null;
  const workDir = await mkdtemp(path.join(os.tmpdir(), "attachment-extract-"));
  try {
    const text = converter === "office"
      ? await convertWithOffice(sourcePath, workDir)
      : await convertWithPdftotext(sourcePath, workDir);
    return text?.trim() ? text : null;
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function convertWithOffice(sourcePath: string, workDir: string): Promise<string | null> {
  // LibreOffice refuses to share a user profile between concurrent runs, so each call gets its own.
  const profile = path.join(workDir, "profile");
  await run(
    "soffice",
    ["--headless", `-env:UserInstallation=file://${profile}`, "--convert-to", "txt:Text", "--outdir", workDir, sourcePath],
    { timeout: CONVERT_TIMEOUT_MS },
  );
  const produced = path.join(workDir, `${path.basename(sourcePath, path.extname(sourcePath))}.txt`);
  return readFile(produced, "utf8");
}

async function convertWithPdftotext(sourcePath: string, workDir: string): Promise<string | null> {
  const produced = path.join(workDir, "out.txt");
  await run("pdftotext", ["-enc", "UTF-8", sourcePath, produced], { timeout: CONVERT_TIMEOUT_MS });
  return readFile(produced, "utf8");
}
