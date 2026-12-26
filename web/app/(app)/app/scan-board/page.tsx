import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { WEEKS } from "@/lib/scan-board";
import { shortAddress } from "@/lib/task-view";

export const metadata: Metadata = { title: "Scan board" };

const EXPLORER = "https://robinhoodchain.blockscout.com";

/** Public snapshots of Kestrel scans on recently verified contracts, newest week first (data in lib/scan-board.ts). */
export default function ScanBoardPage() {
  return (
    <>
      <PageHead
        eyebrow="Kestrel"
        title="Scan board"
        lead="Kestrel runs its fixed exploit search on the newest contracts verified on Sourcify for Robinhood Chain, week by week. Rows where an attack worked are masked; every other row is a contract where none of the attacks it tried worked. That is a narrow result, not an audit."
      />
      {WEEKS.map((week) => {
        const couldNotScan = week.counts.multiFile + week.counts.notSetUp + week.counts.compileFailed;
        return (
          <section key={week.label} className="scan-board-week">
            <div className="section-title"><h2>{week.label}</h2></div>
            <div className="stats">
              <div className="stat"><span>Contracts checked</span><b>{week.checked}</b><small>newest on Sourcify</small></div>
              <div className="stat"><span>None worked</span><b>{week.counts.noneWorked}</b><small>listed in full{week.counts.notCounted ? `; ${week.counts.notCounted} more not counted` : ""}</small></div>
              <div className="stat"><span>Could not scan</span><b>{couldNotScan}</b><small>{week.counts.multiFile} multi-file, {week.counts.notSetUp} setup, {week.counts.compileFailed} compile</small></div>
              <div className="stat"><span>Attack worked</span><b>{week.counts.attackWorked}</b><small>shown masked; owner first</small></div>
            </div>
            {week.correction && <p className="scan-board-correction">{week.correction}</p>}
            <div className="table-wrap">
              <table className="data data--static scan-board">
                <thead><tr><th>Contract</th><th>Address</th><th>Verified (UTC)</th><th className="right">Attacks tried</th><th>Result</th></tr></thead>
                <tbody>
                  {week.attackWorked.map((row) => (
                    <tr key={row.addressStart} className="scan-board-masked">
                      <td className="cell-title"><b aria-label="Name hidden">████████</b><span>solc {row.compiler}</span></td>
                      <td className="mono" aria-label="Address hidden">{row.addressStart}…████</td>
                      <td className="mono">{row.verifiedAt}</td>
                      <td className="num right">{row.tried}</td>
                      <td className="mono scan-board-worked">attack worked</td>
                    </tr>
                  ))}
                  {week.rows.map((row) => (
                    <tr key={row.address} className={row.notCounted ? "scan-board-void" : undefined}>
                      <td className="cell-title"><b>{row.name}</b><span>solc {row.compiler}</span></td>
                      <td className="mono"><a href={`${EXPLORER}/address/${row.address}`} target="_blank" rel="noreferrer" title={row.address}>{shortAddress(row.address)}</a></td>
                      <td className="mono">{row.verifiedAt}</td>
                      <td className="num right">{row.notCounted ? "" : row.tried}</td>
                      <td className="mono">{row.notCounted ? `not counted: ${row.notCounted}` : "none worked"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
      <div className="section-title"><h2>What this list does not say</h2></div>
      <ul className="scan-board-limits">
        <li>It does not say a contract is safe. Kestrel tries a fixed set of attacks; other bugs, and other ways to break a contract, may exist.</li>
        <li>Each scan ran on a fresh local copy that Kestrel set up itself, not on the live contract or its real state, balances or owners.</li>
        <li>Contracts where an attack worked are masked: no name, no full address. Details go to the contract owner first.</li>
        <li>Only verified contracts could be scanned. Week 1 read only a contract kept to one file of its own (its OpenZeppelin imports aside); from week 2 a contract verified across several files is flattened and scanned too. One behind a proxy, or that needs special constructor values or viaIR, still comes back could-not-check.</li>
        <li>Each week is a snapshot of the newest verified contracts at that time. Contracts verified since are not on it yet.</li>
      </ul>
      <p className="scan-board-cta"><Link className="button button--blue chamfer" href="/app/scan">Scan a contract</Link></p>
    </>
  );
}
