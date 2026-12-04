#!/usr/bin/env node
// Deploy and call the SourceCheck contract with genlayer-js.
//
//   node scripts/source-check.mjs load-check                  # no key, no tx: does the network's GenVM load it?
//   node scripts/source-check.mjs new-key                     # print a fresh throwaway key (testnets only)
//   node scripts/source-check.mjs deploy                      # needs SOURCE_CHECK_PRIVATE_KEY
//   node scripts/source-check.mjs check   <url> <claim>       # needs key + SOURCE_CHECK_ADDRESS
//   node scripts/source-check.mjs verdict <url> <claim>       # read only
//   node scripts/source-check.mjs count | get <index> | statuses
//
// Environment (names only; never commit values):
//   SOURCE_CHECK_NETWORK      testnetBradbury (default) | testnetClarke | studionet | localnet
//   SOURCE_CHECK_RPC          override the chain RPC that writes are sent to (optional)
//   SOURCE_CHECK_GENLAYER_RPC GenLayer node RPC for reads (gen_call). Defaults per network below;
//                             the Bradbury/Clarke chain RPC serves no gen_call.
//   SOURCE_CHECK_PRIVATE_KEY  0x-prefixed key of a funded account (writes only)
//   SOURCE_CHECK_ADDRESS      deployed contract address (check / verdict / count / get)

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { abi, createAccount, createClient, generatePrivateKey } from "genlayer-js";
import * as chains from "genlayer-js/chains";
import { transactionsStatusNumberToName } from "genlayer-js/types";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACT = join(here, "..", "contracts", "source_check.py");
const ZERO = "0x0000000000000000000000000000000000000001";

const env = (name) => process.env[name]?.trim() || undefined;
const networkName = env("SOURCE_CHECK_NETWORK") ?? "testnetBradbury";
const chain = chains[networkName];
if (!chain) die(`unknown SOURCE_CHECK_NETWORK ${networkName}`);
const endpoint = env("SOURCE_CHECK_RPC");
// Reads go to a GenLayer node; writes go to the chain RPC (a node RPC answers
// eth_sendRawTransaction "method not found"). Clarke has no published node RPC yet.
const READ_RPC_DEFAULTS = { testnetBradbury: "https://rpc.bradbury.genlayer.com" };
const readEndpoint = env("SOURCE_CHECK_GENLAYER_RPC") ?? READ_RPC_DEFAULTS[networkName] ?? endpoint;

// The contract is written for GenVM v0.6 (Bradbury Phase 3, Clarke). Studio (studionet) runs
// GenVM v0.2, whose SDK spells a few things differently; translate on the fly so there is one
// source. Only used when SOURCE_CHECK_NETWORK=studionet.
const STUDIO_RUNNER = "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6";
function contractCode() {
  const code = readFileSync(CONTRACT, "utf8");
  if (networkName !== "studionet") return code;
  const out = code
    .replace(/py-genlayer:[a-z0-9]+/, STUDIO_RUNNER)
    .replace(/^import genlayer as gl\n/m, "from genlayer import *\n")
    .replace(/^from genlayer\.storage import DynArray\n/m, "")
    .replace(/\bgl\.contract\.Contract\b/g, "gl.Contract")
    .replace(/\bgl\.vm\.run_nondet\(/g, "gl.vm.run_nondet_unsafe(");
  for (const left of ["import genlayer as gl", "gl.contract.Contract", "gl.vm.run_nondet("]) {
    if (out.includes(left)) die(`studio translation left \`${left}\` in the code`);
  }
  return out;
}

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function client({ write = false } = {}) {
  const key = env("SOURCE_CHECK_PRIVATE_KEY");
  if (write && !key) die("SOURCE_CHECK_PRIVATE_KEY is required for writes");
  const url = write ? endpoint : readEndpoint;
  return createClient({
    chain,
    ...(url ? { endpoint: url } : {}),
    ...(key ? { account: createAccount(key) } : {}),
  });
}

function address() {
  return env("SOURCE_CHECK_ADDRESS") ?? die("SOURCE_CHECK_ADDRESS is required");
}

const statusName = (r) => r?.statusName ?? transactionsStatusNumberToName[String(r?.status)] ?? r?.status;
const plain = (v) =>
  v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : v;
const show = (v) => console.log(JSON.stringify(plain(v), (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));

// Networks with a fee policy (Studio today, testnets as they enable it) reject a transaction
// without explicit fees. Estimate them; where the policy is off, send none.
// The public Bradbury node answers a simulated `check` (gen_call with web + LLM) with
// "Internal error" (seen 2026-12-04); then fall back to the fee policy's default budget,
// which a Bradbury check fits (see README, Cost and latency).
async function feesFor(c, estimate) {
  const pick = ({ distribution, feeValue, messageAllocations }) => ({
    fees: { distribution, feeValue, ...(messageAllocations ? { messageAllocations } : {}) },
  });
  try {
    return pick(await estimate());
  } catch (e) {
    const msg = `${e?.message ?? ""} ${e?.details ?? ""}`;
    if (/method.*(not found|does not exist)/i.test(msg)) return {};
    if (/internal error/i.test(msg)) {
      console.error("note: the node could not simulate the call; using the fee policy's default budget");
      return pick(await c.estimateTransactionFees());
    }
    throw e;
  }
}

async function read(functionName, args = []) {
  return client().readContract({ address: address(), functionName, args });
}

async function rpc(method, params) {
  const url = readEndpoint ?? chain.rpcUrls.default.http[0];
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }));
  if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error));
  return body.result;
}

