import { describe, expect, it } from "vitest";
import { domainSeparator, hashTypedData, hexToString, keccak256, namehash, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ERC1271_MAGIC_VALUE,
  controllerDomain,
  encodeProof,
  releaseIdFor,
  typedPromote,
  typedRollback,
  type ControllerRelease,
  type ControllerTransition,
  type PromoteAction,
} from "../src/release-controller";
import { ReleaseIntegrityError, verifyControllerState, type ControllerReader } from "../src/release-verify";

const CHAIN = 11155111;
const CONTROLLER: Address = "0x00000000000000000000000000000000000E05e0";
const PROD: Address = "0x114BcCDDF4B2D33f50C215f57455b0341fEE3Bb7";
const PREVIEW: Address = "0x75b4dCA2604585c81ce4E24c9879E1aBF1514Bcf";
const SAFE: Address = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe";
const owner = privateKeyToAccount(`0x${"0".repeat(59)}a11ce`);
const intruder = privateKeyToAccount(`0x${"0".repeat(62)}c1`);
const BUILD = hexToString("0x697066733a2f2f6261666b72656961616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161");
const CONTENTHASH = `0xe30101701220${"00".repeat(31)}01` as Hex;
const ZERO = `0x${"00".repeat(32)}` as Hex;

type World = {
  owner: Address;
  code: Record<string, Hex>;
  release: ControllerRelease;
  transition: ControllerTransition;
  currentId: Hex;
  lastSequence: bigint;
  separator: Hex;
  safeAnswer?: Hex | "revert";
  records: { contenthash: Hex; release: string; manifest: string; approval: string; build: string };
};

async function world(opts: { signer?: typeof owner; ownerAddress?: Address; rollback?: boolean } = {}): Promise<World> {
  const signer = opts.signer ?? owner;
  const ownerAddress = opts.ownerAddress ?? owner.address;
  const p: PromoteAction = {
    contenthashHash: keccak256(CONTENTHASH),
    buildPointer: BUILD,
    manifestDigest: keccak256(toBytes("manifest")),
    commitDigest: keccak256(toBytes("commit")),
    sequence: 6n,
    expectedCurrentReleaseId: ZERO,
    nonce: 0n,
    deadline: 1_800_000_900n,
  };
  const separator = domainSeparator({ domain: controllerDomain(CHAIN, CONTROLLER) });
  const id = releaseIdFor({ projectNode: namehash("ensure.eth"), contenthash: CONTENTHASH, buildPointer: BUILD, manifestDigest: p.manifestDigest, commitDigest: p.commitDigest });
  const release: ControllerRelease = { exists: true, contenthash: CONTENTHASH, buildPointer: BUILD, manifestDigest: p.manifestDigest, commitDigest: p.commitDigest, approver: ownerAddress, approvedAt: 1n, firstSequence: 6n };
  let proof: Hex;
  let transition: ControllerTransition;
  if (opts.rollback) {
    const rb = { targetReleaseId: id, sequence: 8n, expectedCurrentReleaseId: keccak256(toBytes("B")), nonce: 2n, deadline: 5n };
    const signature = await signer.signTypedData(typedRollback(CHAIN, CONTROLLER, rb));
    proof = encodeProof({ version: 2, action: "rollback", domainSeparator: separator, rollback: rb, signature });
    transition = { sequence: 8n, fromReleaseId: rb.expectedCurrentReleaseId, toReleaseId: id, authorizer: ownerAddress, timestamp: 9n, isRollback: true, actionDigest: hashTypedData(typedRollback(CHAIN, CONTROLLER, rb)), proof };
  } else {
    const signature = await signer.signTypedData(typedPromote(CHAIN, CONTROLLER, p));
    proof = encodeProof({ version: 2, action: "promote", domainSeparator: separator, promote: p, signature });
    transition = { sequence: 6n, fromReleaseId: ZERO, toReleaseId: id, authorizer: ownerAddress, timestamp: 9n, isRollback: false, actionDigest: hashTypedData(typedPromote(CHAIN, CONTROLLER, p)), proof };
  }
  return {
    owner: ownerAddress,
    code: { [CONTROLLER.toLowerCase()]: "0x60016001" },
    release,
    transition,
    currentId: id,
    lastSequence: transition.sequence,
    separator,
    records: { contenthash: CONTENTHASH, release: transition.sequence.toString(), manifest: BUILD, approval: proof, build: BUILD },
  };
}

