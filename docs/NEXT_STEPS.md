# ENSure: completed work and next steps

Snapshot: 2026-11-07. Branch `integrate/complete-remaining` (main `a3b9583` + `shashank` redesign merged).
[`EXECUTION_PLAN.md`](../EXECUTION_PLAN.md) and [`PRODUCT_AUDIT.md`](PRODUCT_AUDIT.md) hold the full plan and audit.

## Done in code, tested locally

- **Safe-capable controller.** `ENSureReleaseController` accepts ERC-1271 approvals from a contract owner (for example a Safe) and keeps the strict EOA path. 5 new ERC-1271 tests plus a cross-language vector test; 66 Foundry tests pass (the opt-in fork test is skipped without an RPC).
- **One shared v2 protocol module.** `core/src/release-controller.ts` holds the ABI, typed data, proof codec and release-ID derivation. Cross-language vectors are pinned in both Solidity and TypeScript, and the ABI is checked against the compiled contract.
- **Independent v2 verification.** `core/src/release-verify.ts` checks production records against controller state, recomputes the digest and release ID, and runs the owner signature (EOA or ERC-1271). The web verifier uses it whenever production carries a v2 proof; v1 is unchanged.
- **Adapters fixed.** The web history, owner Promote page and Arkiv mirror used a controller ABI that did not exist (`manifestCid`, `ownerSafe`, `ReleaseRecovered`). All now use the real v2 ABI. Arkiv validation is a pure function with offline tests.
- **Owner page v2 flow.** With `releaseController` configured: sign `Promote`/`Rollback`, simulate, then submit to the controller. For a Safe owner, the page prepares the exact digest and calldata for the Safe; it never claims the Safe has acted.
- **Manifest trust.** Manifests are validated at runtime (exact fields, sorted unique safe paths, hashes, sizes). Manifest bytes fetched for a raw CID (`bafkrei…`) must hash to that CID, so a gateway cannot substitute another manifest.
- **Server fixes.** The GitHub webhook refuses all deliveries (503) when `GITHUB_WEBHOOK_SECRET` is unset; before, an empty key let anyone forge a signature. A custom-name proof only counts while the proven wallet still owns the name, re-read at project creation and before each protected deploy.
- **Web verifier hierarchy bug.** It compared `findExactRegistry(ensure.eth)` with the `.eth` registry instead of the project subregistry. This caused the "production hierarchy MISMATCH" seen on the live site. Fixed; the live check now passes.
- **CI.** `ci.yml` runs Foundry, root and web typechecks, the web build and all unit tests, with no secrets. `publish.yml` publishes a preview only after those pass. The untrusted site build runs in a job without secrets; the publish job only pins the uploaded output.
- **Web.** Routes are code-split (main chunk 1,094 kB → 781 kB). `/dashboard` (OAuth return) and a real 404 page are now defined routes.

## Needs the owner wallet, keys or infrastructure

1. **Republish production with a build pointer.** Live production (release 4) predates `ensure.build`, so the public verifier reports UNAVAILABLE. Preview already has a build manifest. Promote it from `/promote` with the owner wallet. This needs a CORS-enabled IPFS gateway in the browser (`VITE_PINATA_GATEWAY` with access, or `VITE_IPFS_GATEWAYS`): the default Pinata gateway returned 403, and ipfs.io/dweb.link block path fetches by CORS.
2. **Deploy the controller (owner-approved).** Set `CONTROLLER_BASELINE_SEQUENCE` from live state and run `contracts/script/DeployReleaseController.s.sol` with an external signer. Grant the controller production contenthash and text roles. Set `prod.ensure.eth` `ensure.controller` to the controller address. Then put the address in `deployments/sepolia.json` `releaseController`. Until then the app stays on the v1 direct-owner path.
3. **Safe rehearsal.** Transfer `ensure.eth` to a Sepolia Safe, or use a Safe-owned test name. Approve one promotion and one rollback through the Safe, then verify publicly.
4. **GitHub settings.** Create a `preview` environment (reviewers or branch rules) and move `PINATA_JWT`/`CI_PRIVATE_KEY` into it. Set `GITHUB_WEBHOOK_SECRET` on the API server.
5. **Live drill.** Record publish → preview → approve → verify → tamper → rollback with transaction links (Execution plan Phase 8).

## Not verified in this pass

- Server Docker/Postgres/anvil e2e (`pnpm e2e`): Docker was not running. The new ownership read in `createDeploy` uses the same `findOwner` call the e2e already exercises.
- Anything that writes to Sepolia, Pinata or Arkiv: nothing was sent.
- The v2 verifier and Promote page against a deployed controller (none exists). They are covered by unit tests built from real signatures and encoded logs.

## Still open by design

- Guardian/recovery: not designed. `RECOVERED` remains in the Arkiv schema for old entries, but no code emits it.
- Directory-level UnixFS verification of the site root: files are checked individually against the manifest, and a dag-pb root is not reconstructed.
- Deploy UI (repo import, SSE logs) on top of the existing API (Execution plan Phase 3).
