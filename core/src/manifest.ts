// Canonical release manifest. Browser-safe: no fs.
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { keccak256, toBytes, type Hex } from "viem";

export type FileEntry = { path: string; size: number; mime: string; sha256: string };
export type Manifest = {
  schemaVersion: 1;
  repositoryId: string;
  repositoryUrl: string;
  commitSha: string;
  workflowRunUrl: string;
  siteCid: string;
  buildTools: Record<string, string>;
  files: FileEntry[];
};

const MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", map: "application/json", txt: "text/plain", xml: "application/xml",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf",
  wasm: "application/wasm", pdf: "application/pdf", webmanifest: "application/manifest+json",
};

export const mimeFor = (path: string) =>
  MIME[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

export function checkPath(path: string): void {
  const bad =
    !path || path.startsWith("/") || path.includes("\\") || path.normalize("NFC") !== path ||
    path.split("/").some((s) => s === "" || s === "." || s === "..");
  if (bad) throw new Error(`bad path: ${JSON.stringify(path)}`);
}

export function canonicalize(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error("bad number");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalize).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`).join(",")}}`;
  }
  throw new Error("bad value");
}

export function hashFiles(files: { path: string; bytes: Uint8Array }[]): FileEntry[] {
  return files
    .map(({ path, bytes }) => {
      checkPath(path);
      return { path, size: bytes.length, mime: mimeFor(path), sha256: bytesToHex(sha256(bytes)) };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function buildManifest(m: Omit<Manifest, "schemaVersion">): Manifest {
  if (!/^[0-9a-f]{40}$/.test(m.commitSha)) throw new Error("commitSha must be 40 lowercase hex");
  const seen = new Set<string>();
  for (const f of m.files) {
    checkPath(f.path);
    if (seen.has(f.path)) throw new Error(`duplicate path: ${f.path}`);
    seen.add(f.path);
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`bad sha256: ${f.path}`);
  }
  return { schemaVersion: 1, ...m, files: [...m.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

export const manifestBytes = (m: Manifest) => new TextEncoder().encode(canonicalize(m));
export const manifestDigest = (b: Uint8Array): Hex => keccak256(b);
export const commitDigest = (sha: string): Hex => keccak256(toBytes(sha));

const MANIFEST_KEYS = ["buildTools", "commitSha", "files", "repositoryId", "repositoryUrl", "schemaVersion", "siteCid", "workflowRunUrl"].join(",");
const FILE_KEYS = ["mime", "path", "sha256", "size"].join(",");
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Runtime schema check for untrusted manifest JSON. Throws with the first violation. */
export function validateManifest(value: unknown): Manifest {
  if (!isRecord(value)) throw new Error("manifest must be a JSON object");
  if (Object.keys(value).sort().join(",") !== MANIFEST_KEYS) throw new Error("manifest has missing or unexpected fields");
  if (value.schemaVersion !== 1) throw new Error("unsupported manifest schemaVersion");
  for (const key of ["repositoryId", "repositoryUrl", "workflowRunUrl", "siteCid"] as const) {
    if (typeof value[key] !== "string") throw new Error(`manifest ${key} must be a string`);
  }
  if (!value.siteCid) throw new Error("manifest siteCid is empty");
  if (typeof value.commitSha !== "string" || !/^[0-9a-f]{40}$/.test(value.commitSha)) throw new Error("commitSha must be 40 lowercase hex");
  if (!isRecord(value.buildTools) || Object.values(value.buildTools).some((v) => typeof v !== "string")) {
    throw new Error("manifest buildTools must map names to version strings");
  }
  if (!Array.isArray(value.files) || value.files.length === 0) throw new Error("manifest has no files");
  let previous: string | undefined;
  for (const file of value.files) {
    if (!isRecord(file) || Object.keys(file).sort().join(",") !== FILE_KEYS) throw new Error("manifest file entry has missing or unexpected fields");
    if (typeof file.path !== "string") throw new Error("manifest file path must be a string");
    checkPath(file.path);
    if (previous !== undefined && !(previous < file.path)) throw new Error(`manifest files are unsorted or repeat ${file.path}`);
    previous = file.path;
    if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`bad size: ${file.path}`);
    if (typeof file.mime !== "string" || !file.mime) throw new Error(`bad mime: ${file.path}`);
    if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`bad sha256: ${file.path}`);
  }
  return value as Manifest;
}

/** Parses bytes and rejects anything that isn't exactly canonical and schema-valid. */
export function parseManifest(bytes: Uint8Array): Manifest {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const m = JSON.parse(text);
  if (canonicalize(m) !== text) throw new Error("manifest is not canonical");
  return validateManifest(m);
}
