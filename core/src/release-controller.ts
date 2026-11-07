// ENSureReleaseController v2 protocol definitions. Browser-safe: viem only, no fs or keys.
// Single source of truth for the web app, Sepolia tools and the Arkiv mirror. Every value
// here mirrors contracts/src/ENSureReleaseController.sol and is pinned by test vectors in
// core/test/release-controller.test.ts and contracts/test/ENSureReleaseController.t.sol.
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  toBytes,
  type Address,
  type Hex,
  type TypedDataDomain,
} from "viem";

export const CONTROLLER_PROTOCOL_VERSION = 2 as const;
export const CONTROLLER_DOMAIN_NAME = "ENSureReleaseController";
export const CONTROLLER_DOMAIN_VERSION = "2";
export const ERC1271_MAGIC_VALUE = "0x1626ba7e" as const;
export const PROOF_ACTION = { PROMOTE: 1, ROLLBACK: 2 } as const;
export const RELEASE_KEYS = {
  release: "ensure.release",
  manifest: "ensure.manifest",
  approval: "ensure.approval",
  build: "ensure.build",
} as const;

export const releaseControllerAbi = parseAbi([
  "struct Promote { bytes32 contenthashHash; string buildPointer; bytes32 manifestDigest; bytes32 commitDigest; uint64 sequence; bytes32 expectedCurrentReleaseId; uint256 nonce; uint256 deadline; }",
  "struct Rollback { bytes32 targetReleaseId; uint64 sequence; bytes32 expectedCurrentReleaseId; uint256 nonce; uint256 deadline; }",
  "struct Release { bool exists; bytes contenthash; string buildPointer; bytes32 manifestDigest; bytes32 commitDigest; address approver; uint64 approvedAt; uint64 firstSequence; }",
  "struct Transition { uint64 sequence; bytes32 fromReleaseId; bytes32 toReleaseId; address authorizer; uint64 timestamp; bool isRollback; bytes32 actionDigest; bytes proof; }",
  "function currentOwner() view returns (address)",
  "function domainSeparator() view returns (bytes32)",
  "function hashPromote(Promote p) view returns (bytes32)",
  "function hashRollback(Rollback r) view returns (bytes32)",
  "function promote(bytes contenthashBytes, Promote p, bytes signature) returns (bytes32)",
  "function rollback(Rollback r, bytes signature)",
  "function pause()",
  "function unpause()",
  "function cancelNonce(uint256 newNonce)",
  "function getRelease(bytes32 releaseId) view returns (Release)",
  "function transitionCount() view returns (uint256)",
  "function getTransition(uint256 index) view returns (Transition)",
  "function currentReleaseId() view returns (bytes32)",
  "function lastSequence() view returns (uint64)",
  "function baselineSequence() view returns (uint64)",
  "function nonces(address owner) view returns (uint256)",
  "function paused() view returns (bool)",
  "function projectNode() view returns (bytes32)",
  "function prodNode() view returns (bytes32)",
  "function previewNode() view returns (bytes32)",
  "function productionResolver() view returns (address)",
  "function previewResolver() view returns (address)",
  "function productionRegistry() view returns (address)",
  "event ReleasePromoted(bytes32 indexed releaseId, bytes32 indexed previousReleaseId, address indexed approver, uint64 sequence, bytes32 actionDigest)",
  "event ReleaseRolledBack(bytes32 indexed releaseId, bytes32 indexed fromReleaseId, address indexed approver, uint64 sequence, bytes32 actionDigest)",
  "event Paused(address indexed owner)",
  "event Unpaused(address indexed owner)",
  "event NonceCancelled(address indexed owner, uint256 previousNonce, uint256 newNonce)",
  "error WrongChain()",
  "error InvalidConfig()",
  "error NotOwner()",
  "error InvalidOwnerContext()",
  "error InvalidSignature()",
  "error InvalidNonce()",
  "error ApprovalExpired()",
  "error InvalidSequence()",
  "error CurrentReleaseMismatch()",
  "error ResolverMismatch()",
  "error PreviewContenthashMismatch()",
  "error PreviewBuildMismatch()",
  "error InvalidArtifact()",
  "error ReleaseExists()",
  "error UnknownRelease()",
  "error PromotionsPaused()",
  "error InvalidPauseState()",
  "error WriteVerificationFailed()",
  "error Reentrancy()",
]);

export const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

export type PromoteAction = {
  contenthashHash: Hex;
  buildPointer: string;
  manifestDigest: Hex;
  commitDigest: Hex;
  sequence: bigint;
  expectedCurrentReleaseId: Hex;
  nonce: bigint;
  deadline: bigint;
};

export type RollbackAction = {
  targetReleaseId: Hex;
  sequence: bigint;
  expectedCurrentReleaseId: Hex;
  nonce: bigint;
  deadline: bigint;
};

export type ControllerRelease = {
  exists: boolean;
  contenthash: Hex;
  buildPointer: string;
  manifestDigest: Hex;
  commitDigest: Hex;
  approver: Address;
  approvedAt: bigint;
  firstSequence: bigint;
};

export type ControllerTransition = {
  sequence: bigint;
  fromReleaseId: Hex;
  toReleaseId: Hex;
  authorizer: Address;
  timestamp: bigint;
  isRollback: boolean;
  actionDigest: Hex;
  proof: Hex;
};

