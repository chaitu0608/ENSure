import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeAbiParameters, encodeEventTopics, hashTypedData, keccak256, namehash, type Address, type Hex, type Log } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildManifest, commitDigest, manifestBytes, manifestDigest } from "@ensure/core/manifest";
import { encodeContenthash } from "@ensure/core/ens";
import { encodeProof, releaseControllerAbi, releaseIdFor, typedPromote, type ControllerRelease, type ControllerTransition, type PromoteAction } from "@ensure/core/release-controller";
import { buildControllerEvent, type ControllerEventDeps, type SourceClient } from "../src/controller";

const CONTROLLER: Address = "0x00000000000000000000000000000000000E05e0";
const TX = `0x${"ab".repeat(32)}` as Hex;
const owner = privateKeyToAccount(`0x${"0".repeat(59)}a11ce`);
const intruder = privateKeyToAccount(`0x${"0".repeat(62)}c1`);
const SITE = "bafybeiccijbeeqscijbeeqscijbeeqscijbeeqscijbeeqscijbeeqscii";
const COMMIT = "a".repeat(40);

async function fixture(opts: { signer?: typeof owner; manifestOverride?: Uint8Array } = {}) {
  const manifest = buildManifest({ repositoryId: "1", repositoryUrl: "https://github.com/x/y", commitSha: COMMIT, workflowRunUrl: "r", siteCid: SITE, buildTools: {}, files: [{ path: "index.html", size: 1, mime: "text/html", sha256: "0".repeat(64) }] });
  const bytes = manifestBytes(manifest);
  const manifestCid = CID.createV1(raw.code, await sha256.digest(bytes)).toString();
  const buildPointer = `ipfs://${manifestCid}`;
  const contenthash = encodeContenthash(SITE);
  const p: PromoteAction = { contenthashHash: keccak256(contenthash), buildPointer, manifestDigest: manifestDigest(bytes), commitDigest: commitDigest(COMMIT), sequence: 6n, expectedCurrentReleaseId: `0x${"00".repeat(32)}`, nonce: 0n, deadline: 10n };
  const digest = hashTypedData(typedPromote(11155111, CONTROLLER, p));
  const signature = await (opts.signer ?? owner).signTypedData(typedPromote(11155111, CONTROLLER, p));
  const releaseId = releaseIdFor({ projectNode: namehash("ensure.eth"), contenthash, buildPointer, manifestDigest: p.manifestDigest, commitDigest: p.commitDigest });
  const transition: ControllerTransition = { sequence: 6n, fromReleaseId: p.expectedCurrentReleaseId, toReleaseId: releaseId, authorizer: owner.address, timestamp: 1n, isRollback: false, actionDigest: digest, proof: encodeProof({ version: 2, action: "promote", domainSeparator: keccak256("0x01"), promote: p, signature }) };
  const release: ControllerRelease = { exists: true, contenthash, buildPointer, manifestDigest: p.manifestDigest, commitDigest: p.commitDigest, approver: owner.address, approvedAt: 1n, firstSequence: 6n };
  const log = {
    address: CONTROLLER,
    topics: encodeEventTopics({ abi: releaseControllerAbi, eventName: "ReleasePromoted", args: { releaseId, previousReleaseId: p.expectedCurrentReleaseId, approver: owner.address } }),
    data: encodeAbiParameters([{ type: "uint64" }, { type: "bytes32" }], [6n, digest]),
    logIndex: 3,
    blockNumber: 100n,
    transactionHash: TX,
  } as unknown as Log;
  const state = { owner: owner.address as Address, pointer: CONTROLLER as string, receiptStatus: "success" as "success" | "reverted", latest: 105n, transition, release, logs: [log] };
  const source: SourceClient = {
    getChainId: async () => 11155111,
    getBlockNumber: async () => state.latest,
    getTransactionReceipt: async () => ({ status: state.receiptStatus, blockNumber: 100n, logs: state.logs }),
    getCode: async ({ address }) => address.toLowerCase() === CONTROLLER.toLowerCase() ? "0x6001" : undefined,
    readContract: async ({ functionName }) => {
      switch (functionName) {
        case "projectNode": return namehash("ensure.eth");
        case "baselineSequence": return 5n;
        case "getTransition": return state.transition;
        case "getRelease": return state.release;
        case "currentOwner": return state.owner;
        default: throw new Error(functionName);
      }
    },
  };
  const deps: ControllerEventDeps = { readControllerPointer: async () => state.pointer, fetchIpfs: async () => opts.manifestOverride ?? bytes, confirmations: 2 };
  const input = { projectName: "ensure.eth", projectNode: namehash("ensure.eth"), controllerAddress: CONTROLLER, transactionHash: TX };
  return { source, deps, input, state, manifestCid, releaseId };
}

describe("buildControllerEvent (v2 controller → Arkiv)", () => {
  it("builds a validated PROMOTED record", async () => {
    const f = await fixture();
    const event = await buildControllerEvent(f.source, f.deps, f.input);
    expect(event).toMatchObject({ eventType: "PROMOTED", releaseId: f.releaseId, commitSha: COMMIT, manifestCid: f.manifestCid, siteCid: SITE, sourceLogIndex: 3, sourceBlock: 100n });
    expect(event.fromReleaseId).toBeUndefined();
  });

  it.each([
    ["wrong ensure.controller pointer", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.pointer = "0x0000000000000000000000000000000000000001"; }, /ensure.controller/],
    ["failed transaction", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.receiptStatus = "reverted"; }, /failed/],
    ["too few confirmations", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.latest = 100n; }, /confirmed/],
    ["no release event", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.logs = []; }, /exactly one/],
    ["transition mismatch", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.transition = { ...f.state.transition, actionDigest: keccak256("0x02") }; }, /recorded transition/],
    ["owner changed before block", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.owner = intruder.address; }, /project owner/],
    ["stored digest mismatch", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.release = { ...f.state.release, manifestDigest: keccak256("0x03") }; }, /Manifest digest/],
  ])("rejects %s", async (_label, mutate, message) => {
    const f = await fixture();
    mutate(f);
    await expect(buildControllerEvent(f.source, f.deps, f.input)).rejects.toThrow(message);
  });

  it("rejects a signature that is not the owner's", async () => {
    const f = await fixture({ signer: intruder });
    await expect(buildControllerEvent(f.source, f.deps, f.input)).rejects.toThrow(/signed by/);
  });

  it("rejects gateway bytes that do not match the build pointer CID", async () => {
    const f = await fixture({ manifestOverride: new TextEncoder().encode("{}") });
    await expect(buildControllerEvent(f.source, f.deps, f.input)).rejects.toThrow(/do not match the build pointer/);
  });
});
