// Minimal genlayer-js (2.2.0) client for the SourceCheck contract.
//
//   import { makeClients, checkSource, getVerdict } from "./sourceCheck";
//   const clients = makeClients({ network: "testnetBradbury", privateKey: process.env.SOURCE_CHECK_PRIVATE_KEY as `0x${string}` });
//   const v = await checkSource(clients, address, "https://example.com/results", "Team A won the 2026 final.");
//   if (v.status === "usable") { /* the page can settle this claim */ }
//
// Two endpoints: writes go to the chain RPC (the genlayer-js default for the network), reads
// (gen_call) go to a GenLayer node RPC. On Testnet Bradbury the chain RPC serves no gen_call,
// so reads default to https://rpc.bradbury.genlayer.com. Reads (getVerdict) need no key.
// A write (checkSource) costs a transaction and takes minutes: validators render the page and
// run an LLM each, then must agree on the verdict.

import { createAccount, createClient } from "genlayer-js";
import { localnet, studionet, testnetBradbury, testnetClarke } from "genlayer-js/chains";

export const STATUSES = [
  "usable",
  "readable_irrelevant",
  "paywall",
  "login",
  "consent",
  "bot_check",
  "empty",
  "error",
] as const;
export type Status = (typeof STATUSES)[number];

export interface Verdict {
  found: boolean;
  status: Status | "";
  why: string;
  checked_at: string; // ISO 8601, UTC, stamped by the leader inside consensus
  index: number; // position in the append-only log, -1 when not found
}

const CHAINS = { localnet, studionet, testnetBradbury, testnetClarke };
export type Network = keyof typeof CHAINS;

const READ_RPC_DEFAULTS: Partial<Record<Network, string>> = {
  testnetBradbury: "https://rpc.bradbury.genlayer.com",
};

function makeClient(network: Network, privateKey?: `0x${string}`, endpoint?: string) {
  return createClient({
    chain: CHAINS[network],
    ...(endpoint ? { endpoint } : {}),
    ...(privateKey ? { account: createAccount(privateKey) } : {}),
  });
}
type Client = ReturnType<typeof makeClient>;
export interface Clients {
  reader: Client;
  writer: Client;
}

export function makeClients(opts: {
  network: Network;
  privateKey?: `0x${string}`;
  chainRpc?: string; // writes; default: the network's chain RPC
  genlayerRpc?: string; // reads (gen_call); default: READ_RPC_DEFAULTS[network]
}): Clients {
  const readRpc = opts.genlayerRpc ?? READ_RPC_DEFAULTS[opts.network] ?? opts.chainRpc;
  return {
    // The reader also estimates write fees (gen_call runs only on a GenLayer node), so it carries
    // the key: the simulated sender must be the real one.
    reader: makeClient(opts.network, opts.privateKey, readRpc),
    writer: makeClient(opts.network, opts.privateKey, opts.chainRpc),
  };
}

/** Networks with a fee policy reject a transaction without explicit fees; estimate them on the
 *  GenLayer node (the chain RPC has no gen_call). Where the node has no estimator (policy off),
 *  send none. */
async function feesFor(reader: Client, call: Parameters<Client["estimateTransactionFeesForWrite"]>[0]) {
  const pick = ({ distribution, feeValue, messageAllocations }: Awaited<ReturnType<Client["estimateTransactionFees"]>>) => ({
    fees: { distribution, feeValue, ...(messageAllocations ? { messageAllocations } : {}) },
  });
  try {
    return pick(await reader.estimateTransactionFeesForWrite(call));
  } catch (e) {
    const msg = `${(e as Error)?.message ?? ""} ${(e as { details?: string })?.details ?? ""}`;
    if (/method.*(not found|does not exist)/i.test(msg)) return {};
    // The public Bradbury node answers a simulated `check` (web + LLM) with "Internal error"
    // (2026-12-04); the fee policy's default budget covers a check there.
    if (/internal error/i.test(msg)) return pick(await reader.estimateTransactionFees());
    throw e;
  }
}

/** Newest stored verdict for (url, claim). Normalization happens in the contract, so pass the
 *  url and claim exactly as you would to `check`. */
export async function getVerdict({ reader }: Pick<Clients, "reader">, address: `0x${string}`, url: string, claim: string): Promise<Verdict> {
  const raw = (await reader.readContract({
    address,
    functionName: "get_verdict",
    args: [url, claim],
  })) as unknown;
  const v = (raw instanceof Map ? Object.fromEntries(raw) : raw) as Record<string, unknown>;
  return {
    found: Boolean(v.found),
    status: String(v.status ?? "") as Verdict["status"],
    why: String(v.why ?? ""),
    checked_at: String(v.checked_at ?? ""),
    index: Number(v.index ?? -1),
  };
}

/** Submit `check(url, claim)`, wait for consensus to decide, then read the verdict back.
 *  Throws when the check recorded nothing new: a [TRANSIENT] or [LLM_ERROR] failure stores no
 *  verdict, so the right reaction is to retry later, not to treat the source as bad. An older
 *  verdict for the same pair is never returned in place of this check's result. */
export async function checkSource(
  clients: Clients,
  address: `0x${string}`,
  url: string,
  claim: string,
  wait: { interval?: number; retries?: number } = { interval: 10_000, retries: 60 },
): Promise<Verdict> {
  const before = Number(await clients.reader.readContract({ address, functionName: "get_check_count", args: [] }));
  const call = { address, functionName: "check", args: [url, claim], value: 0n };
  const hash = await clients.writer.writeContract({ ...call, ...(await feesFor(clients.reader, call)) });
  const receipt = await clients.writer.waitForTransactionReceipt({ hash, waitUntil: "decided", ...wait });
  const verdict = await getVerdict(clients, address, url, claim);
  if (!verdict.found || verdict.index < before) {
    throw new Error(`check ${hash} decided without a stored verdict: ${JSON.stringify(receipt.statusName ?? receipt.status)}`);
  }
  return verdict;
}
