# INTEGRATIONS

Outward-facing surface of this repo: every system it talks to. Secrets appear by env var NAME
only. Internal structure is in README.md.

## Outbound

| # | Target | Transport | Auth (env var name) | Endpoint | Cadence | Degrades to | Source |
|---|---|---|---|---|---|---|---|
| 1 | Any web page (the url under check), from each validator | GenVM `gl.nondet.web.render` (headless browser, text mode, 10 s post-load wait) | none (validators fetch anonymously) | the caller's `url`, `http(s)` only, at most 2,048 chars | once per leader/validator run of each `check` | render error or empty text → `[TRANSIENT]`, transaction fails, nothing stored | `contracts/source_check.py:162` |
| 2 | The validator's LLM provider | GenVM `gl.nondet.exec_prompt` (`response_format="json"`) | node-side provider config, not this repo's | chosen by each validator node | once per leader/validator run of each `check` | provider error or non-JSON answer → `[LLM_ERROR]`, validators disagree, consensus rotates | `contracts/source_check.py:226` |
| 3 | GenLayer consensus (leader/validator agreement) | GenVM `gl.vm.run_nondet` | none | the network the contract is deployed on | per `check` | disagreement → rotation / undetermined; nothing stored unless agreed | `contracts/source_check.py:247` |
| 4 | Chain RPC (writes: deploy, `check`; receipt polling; deploy fee estimate from the fee policy) | JSON-RPC over HTTPS via genlayer-js 2.2.0 | `SOURCE_CHECK_PRIVATE_KEY` (signer) | `SOURCE_CHECK_RPC`, default the genlayer-js chain RPC for `SOURCE_CHECK_NETWORK`: `https://rpc.testnet-chain.genlayer.com` (Bradbury, Clarke), `https://studio.genlayer.com/api` (studionet), `http://127.0.0.1:4000/api` (localnet) | manual (CLI) / per `checkSource` call | none; command throws. No fee estimator on the node → sends without explicit fees | `scripts/source-check.mjs:34`, `:151`, `:169`; `client/sourceCheck.ts:122` |
| 5 | GenLayer node RPC (reads: `gen_call` for `get_verdict`, `get_check_count`, `get_check`, `get_statuses`; `check` fee estimate (`estimateTransactionFeesForWrite`, a `gen_call` with the signer as sender); `load-check` deploy dry run; Studio `gen_getContractSchemaForCode`) | JSON-RPC over HTTPS | none | `SOURCE_CHECK_GENLAYER_RPC`, default `https://rpc.bradbury.genlayer.com` on Bradbury, else the chain RPC of #4. Clarke has no published node RPC | manual (CLI) / per `getVerdict` call | reads: none, command throws. Fee estimate: the public Bradbury node answers a simulated `check` with "Internal error" → falls back to the fee policy's default `estimateTransactionFees()` | `scripts/source-check.mjs:38`, `:100`, `:168`; `client/sourceCheck.ts:80`, `:86`, `:94` |
| 6 | GitHub releases `genlayerlabs/genvm-manager` (dev only) | HTTPS download by genlayer-test / genvm-linter | `GITHUB_TOKEN` or `GH_TOKEN` (optional, rate limits) | release `GENVM_VERSION` (default `v0.6.0-rc17`); linter also reads `GENVM_REPO` | first test / lint run, then cached under `~/.cache` | offline: cached release, else tests and lint cannot load the SDK | `tests/direct/conftest.py:16`; README "Development" |

## Inbound

| # | Source | Transport | Auth | Entry point | Source |
|---|---|---|---|---|---|
| 1 | Anyone | GenLayer transaction `check(url, claim)` | none: permissionless, append-only; the key is derived by the contract from (url, claim) | `SourceCheck.check` | `contracts/source_check.py:149` |
| 2 | Anyone | GenLayer read (`gen_call`) | none | `get_verdict`, `get_check_count`, `get_check`, `get_statuses` | `contracts/source_check.py:251`, `:272`, `:276`, `:288` |

## Environment variables

| Name | Used by | Purpose |
|---|---|---|
| `SOURCE_CHECK_NETWORK` | CLI | `testnetBradbury` (default), `testnetClarke`, `studionet`, `localnet` |
| `SOURCE_CHECK_PRIVATE_KEY` | CLI | signer for `deploy` / `check` (secret) |
| `SOURCE_CHECK_ADDRESS` | CLI | deployed contract address |
| `SOURCE_CHECK_RPC` | CLI | chain RPC override (writes) |
| `SOURCE_CHECK_GENLAYER_RPC` | CLI | GenLayer node RPC override (reads) |
| `GENVM_VERSION`, `GENVM_REPO` | tests, linter | which GenVM release supplies the SDK |
| `GITHUB_TOKEN` / `GH_TOKEN` | tests (genlayer-test) | optional, GitHub API rate limits |

The TypeScript client takes the same values as function arguments and reads no env itself.