export const promoteTypes = {
  Promote: [
    { name: "contenthashHash", type: "bytes32" },
    { name: "buildPointer", type: "string" },
    { name: "manifestDigest", type: "bytes32" },
    { name: "commitDigest", type: "bytes32" },
    { name: "sequence", type: "uint64" },
    { name: "expectedCurrentReleaseId", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const rollbackTypes = {
  Rollback: [
    { name: "targetReleaseId", type: "bytes32" },
    { name: "sequence", type: "uint64" },
    { name: "expectedCurrentReleaseId", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export function controllerDomain(chainId: number, verifyingContract: Address): TypedDataDomain {
  return { name: CONTROLLER_DOMAIN_NAME, version: CONTROLLER_DOMAIN_VERSION, chainId, verifyingContract };
}

export function typedPromote(chainId: number, controller: Address, message: PromoteAction) {
  return { domain: controllerDomain(chainId, controller), types: promoteTypes, primaryType: "Promote" as const, message };
}

export function typedRollback(chainId: number, controller: Address, message: RollbackAction) {
  return { domain: controllerDomain(chainId, controller), types: rollbackTypes, primaryType: "Rollback" as const, message };
}

/** Same derivation as the contract: keccak256(abi.encode(projectNode, contenthashHash, keccak(buildPointer), manifestDigest, commitDigest)). */
export function releaseIdFor(input: {
  projectNode: Hex;
  contenthash: Hex;
  buildPointer: string;
  manifestDigest: Hex;
  commitDigest: Hex;
}): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
    [input.projectNode, keccak256(input.contenthash), keccak256(toBytes(input.buildPointer)), input.manifestDigest, input.commitDigest],
  ));
}

const promoteTuple = { type: "tuple", components: promoteTypes.Promote } as const;
const rollbackTuple = { type: "tuple", components: rollbackTypes.Rollback } as const;
const proofHeader = [{ type: "uint8" }, { type: "uint8" }, { type: "bytes32" }] as const;

export type DecodedProof =
  | { version: 2; action: "promote"; domainSeparator: Hex; promote: PromoteAction; signature: Hex }
  | { version: 2; action: "rollback"; domainSeparator: Hex; rollback: RollbackAction; signature: Hex };

/** Encodes exactly as the contract's abi.encode(uint8(2), uint8(action), domainSeparator(), struct, signature). */
export function encodeProof(proof: DecodedProof): Hex {
  if (proof.action === "promote") {
    return encodeAbiParameters([...proofHeader, promoteTuple, { type: "bytes" }], [2, PROOF_ACTION.PROMOTE, proof.domainSeparator, proof.promote, proof.signature]);
  }
  return encodeAbiParameters([...proofHeader, rollbackTuple, { type: "bytes" }], [2, PROOF_ACTION.ROLLBACK, proof.domainSeparator, proof.rollback, proof.signature]);
}

/** Decodes the ensure.approval text written by a v2 controller. Throws on any other format. */
export function decodeProof(value: string): DecodedProof {
  if (!/^0x(?:[0-9a-f]{2})+$/.test(value)) throw new Error("v2 approval proof must be lower-case 0x hex");
  const proof = value as Hex;
  const [version, action] = decodeAbiParameters(proofHeader, proof);
  if (version !== CONTROLLER_PROTOCOL_VERSION) throw new Error(`Unsupported approval proof version ${version}`);
  let decoded: DecodedProof;
  if (action === PROOF_ACTION.PROMOTE) {
    const [, , domainSeparator, promote, signature] = decodeAbiParameters([...proofHeader, promoteTuple, { type: "bytes" }], proof);
    decoded = { version: 2, action: "promote", domainSeparator, promote: { ...promote }, signature };
  } else if (action === PROOF_ACTION.ROLLBACK) {
    const [, , domainSeparator, rollback, signature] = decodeAbiParameters([...proofHeader, rollbackTuple, { type: "bytes" }], proof);
    decoded = { version: 2, action: "rollback", domainSeparator, rollback: { ...rollback }, signature };
  } else {
    throw new Error(`Unsupported approval proof action ${action}`);
  }
  if (encodeProof(decoded).toLowerCase() !== proof.toLowerCase()) throw new Error("Approval proof is not canonically encoded");
  return decoded;
}

/** True when an ensure.approval record is a v2 controller proof rather than a v1 JSON envelope. */
export const isControllerProof = (value: string | undefined): boolean => Boolean(value && value.startsWith("0x"));

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Mirrors the contract's _validateArtifact checks for the build pointer. */
export function isValidBuildPointer(pointer: string): boolean {
  if (pointer.length !== 66) return false;
  const prefixes = ["ipfs://bafkrei", "ipfs://bafybei"];
  if (!prefixes.some((prefix) => pointer.startsWith(prefix))) return false;
  const body = pointer.slice(14);
  for (let i = 0; i < body.length; i++) {
    const index = BASE32.indexOf(body[i]);
    if (index < 0) return false;
    if (i === 0 && index >= 8) return false;
    if (i === body.length - 1 && index % 4 !== 0) return false;
  }
  return true;
}

/** Mirrors the contract's contenthash rule: CIDv1 raw (0x55) or dag-pb (0x70), sha2-256, 38 bytes. */
export function isValidReleaseContenthash(contenthash: Hex): boolean {
  return /^0xe30101(55|70)1220[0-9a-f]{64}$/i.test(contenthash);
}

export const ZERO_RELEASE_ID = `0x${"0".repeat(64)}` as Hex;

/** Calldata for promote(). A Safe owner that pre-approved the digest passes signature "0x". */
export const promoteCalldata = (contenthash: Hex, action: PromoteAction, signature: Hex): Hex =>
  encodeFunctionData({ abi: releaseControllerAbi, functionName: "promote", args: [contenthash, action, signature] });

/** Calldata for rollback(). */
export const rollbackCalldata = (action: RollbackAction, signature: Hex): Hex =>
  encodeFunctionData({ abi: releaseControllerAbi, functionName: "rollback", args: [action, signature] });
