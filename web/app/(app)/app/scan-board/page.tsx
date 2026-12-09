import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { SCAN_BOARD } from "@/lib/scan-board";
import { shortAddress } from "@/lib/task-view";

export const metadata: Metadata = { title: "Scan board" };

const EXPLORER = "https://robinhoodchain.blockscout.com";

/** Public, one-off snapshot of Kestrel scans on recently verified contracts (data in lib/scan-board.ts). */
export default function ScanBoardPage() {
  const { counts, rows } = SCAN_BOARD;
  const couldNotScan = counts.multiFile + counts.notSetUp + counts.compileFailed;
  return (
    <>
      <PageHead
        eyebrow="Kestrel"
        title="Scan board"
        lead={`Kestrel ran its fixed exploit search once on the ${SCAN_BOARD.checked} newest contracts verified on Sourcify for Robinhood Chain. Rows where an attack worked are masked; every other row is a contract where none of the attacks it tried worked. That is a narrow result, not an audit.`}
      />
      <div className="stats">
        <div className="stat"><span>Contracts checked</span><b>{SCAN_BOARD.checked}</b><small>newest on Sourcify</small></div>
        <div className="stat"><span>None worked</span><b>{counts.noneWorked}</b><small>listed in full</small></div>
        <div className="stat"><span>Could not scan</span><b>{couldNotScan}</b><small>{counts.multiFile} multi-file, {counts.notSetUp} setup, {counts.compileFailed} compile</small></div>
        <div className="stat"><span>Attack worked</span><b>{counts.attackWorked}</b><small>shown masked; owner first</small></div>
      </div>
      <div className="table-wrap">
        <table className="data data--static scan-board">
          <thead><tr><th>Contract</th><th>Address</th><th>Verified (UTC)</th><th className="right">Attacks tried</th><th>Result</th></tr></thead>
          <tbody>
            {SCAN_BOARD.attackWorked.map((row) => (
              <tr key={row.addressStart} className="scan-board-masked">
                <td className="cell-title"><b aria-label="Name hidden">████████</b><span>solc {row.compiler}</span></td>
                <td className="mono" aria-label="Address hidden">{row.addressStart}…████</td>
                <td className="mono">{row.verifiedAt}</td>
                <td className="num right">{row.tried}</td>
                <td className="mono scan-board-worked">attack worked</td>
              </tr>
            ))}
            {rows.map((row) => (
              <tr key={row.address}>
                <td className="cell-title"><b>{row.name}</b><span>solc {row.compiler}</span></td>
                <td className="mono"><a href={`${EXPLORER}/address/${row.address}`} target="_blank" rel="noreferrer" title={row.address}>{shortAddress(row.address)}</a></td>
                <td className="mono">{row.verifiedAt}</td>
                <td className="num right">{row.tried}</td>
                <td className="mono">none worked</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="section-title"><h2>What this list does not say</h2></div>
      <ul className="scan-board-limits">
        <li>It does not say a contract is safe. Kestrel tries a fixed set of attacks; other bugs, and other ways to break a contract, may exist.</li>
        <li>Each scan ran on a fresh local copy that Kestrel set up itself, not on the live contract or its real state, balances or owners.</li>
        <li>Contracts where an attack worked are masked: no name, no full address. Details go to the contract owner first.</li>
        <li>Only contracts verified on Sourcify as one file of their own (OpenZeppelin imports are fine) could be scanned. Contracts behind a proxy, or that need special constructor values, often cannot be set up.</li>
        <li>This is a one-time snapshot. Contracts verified after it are not on it.</li>
      </ul>
      <p className="scan-board-cta"><Link className="button button--blue chamfer" href="/app/scan">Scan a contract</Link></p>
    </>
  );
}
