// The scanner behind the Kestrel GitHub Action: scan a changed Solidity source the way scan-by-address
// does (auto-setup Scenario via prepareScan, fixed exploit search via searchExploit, $0, no model calls).
// The CI orchestration lives in ci.ts here; the workspace's kestrel, runner and core are bundled into one
// self-contained library, so the Action can `npm i @enclaus/scan` and run it on its own CI runner.
export * from "./ci.ts";
