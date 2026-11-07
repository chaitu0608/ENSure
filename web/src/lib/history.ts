import { parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { releaseControllerAbi, type ControllerRelease } from "@ensure/core/release-controller";
import { decodeContenthash } from "@ensure/core/ens";
import type { Envelope } from "../../../tools/ensure-sepolia/scripts/release-approval";
import { bytesCid } from "../../../tools/ensure-sepolia/scripts/owner-promote-shared";
import { deployment, publicClient } from "./config";

export type ReleaseRow = {
  id: string;
  kind: "promoted" | "rollback";
  /** Human release number: v1 envelope release, or v2 controller sequence. */
  release?: string;
  /** v2 controller release ID (bytes32), required for controller rollback. */
  releaseId?: Hex;
  cid?: string;
  manifestCid?: string;
  buildManifestCid?: string;
  commit?: string;
  approver?: string;
  timestamp?: number;
  block?: bigint;
  txHash?: Hex;
  envelope?: Envelope;
};

export type ReleaseHistory = { rows: ReleaseRow[]; source: string; note?: string };

const eventAbi = parseAbi([
  "event TextUpdated(uint256 indexed recordId,string indexed keyHash,string key,string value)",
]);

function envelopeFromText(value: string): Envelope | undefined {
  try {
    const parsed = JSON.parse(value) as Envelope;
    if (!parsed?.core || typeof parsed.core !== "object" || typeof parsed.signature !== "string") return undefined;
    return parsed;
  } catch { return undefined; }
}

function pointerCid(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const cid = trimmed.startsWith("ipfs://") ? trimmed.slice(7).split("/")[0] : trimmed;
  return cid || undefined;
}

function historyFromBlock(): bigint {
  const configured = import.meta.env.VITE_HISTORY_FROM_BLOCK?.trim();
  return BigInt(configured || String(deployment.ownerPromote?.block ?? 0));
}

async function scanLogs(address: Address, from: bigint, latest: bigint) {
  const output = [];
  let start = from;
  let range = 500_000n;
  while (start <= latest) {
    const end = start + range - 1n < latest ? start + range - 1n : latest;
    try {
      output.push(...await publicClient.getLogs({ address, fromBlock: start, toBlock: end }));
      start = end + 1n;
    } catch (error) {
      if (range <= 5_000n) throw error;
      range /= 2n;
    }
  }
  return output;
}

async function resolverEvents(): Promise<ReleaseRow[]> {
  const latest = await publicClient.getBlockNumber();
  // Use the configured owner-promotion block as the MVP checkpoint instead of scanning Sepolia from genesis.
  const start = historyFromBlock();
  const logs = await scanLogs(deployment.prodResolver as Address, start, latest);
  const parsed = parseEventLogs({ abi: eventAbi, logs, strict: false });
  const textEvents = parsed.filter((event) => "eventName" in event && event.eventName === "TextUpdated" && "args" in event);
  const buildByTx = new Map<string, string>();
  for (const item of textEvents) {
    if (!item.transactionHash || !("args" in item) || item.args.key !== "ensure.build" || typeof item.args.value !== "string") continue;
    buildByTx.set(item.transactionHash.toLowerCase(), item.args.value);
  }
  const approvalEvents = textEvents.filter((item) => "args" in item && item.args.key === "ensure.approval");
  const rows: ReleaseRow[] = [];
  const times = new Map<bigint, number>();
  for (const item of approvalEvents) {
    if (!("args" in item) || !item.args.value || !item.blockNumber) continue;
    const envelope = envelopeFromText(item.args.value);
    if (!envelope) continue;
    let timestamp = times.get(item.blockNumber);
    if (timestamp === undefined) {
      timestamp = Number((await publicClient.getBlock({ blockNumber: item.blockNumber })).timestamp) * 1000;
      times.set(item.blockNumber, timestamp);
    }
    const approvalBytes = new TextEncoder().encode(item.args.value);
    const manifestCid = await bytesCid(approvalBytes);
    const buildRecord = item.transactionHash ? buildByTx.get(item.transactionHash.toLowerCase()) : undefined;
    rows.push({
      id: `${item.transactionHash ?? "resolver"}-${item.logIndex ?? "0"}`,
      kind: "promoted",
      release: envelope.core.release,
      cid: envelope.core.cid,
      manifestCid,
      buildManifestCid: pointerCid(buildRecord),
      commit: envelope.core.commit,
      approver: envelope.core.approver,
      timestamp,
      block: item.blockNumber,
      txHash: item.transactionHash,
      envelope,
    });
  }
  return rows;
}

async function controllerEvents(): Promise<ReleaseRow[]> {
  if (!deployment.releaseController) return [];
  const controller = deployment.releaseController as Address;
  const latest = await publicClient.getBlockNumber();
  const start = historyFromBlock();
  const logs = await scanLogs(controller, start, latest);
  const parsed = parseEventLogs({ abi: releaseControllerAbi, logs, strict: true });
  const rows: ReleaseRow[] = [];
  const releases = new Map<string, Promise<ControllerRelease>>();
  for (const item of parsed) {
    if ((item.eventName !== "ReleasePromoted" && item.eventName !== "ReleaseRolledBack") || !item.blockNumber) continue;
    const id = item.args.releaseId;
    if (!releases.has(id)) {
      releases.set(id, publicClient.readContract({ address: controller, abi: releaseControllerAbi, functionName: "getRelease", args: [id] }) as Promise<ControllerRelease>);
    }
    const [block, release] = await Promise.all([publicClient.getBlock({ blockNumber: item.blockNumber }), releases.get(id)!]);
    let cid: string | undefined;
    try { cid = decodeContenthash(release.contenthash); } catch { /* Keep the event visible even if its stored bytes cannot be decoded. */ }
    rows.push({
      id: `${item.transactionHash ?? "controller"}-${item.logIndex ?? "0"}`,
      kind: item.eventName === "ReleaseRolledBack" ? "rollback" : "promoted",
      release: item.args.sequence.toString(),
      releaseId: id,
      cid,
      buildManifestCid: pointerCid(release.buildPointer),
      commit: `${release.commitDigest.slice(0, 14)}… (commit digest)`,
      approver: item.args.approver,
      timestamp: Number(block.timestamp) * 1000,
      block: item.blockNumber,
      txHash: item.transactionHash,
    });
  }
  return rows;
}

export async function readReleaseHistory(): Promise<ReleaseHistory> {
  const [resolverRows, controllerRows] = await Promise.all([resolverEvents(), controllerEvents()]);
  const rows = [...resolverRows, ...controllerRows].sort((a, b) => (b.block ?? 0n) > (a.block ?? 0n) ? 1 : (b.block ?? 0n) < (a.block ?? 0n) ? -1 : 0);
  const startBlock = historyFromBlock();
  return {
    rows,
    source: `${deployment.releaseController ? "production resolver and controller events" : "production resolver TextUpdated events"} · from block ${startBlock}`,
    note: rows.length ? undefined : "No owner approval events were found from the configured history start block.",
  };
}
