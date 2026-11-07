import { createPublicClient, hashTypedData, http, isAddressEqual, parseEventLogs, type Abi, type Address, type Hex, type Log } from "viem";
import { sepolia } from "viem/chains";
import { commitDigest, manifestDigest as digestManifest, parseManifest } from "@ensure/core/manifest";
import { decodeContenthash, rawCidMatches, readText, sameCid } from "@ensure/core/ens";
import {
  ZERO_RELEASE_ID,
  decodeProof,
  releaseControllerAbi,
  typedPromote,
  typedRollback,
  type ControllerRelease,
  type ControllerTransition,
} from "@ensure/core/release-controller";
import { checkOwnerSignature, type ControllerReader } from "@ensure/core/release-verify";
import { controllerEventId, type ReleaseEventInput } from "./validate";
import { recordReleaseEvent } from "./write";

const SEPOLIA_CHAIN_ID = 11155111;

export type SourceClient = ControllerReader & {
  getChainId: () => Promise<number>;
  getBlockNumber: () => Promise<bigint>;
  getTransactionReceipt: (args: { hash: Hex }) => Promise<{ status: "success" | "reverted"; blockNumber: bigint; logs: Log[] }>;
};

export type ControllerEventDeps = {
  /** Reads prod.<project> ensure.controller at the latest block. */
  readControllerPointer: (projectName: string) => Promise<string>;
  /** Returns the raw bytes for an IPFS CID from any gateway; bytes are verified here. */
  fetchIpfs: (cid: string) => Promise<Uint8Array>;
  confirmations: number;
};

export type ControllerEventInput = {
  projectName: string;
  projectNode: Hex;
  controllerAddress: Address;
  transactionHash: Hex;
};

/**
 * Validates an executed Sepolia v2 controller transaction against chain state and IPFS and
 * returns the Arkiv record to mirror. Arkiv is presentation only: this never authorizes anything.
 */
