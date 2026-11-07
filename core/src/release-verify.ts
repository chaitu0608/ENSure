// Independent verification of a v2 controller release from chain state. Browser-safe.
// The caller supplies a reader pinned to one block; nothing here trusts the controller's
// own view of itself without cross-checking the production ENS records it wrote.
import {
  domainSeparator as hashDomain,
  hashTypedData,
  isAddressEqual,
  keccak256,
  namehash,
  recoverAddress,
  size,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {
  ERC1271_MAGIC_VALUE,
  controllerDomain,
  decodeProof,
  erc1271Abi,
  releaseControllerAbi,
  releaseIdFor,
  typedPromote,
  typedRollback,
  type ControllerRelease,
  type ControllerTransition,
} from "./release-controller";

export class ReleaseIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseIntegrityError";
  }
}

export type ControllerReader = {
  readContract: (args: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => Promise<unknown>;
  getCode: (args: { address: Address; blockNumber?: bigint }) => Promise<Hex | undefined>;
};

export type ProductionRecords = {
  contenthash: Hex;
  release: string;
  manifest: string;
  approval: string;
  build: string;
};

export type ControllerVerification = {
  releaseId: Hex;
  action: "promote" | "rollback";
  sequence: bigint;
  approver: Address;
  approvedAt: bigint;
  transitionTimestamp: bigint;
  buildPointer: string;
  manifestDigest: Hex;
  commitDigest: Hex;
  signatureKind: "eoa" | "erc1271";
};

const fail = (message: string): never => {
  throw new ReleaseIntegrityError(message);
};

/** Mirrors the contract's _checkSignature: ERC-1271 for contract owners, ecrecover for EOAs. */
export async function checkOwnerSignature(reader: ControllerReader, owner: Address, digest: Hex, signature: Hex, blockNumber?: bigint): Promise<"eoa" | "erc1271"> {
  const code = await reader.getCode({ address: owner, blockNumber });
  if (code && code !== "0x") {
    let result: unknown;
    try {
      result = await reader.readContract({ address: owner, abi: erc1271Abi, functionName: "isValidSignature", args: [digest, signature], blockNumber });
    } catch {
      return fail(`Contract owner ${owner} rejected the approval signature (ERC-1271 call reverted)`);
    }
    if (typeof result !== "string" || result.toLowerCase() !== ERC1271_MAGIC_VALUE) fail(`Contract owner ${owner} did not return the ERC-1271 magic value for the approval`);
    return "erc1271";
  }
  if (size(signature) !== 65) fail("EOA approval signature must be 65 bytes");
  let signer: Address;
  try {
    signer = await recoverAddress({ hash: digest, signature });
  } catch {
    return fail("EOA approval signature is malformed");
  }
  if (!isAddressEqual(signer, owner)) fail(`Approval was signed by ${signer}, not the owner ${owner}`);
  return "eoa";
}

export async function verifyControllerState(reader: ControllerReader, input: {
  controller: Address;
  chainId: number;
  projectName: string;
  expectedOwner: Address;
  prodResolver: Address;
  previewResolver: Address;
  records: ProductionRecords;
  blockNumber?: bigint;
}): Promise<ControllerVerification> {
  const { controller, blockNumber } = input;
  const code = await reader.getCode({ address: controller, blockNumber });
  if (!code || code === "0x") fail(`No contract code at the configured release controller ${controller}`);
  const read = <T>(functionName: string, args?: readonly unknown[]) =>
    reader.readContract({ address: controller, abi: releaseControllerAbi as Abi, functionName, args, blockNumber }) as Promise<T>;

  const [owner, currentId, lastSequence, separator, count, prodResolver, previewResolver, projectNode] = await Promise.all([
    read<Address>("currentOwner"),
    read<Hex>("currentReleaseId"),
    read<bigint>("lastSequence"),
    read<Hex>("domainSeparator"),
    read<bigint>("transitionCount"),
    read<Address>("productionResolver"),
    read<Address>("previewResolver"),
    read<Hex>("projectNode"),
  ]);
  if (!isAddressEqual(owner, input.expectedOwner)) fail(`Controller sees owner ${owner}, but the ENSv2 registry reports ${input.expectedOwner}`);
  if (!isAddressEqual(prodResolver, input.prodResolver) || !isAddressEqual(previewResolver, input.previewResolver)) {
    fail("Controller resolvers differ from the configured production/preview resolvers");
  }
  if (projectNode.toLowerCase() !== namehash(input.projectName)) fail("Controller projectNode does not match the configured project name");
  const expectedSeparator = hashDomain({ domain: controllerDomain(input.chainId, controller) });
  if (separator.toLowerCase() !== expectedSeparator.toLowerCase()) fail("Controller EIP-712 domain does not match chain, address and protocol version 2");
  if (count === 0n) fail("Production carries a controller proof, but the controller has no recorded transitions");

  const [transition, release] = await Promise.all([
    read<ControllerTransition>("getTransition", [count - 1n]),
    read<ControllerRelease>("getRelease", [currentId]),
  ]);
  const r = input.records;
  if (!release.exists) fail("Controller current release is not a recorded release");
  if (transition.toReleaseId.toLowerCase() !== currentId.toLowerCase()) fail("Latest controller transition does not lead to the current release");
  if (transition.sequence !== lastSequence || r.release !== lastSequence.toString()) fail(`ensure.release ${r.release || "(empty)"} differs from controller sequence ${lastSequence}`);
  if (release.contenthash.toLowerCase() !== r.contenthash.toLowerCase()) fail("Production contenthash differs from the controller's current release");
  if (release.buildPointer !== r.build || release.buildPointer !== r.manifest) fail("Production ensure.build/ensure.manifest differ from the controller's build pointer");
  if (transition.proof.toLowerCase() !== r.approval.toLowerCase()) fail("Production ensure.approval differs from the controller's recorded proof");
  const recomputedId = releaseIdFor({
    projectNode,
    contenthash: release.contenthash,
    buildPointer: release.buildPointer,
    manifestDigest: release.manifestDigest,
    commitDigest: release.commitDigest,
  });
  if (recomputedId.toLowerCase() !== currentId.toLowerCase()) fail("Current release ID does not match its recorded artifact fields");

  let proof;
  try { proof = decodeProof(r.approval); }
  catch (error) { return fail(`Approval proof is invalid: ${error instanceof Error ? error.message : String(error)}`); }
  if (proof.domainSeparator.toLowerCase() !== separator.toLowerCase()) fail("Approval proof was signed for a different controller domain");
  let digest: Hex;
  if (proof.action === "promote") {
    const p = proof.promote;
    if (transition.isRollback) fail("Proof is a promotion but the transition is a rollback");
    if (p.contenthashHash.toLowerCase() !== keccak256(release.contenthash).toLowerCase() || p.buildPointer !== release.buildPointer ||
      p.manifestDigest.toLowerCase() !== release.manifestDigest.toLowerCase() || p.commitDigest.toLowerCase() !== release.commitDigest.toLowerCase()) {
      fail("Signed promotion fields differ from the current release");
    }
    if (p.sequence !== transition.sequence || p.expectedCurrentReleaseId.toLowerCase() !== transition.fromReleaseId.toLowerCase()) fail("Signed promotion sequence or predecessor differs from the transition");
    digest = hashTypedData(typedPromote(input.chainId, controller, p));
  } else {
    const rb = proof.rollback;
    if (!transition.isRollback) fail("Proof is a rollback but the transition is a promotion");
    if (rb.targetReleaseId.toLowerCase() !== currentId.toLowerCase() || rb.sequence !== transition.sequence ||
      rb.expectedCurrentReleaseId.toLowerCase() !== transition.fromReleaseId.toLowerCase()) {
      fail("Signed rollback target, sequence or predecessor differs from the transition");
    }
    digest = hashTypedData(typedRollback(input.chainId, controller, rb));
  }
  if (digest.toLowerCase() !== transition.actionDigest.toLowerCase()) fail("Recomputed EIP-712 digest differs from the controller's action digest");
  if (!isAddressEqual(transition.authorizer, input.expectedOwner)) {
    fail(`Current release was authorized by ${transition.authorizer}, not the current ENS owner ${input.expectedOwner}`);
  }
  const signatureKind = await checkOwnerSignature(reader, transition.authorizer, digest, proof.signature, blockNumber);
  return {
    releaseId: currentId,
    action: proof.action,
    sequence: lastSequence,
    approver: transition.authorizer,
    approvedAt: release.approvedAt,
    transitionTimestamp: transition.timestamp,
    buildPointer: release.buildPointer,
    manifestDigest: release.manifestDigest,
    commitDigest: release.commitDigest,
    signatureKind,
  };
}