const commands = {
  async "load-check"() {
    // gen_call {type: "deploy"} runs the constructor on the network's real GenVM without a
    // transaction. A wrong runner pin fails here ("runner malformed" / "runner absent").
    const code = contractCode();
    if (networkName === "studionet") {
      const schema = await rpc("gen_getContractSchemaForCode", [Buffer.from(code).toString("hex")]);
      console.log(`ok: studionet GenVM loaded the contract (${Object.keys(schema?.methods ?? {}).length} methods)`);
      return;
    }
    const data = abi.transactions.serialize([
      code,
      abi.calldata.encode(abi.calldata.makeCalldataObject(undefined, [], undefined)),
      false,
    ]);
    const r = await rpc("gen_call", [{ type: "deploy", from: ZERO, data, transaction_hash_variant: "latest-nonfinal" }]);
    if (r?.status?.code !== 0) die(`constructor did not return: ${JSON.stringify(r?.status ?? r).slice(0, 400)}`);
    console.log(`ok: ${networkName} GenVM loaded contracts/source_check.py and ran the constructor`);
  },

  async "new-key"() {
    const key = generatePrivateKey();
    console.log(JSON.stringify({ address: createAccount(key).address, privateKey: key }, null, 2));
    console.error("Throwaway testnet key. Store it yourself; it is not saved anywhere.");
  },

  async deploy() {
    const c = client({ write: true });
    const code = contractCode();
    const fees = await feesFor(c, () => c.estimateTransactionFees());
    const hash = await c.deployContract({ code, args: [], ...fees });
    console.error(`deploy tx ${hash}; waiting for consensus...`);
    const receipt = await c.waitForTransactionReceipt({ hash, waitUntil: "decided", interval: 5_000, retries: 120 });
    const addr = receipt?.data?.contract_address ?? receipt?.txDataDecoded?.contractAddress ?? receipt?.recipient;
    show({ hash, status: statusName(receipt), contract: addr });
  },

  async check(url, claim) {
    if (!url || !claim) die("usage: check <url> <claim>");
    const c = client({ write: true });
    const before = Number(await read("get_check_count"));
    const started = Date.now();
    const call = { address: address(), functionName: "check", args: [url, claim] };
    // The estimate runs the call (gen_call), which only a GenLayer node serves: use the read
    // client (it carries the key too, so the simulated sender is right), not the chain RPC.
    const r = client();
    const fees = await feesFor(r, () => r.estimateTransactionFeesForWrite({ ...call, value: 0n }));
    const hash = await c.writeContract({ ...call, value: 0n, ...fees });
    console.error(`check tx ${hash}; validators are rendering and judging (minutes)...`);
    const receipt = await c.waitForTransactionReceipt({ hash, waitUntil: "decided", interval: 10_000, retries: 90 });
    const verdict = plain(await read("get_verdict", [url, claim]));
    // A failed check ([TRANSIENT]/[LLM_ERROR]) stores nothing; never pass off an older verdict.
    const fresh = verdict.found && Number(verdict.index) >= before;
    show({
      hash,
      tx_status: statusName(receipt),
      seconds: Math.round((Date.now() - started) / 1000),
      recorded: fresh,
      verdict: fresh ? verdict : null,
    });
  },

  async verdict(url, claim) {
    if (!url || !claim) die("usage: verdict <url> <claim>");
    show(await read("get_verdict", [url, claim]));
  },

  async count() {
    show(await read("get_check_count"));
  },

  async get(index) {
    if (index === undefined) die("usage: get <index>");
    show(await read("get_check", [Number(index)]));
  },

  async statuses() {
    show(await read("get_statuses"));
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!commands[cmd]) {
  console.error(`usage: source-check.mjs <${Object.keys(commands).join(" | ")}> [args]`);
  process.exit(2);
}
await commands[cmd](...args).catch((e) => die(e?.message ?? String(e)));
