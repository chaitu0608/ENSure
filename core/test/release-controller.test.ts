import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  hashTypedData,
  hexToString,
  keccak256,
  namehash,
  toBytes,
  toEventSelector,
  toFunctionSelector,
  type AbiEvent,
  type AbiFunction,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  decodeProof,
  encodeProof,
  isControllerProof,
  isValidBuildPointer,
  isValidReleaseContenthash,
  promoteCalldata,
  releaseControllerAbi,
  rollbackCalldata,
  releaseIdFor,
  typedPromote,
  typedRollback,
  type PromoteAction,
} from "../src/release-controller";

// Same fixture values as test_crossLanguageVectors in contracts/test/ENSureReleaseController.t.sol.
const CONTROLLER = "0x00000000000000000000000000000000000E05e0";
const BUILD_A = hexToString("0x697066733a2f2f6261666b72656961616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161");
const CH_1 = `0xe30101701220${"00".repeat(31)}01` as Hex;
const promote: PromoteAction = {
  contenthashHash: keccak256(CH_1),
  buildPointer: BUILD_A,
  manifestDigest: keccak256(toBytes("manifest-A")),
  commitDigest: keccak256(toBytes("commit-A")),
  sequence: 6n,
  expectedCurrentReleaseId: `0x${"00".repeat(32)}`,
  nonce: 0n,
  deadline: 1_800_000_900n,
};