export async function buildControllerEvent(source: SourceClient, deps: ControllerEventDeps, input: ControllerEventInput): Promise<ReleaseEventInput> {
  if (!Number.isInteger(deps.confirmations) || deps.confirmations < 1) throw new Error("confirmations must be a positive integer");
  if (await source.getChainId() !== SEPOLIA_CHAIN_ID) throw new Error("Source RPC is not Sepolia");
  const receipt = await source.getTransactionReceipt({ hash: input.transactionHash });
  if (receipt.status !== "success") throw new Error("Controller transaction failed");
  const latestBlock = await source.getBlockNumber();
  if (latestBlock - receipt.blockNumber + 1n < BigInt(deps.confirmations)) throw new Error("Controller transaction is not sufficiently confirmed");

  const pointer = await deps.readControllerPointer(input.projectName);
  if (!pointer || pointer.toLowerCase() !== input.controllerAddress.toLowerCase()) {
    throw new Error("Controller address does not match prod ENS ensure.controller");
  }
  const code = await source.getCode({ address: input.controllerAddress });
  if (!code || code === "0x") throw new Error("No contract code at controller address");

  const at = receipt.blockNumber;
  const read = <T>(functionName: string, args?: readonly unknown[]) =>
    source.readContract({ address: input.controllerAddress, abi: releaseControllerAbi as Abi, functionName, args, blockNumber: at }) as Promise<T>;
  const [chainProjectNode, baseline] = await Promise.all([read<Hex>("projectNode"), read<bigint>("baselineSequence")]);
  if (chainProjectNode.toLowerCase() !== input.projectNode.toLowerCase()) throw new Error("Controller projectNode mismatch");

  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === input.controllerAddress.toLowerCase());
  const parsed = parseEventLogs({ abi: releaseControllerAbi, logs, strict: true });
  const releaseEvents = parsed.filter((event) => event.eventName === "ReleasePromoted" || event.eventName === "ReleaseRolledBack");
  if (releaseEvents.length !== 1) throw new Error(`Expected exactly one controller release event, found ${releaseEvents.length}`);
  const event = releaseEvents[0] as Extract<(typeof parsed)[number], { eventName: "ReleasePromoted" | "ReleaseRolledBack" }>;
  const args = event.args as { releaseId: Hex; approver: Address; sequence: bigint; actionDigest: Hex; previousReleaseId?: Hex; fromReleaseId?: Hex };
  const isRollback = event.eventName === "ReleaseRolledBack";
  const fromReleaseId = (isRollback ? args.fromReleaseId : args.previousReleaseId) as Hex;

  if (args.sequence <= baseline) throw new Error("Event sequence is not above the controller baseline");
  const index = args.sequence - baseline - 1n;
  const [transition, stored, ownerAtBlock] = await Promise.all([
    read<ControllerTransition>("getTransition", [index]),
    read<ControllerRelease>("getRelease", [args.releaseId]),
    read<Address>("currentOwner"),
  ]);
  if (transition.sequence !== args.sequence || transition.toReleaseId.toLowerCase() !== args.releaseId.toLowerCase() ||
    transition.fromReleaseId.toLowerCase() !== fromReleaseId.toLowerCase() || transition.isRollback !== isRollback ||
    transition.actionDigest.toLowerCase() !== args.actionDigest.toLowerCase() || !isAddressEqual(transition.authorizer, args.approver)) {
    throw new Error("Controller event does not match its recorded transition");
  }
  if (!isAddressEqual(ownerAtBlock, args.approver)) throw new Error("Event approver was not the project owner at that block");
  if (!stored.exists) throw new Error("Event references an unknown controller release");
  const proof = decodeProof(transition.proof);
  if ((proof.action === "rollback") !== isRollback) throw new Error("Proof action does not match the event");
  const recomputed = proof.action === "promote"
    ? hashTypedData(typedPromote(SEPOLIA_CHAIN_ID, input.controllerAddress, proof.promote))
    : hashTypedData(typedRollback(SEPOLIA_CHAIN_ID, input.controllerAddress, proof.rollback));
  if (recomputed.toLowerCase() !== args.actionDigest.toLowerCase()) throw new Error("Recomputed EIP-712 digest differs from the event's action digest");
  await checkOwnerSignature(source, args.approver, args.actionDigest, proof.signature, at);

  const manifestCid = stored.buildPointer.startsWith("ipfs://") ? stored.buildPointer.slice(7) : "";
  if (!manifestCid) throw new Error("Controller release has no ipfs:// build pointer");
  const bytes = await deps.fetchIpfs(manifestCid);
  if (rawCidMatches(manifestCid, bytes) === "mismatch") throw new Error("Fetched manifest bytes do not match the build pointer CID");
  const manifest = parseManifest(bytes);
  if (digestManifest(bytes).toLowerCase() !== stored.manifestDigest.toLowerCase()) throw new Error("Manifest digest does not match controller release");
  if (commitDigest(manifest.commitSha).toLowerCase() !== stored.commitDigest.toLowerCase()) throw new Error("Manifest commit does not match controller release");
  if (!sameCid(decodeContenthash(stored.contenthash), manifest.siteCid)) throw new Error("Manifest site CID does not match controller contenthash");

  return {
    projectNode: input.projectNode,
    eventId: controllerEventId(SEPOLIA_CHAIN_ID, input.controllerAddress, input.transactionHash, Number(event.logIndex)),
    eventType: isRollback ? "ROLLBACK" : "PROMOTED",
    releaseId: args.releaseId,
    ...(fromReleaseId.toLowerCase() !== ZERO_RELEASE_ID ? { fromReleaseId } : {}),
    commitSha: manifest.commitSha,
    manifestCid,
    manifestDigest: stored.manifestDigest,
    siteCid: manifest.siteCid,
    commitDigest: stored.commitDigest,
    sourceTx: input.transactionHash,
    sourceContract: input.controllerAddress,
    sourceChain: SEPOLIA_CHAIN_ID,
    sourceBlock: receipt.blockNumber,
    sourceLogIndex: Number(event.logIndex),
  };
}

async function fetchFromGateways(cid: string): Promise<Uint8Array> {
  const gateways = (process.env.IPFS_GATEWAYS ?? "https://ipfs.io,https://dweb.link").split(",").map((s) => s.trim()).filter(Boolean);
  let lastError = "no IPFS gateway configured";
  for (const gateway of gateways) {
    try {
      const response = await fetch(`${gateway.replace(/\/$/, "")}/ipfs/${cid}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) { lastError = `${gateway} returned ${response.status}`; continue; }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (rawCidMatches(cid, bytes) === "mismatch") { lastError = `${gateway} returned bytes that do not match ${cid}`; continue; }
      return bytes;
    } catch (error) {
      lastError = `${gateway}: ${(error as Error).message}`;
    }
  }
  throw new Error(`Unable to fetch canonical manifest: ${lastError}`);
}

/** Validates a confirmed controller transaction, then mirrors it to Arkiv (Rabdi). */
export async function recordControllerEventFromTransaction(input: ControllerEventInput) {
  const source = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL, { timeout: 10_000 }) });
  const event = await buildControllerEvent(source as unknown as SourceClient, {
    readControllerPointer: (projectName) => readText(source, `prod.${projectName}`, "ensure.controller"),
    fetchIpfs: fetchFromGateways,
    confirmations: Number(process.env.ARKIV_SOURCE_CONFIRMATIONS ?? 1),
  }, input);
  return recordReleaseEvent(event);
}
