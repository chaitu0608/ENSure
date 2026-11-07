import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], queries: [] as string[] }));
vi.mock("../src/db", () => ({
  sql: (strings: TemplateStringsArray) => {
    db.queries.push(strings.join("?"));
    return Promise.resolve(db.rows);
  },
}));
const { isVerified } = await import("../src/names");
const { github, validSignature } = await import("../src/github");

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

describe("isVerified re-reads ENS ownership", () => {
  it("is false without a verified challenge", async () => {
    db.rows = [];
    expect(await isVerified("x.eth", "u", async () => A)).toBe(false);
  });
  it("is true while the verified wallet still owns the name", async () => {
    db.rows = [{ wallet: A.toUpperCase().replace("0X", "0x") }];
    expect(await isVerified("x.eth", "u", async () => A)).toBe(true);
  });
  it("is false after the name is transferred", async () => {
    db.rows = [{ wallet: A }];
    expect(await isVerified("x.eth", "u", async () => B)).toBe(false);
  });
  it("is false for an unowned or invalid owner result", async () => {
    db.rows = [{ wallet: A }];
    expect(await isVerified("x.eth", "u", async () => "0x0000000000000000000000000000000000000000")).toBe(false);
    expect(await isVerified("x.eth", "u", async () => "not-an-address")).toBe(false);
  });
});

describe("webhook fails closed", () => {
  const body = '{"ref":"refs/heads/main"}';
  it("never accepts an empty secret, even with a correctly computed empty-key HMAC", () => {
    const forged = `sha256=${createHmac("sha256", "").update(body).digest("hex")}`;
    expect(validSignature("", Buffer.from(body), forged)).toBe(false);
  });
  it("returns 503 when GITHUB_WEBHOOK_SECRET is unset", async () => {
    const previous = process.env.GITHUB_WEBHOOK_SECRET;
    delete process.env.GITHUB_WEBHOOK_SECRET;
    try {
      const forged = `sha256=${createHmac("sha256", "").update(body).digest("hex")}`;
      const res = await github.request("/webhook", { method: "POST", body, headers: { "x-hub-signature-256": forged, "x-github-event": "push" } });
      expect(res.status).toBe(503);
    } finally {
      if (previous !== undefined) process.env.GITHUB_WEBHOOK_SECRET = previous;
    }
  });
  it("returns 401 for a bad signature when configured", async () => {
    process.env.GITHUB_WEBHOOK_SECRET = "s3cret";
    try {
      const res = await github.request("/webhook", { method: "POST", body, headers: { "x-hub-signature-256": "sha256=00", "x-github-event": "push" } });
      expect(res.status).toBe(401);
    } finally {
      delete process.env.GITHUB_WEBHOOK_SECRET;
    }
  });
});