function reader(w: World): ControllerReader {
  return {
    getCode: async ({ address }) => w.code[address.toLowerCase()],
    readContract: async ({ address, functionName }) => {
      if (address.toLowerCase() === SAFE.toLowerCase() && functionName === "isValidSignature") {
        if (w.safeAnswer === "revert") throw new Error("revert");
        return w.safeAnswer ?? ERC1271_MAGIC_VALUE;
      }
      switch (functionName) {
        case "currentOwner": return w.owner;
        case "currentReleaseId": return w.currentId;
        case "lastSequence": return w.lastSequence;
        case "domainSeparator": return w.separator;
        case "transitionCount": return 1n;
        case "productionResolver": return PROD;
        case "previewResolver": return PREVIEW;
        case "projectNode": return namehash("ensure.eth");
        case "getTransition": return w.transition;
        case "getRelease": return w.release;
        default: throw new Error(`unexpected ${functionName}`);
      }
    },
  };
}

const run = (w: World, expectedOwner: Address = w.owner) => verifyControllerState(reader(w), {
  controller: CONTROLLER, chainId: CHAIN, projectName: "ensure.eth", expectedOwner, prodResolver: PROD, previewResolver: PREVIEW, records: w.records,
});

describe("verifyControllerState", () => {
  it("accepts an untampered EOA promotion", async () => {
    const w = await world();
    const result = await run(w);
    expect(result).toMatchObject({ action: "promote", sequence: 6n, signatureKind: "eoa", releaseId: w.currentId, buildPointer: BUILD });
  });

  it("accepts an untampered rollback", async () => {
    const result = await run(await world({ rollback: true }));
    expect(result).toMatchObject({ action: "rollback", sequence: 8n });
  });

  it("accepts a Safe (ERC-1271) owner and rejects a wrong magic value or revert", async () => {
    const w = await world({ ownerAddress: SAFE });
    w.code[SAFE.toLowerCase()] = "0x6001";
    expect((await run(w)).signatureKind).toBe("erc1271");
    w.safeAnswer = "0xffffffff";
    await expect(run(w)).rejects.toThrow(/magic value/);
    w.safeAnswer = "revert";
    await expect(run(w)).rejects.toThrow(/reverted/);
  });

  const tampers: Array<[string, (w: World) => void, RegExp]> = [
    ["production contenthash", (w) => { w.records.contenthash = `0xe30101701220${"00".repeat(31)}02`; }, /contenthash differs/],
    ["ensure.release", (w) => { w.records.release = "7"; }, /ensure.release/],
    ["ensure.build", (w) => { w.records.build = BUILD.replace(/a$/, "q"); }, /ensure.build/],
    ["ensure.approval", (w) => { const a = w.records.approval; const i = 200; w.records.approval = `${a.slice(0, i)}${a[i] === "f" ? "e" : "f"}${a.slice(i + 1)}`; }, /ensure.approval/],
    ["release fields vs id", (w) => { w.release.manifestDigest = keccak256(toBytes("other")); }, /release ID|Signed promotion/],
    ["domain separator", (w) => { w.separator = keccak256(toBytes("x")); }, /domain/],
    ["action digest", (w) => { w.transition.actionDigest = keccak256(toBytes("x")); }, /digest/],
    ["transition target", (w) => { w.transition.toReleaseId = keccak256(toBytes("x")); }, /transition/],
    ["missing release", (w) => { w.release.exists = false; }, /not a recorded release/],
    ["controller owner", (w) => { w.owner = intruder.address; }, /Controller sees owner/],
  ];
  it.each(tampers)("rejects tampered %s", async (_label, mutate, message) => {
    const w = await world();
    mutate(w);
    await expect(run(w, owner.address)).rejects.toThrow(message);
  });

  it("rejects a signature from someone other than the owner", async () => {
    const w = await world({ signer: intruder });
    await expect(run(w)).rejects.toThrow(/signed by/);
  });

  it("rejects a release authorized by a previous owner", async () => {
    const w = await world();
    w.owner = intruder.address;
    await expect(run(w, intruder.address)).rejects.toBeInstanceOf(ReleaseIntegrityError);
  });

  it("rejects a missing controller deployment", async () => {
    const w = await world();
    w.code = {};
    await expect(run(w)).rejects.toThrow(/No contract code/);
  });
});