describe("release controller v2 protocol", () => {
  it("matches the Solidity Promote, Rollback and release-id vectors", () => {
    expect(hashTypedData(typedPromote(11155111, CONTROLLER, promote))).toBe("0x25e437dde955e69657629c2d37cd0d2a73e2571ea17cc7bf4ff0113b3f1c291a");
    expect(hashTypedData(typedRollback(11155111, CONTROLLER, {
      targetReleaseId: keccak256(toBytes("A")),
      sequence: 7n,
      expectedCurrentReleaseId: keccak256(toBytes("B")),
      nonce: 1n,
      deadline: 1_800_000_900n,
    }))).toBe("0x58a30ef7584d6681db10ed0b71af91822bc5ff443e7c436d2dd121431d320440");
    expect(releaseIdFor({
      projectNode: namehash("ensure.eth"),
      contenthash: CH_1,
      buildPointer: BUILD_A,
      manifestDigest: promote.manifestDigest,
      commitDigest: promote.commitDigest,
    })).toBe("0x4e01ae46fba37f4a0a9bbfd4ab4394ceb7b9d31a033140742aafe8835d8254fe");
  });

  it("binds the domain to chain, contract and version", () => {
    const base = hashTypedData(typedPromote(11155111, CONTROLLER, promote));
    expect(hashTypedData(typedPromote(1, CONTROLLER, promote))).not.toBe(base);
    expect(hashTypedData(typedPromote(11155111, "0x00000000000000000000000000000000000E05e1", promote))).not.toBe(base);
    const otherVersion = typedPromote(11155111, CONTROLLER, promote);
    expect(hashTypedData({ ...otherVersion, domain: { ...otherVersion.domain, version: "1" } })).not.toBe(base);
  });

  it("round-trips promote and rollback proofs and rejects non-canonical input", async () => {
    const account = privateKeyToAccount(`0x${"0".repeat(59)}a11ce`);
    const signature = await account.signTypedData(typedPromote(11155111, CONTROLLER, promote));
    const domainSeparator = keccak256(toBytes("domain"));
    const encoded = encodeProof({ version: 2, action: "promote", domainSeparator, promote, signature });
    const decoded = decodeProof(encoded);
    expect(decoded.action).toBe("promote");
    if (decoded.action !== "promote") throw new Error("unreachable");
    expect(decoded.promote).toEqual(promote);
    expect(decoded.signature).toBe(signature);
    expect(decoded.domainSeparator).toBe(domainSeparator);

    const rollback = { targetReleaseId: keccak256(toBytes("A")), sequence: 9n, expectedCurrentReleaseId: keccak256(toBytes("B")), nonce: 3n, deadline: 5n };
    const rb = decodeProof(encodeProof({ version: 2, action: "rollback", domainSeparator, rollback, signature: "0x" }));
    expect(rb.action === "rollback" && rb.rollback).toEqual(rollback);

    expect(() => decodeProof(encoded.toUpperCase().replace("0X", "0x"))).toThrow(/lower-case/);
    expect(() => decodeProof(`${encoded}00`)).toThrow();
    expect(() => decodeProof('{"core":{}}')).toThrow();
    const wrongVersion = `0x${"0".repeat(63)}3${encoded.slice(66)}` as Hex;
    expect(() => decodeProof(wrongVersion)).toThrow(/version 3/);
  });

  it("classifies v1 envelopes and v2 proofs", () => {
    expect(isControllerProof("0xabcd")).toBe(true);
    expect(isControllerProof('{"core":{}}')).toBe(false);
    expect(isControllerProof(undefined)).toBe(false);
  });

  it("mirrors the contract's build-pointer and contenthash validation", () => {
    expect(isValidBuildPointer(BUILD_A)).toBe(true);
    expect(isValidBuildPointer("ipfs://bafybeiccijbeeqscijbeeqscijbeeqscijbeeqscijbeeqscijbeeqscii")).toBe(true);
    expect(isValidBuildPointer(`${BUILD_A}a`)).toBe(false);
    expect(isValidBuildPointer(BUILD_A.replace("ipfs://", "ipns://"))).toBe(false);
    expect(isValidBuildPointer(`ipfs://bafkreiz${"a".repeat(51)}`)).toBe(false); // first char out of range
    expect(isValidBuildPointer(`ipfs://bafkrei${"a".repeat(51)}b`)).toBe(false); // non-canonical padding
    expect(isValidBuildPointer(`ipfs://bafkrei${"a".repeat(51)}A`)).toBe(false);
    expect(isValidReleaseContenthash(CH_1)).toBe(true);
    expect(isValidReleaseContenthash(`0xe30101551220${"ab".repeat(32)}`)).toBe(true);
    expect(isValidReleaseContenthash(`0xe50101701220${"ab".repeat(32)}`)).toBe(false);
    expect(isValidReleaseContenthash(`0xe30101711220${"ab".repeat(32)}`)).toBe(false);
  });

  it("encodes promote/rollback calldata that decodes back to the same arguments", async () => {
    const { decodeFunctionData } = await import("viem");
    const data = promoteCalldata(CH_1, promote, "0x");
    const decoded = decodeFunctionData({ abi: releaseControllerAbi, data });
    expect(decoded.functionName).toBe("promote");
    expect(decoded.args).toEqual([CH_1, promote, "0x"]);
    const rollback = { targetReleaseId: keccak256(toBytes("A")), sequence: 2n, expectedCurrentReleaseId: keccak256(toBytes("B")), nonce: 1n, deadline: 3n };
    const rb = decodeFunctionData({ abi: releaseControllerAbi, data: rollbackCalldata(rollback, "0x1234") });
    expect(rb.functionName).toBe("rollback");
    expect(rb.args).toEqual([rollback, "0x1234"]);
  });

  const artifact = "contracts/out/ENSureReleaseController.sol/ENSureReleaseController.json";
  it.skipIf(!existsSync(artifact))("matches the compiled contract ABI (run forge build first)", () => {
    const compiled = JSON.parse(readFileSync(artifact, "utf8")).abi as Array<{ type: string } & Record<string, unknown>>;
    const sig = (item: { type: string } & Record<string, unknown>) =>
      item.type === "function" ? toFunctionSelector(item as unknown as AbiFunction)
        : item.type === "event" ? toEventSelector(item as unknown as AbiEvent)
          : item.type === "error" ? toFunctionSelector({ ...(item as object), type: "function", outputs: [], stateMutability: "view" } as unknown as AbiFunction)
            : undefined;
    const compiledSigs = new Map(compiled.map((item) => [`${item.type}:${sig(item)}`, item]));
    for (const item of releaseControllerAbi) {
      if (item.type !== "function" && item.type !== "event" && item.type !== "error") continue;
      const key = `${item.type}:${sig(item as never)}`;
      expect(compiledSigs.has(key), `${item.type} ${"name" in item ? item.name : ""} missing from compiled ABI`).toBe(true);
      if (item.type === "function") {
        const compiledItem = compiledSigs.get(key) as unknown as AbiFunction;
        expect(JSON.stringify(compiledItem.outputs.map((o) => o.type))).toBe(JSON.stringify(item.outputs.map((o) => o.type)));
        expect(compiledItem.stateMutability).toBe(item.stateMutability);
      }
    }
    const ours = new Set(releaseControllerAbi.map((item) => `${item.type}:${sig(item as never)}`));
    for (const item of compiled.filter((entry) => entry.type === "event" || entry.type === "error")) {
      expect(ours.has(`${item.type}:${sig(item)}`), `${item.type} ${String(item.name)} not in shared ABI`).toBe(true);
    }
  });
});
