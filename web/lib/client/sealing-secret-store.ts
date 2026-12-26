"use client";
// The browser's copy of a wallet's v3 sealing secret (docs/plan-pq-v3.md, 1b option C), in
// IndexedDB. X-Wing needs the raw bytes, so this cannot be a non-extractable WebCrypto key: anything
// running on this origin could read it, the same as the keys held in memory after unlocking. The
// secret alone opens nothing; it is mixed with the wallet's signature (packages/core identity.ts).
// `backedUp` stays false until the person confirms they saved the backup file; nothing new is sealed
// to the v3 key before that.

const DB_NAME = "enclaus";
const STORE = "sealing-secrets";

export interface StoredSealingSecret {
  /** Wallet address, lower case (the record's key). */
  address: string;
  secret: Uint8Array;
  /** Key id of the v3 key this secret gives with that wallet. */
  keyId: string;
  backedUp: boolean;
  createdAt: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("This browser has no IndexedDB (a private window?), so it cannot keep your sealing secret."));
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "address" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("could not open the browser's storage"));
  });
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error ?? new Error("the browser's storage refused the change"));
      transaction.onabort = () => reject(transaction.error ?? new Error("the browser's storage refused the change"));
    });
  } finally {
    db.close();
  }
}

export async function readSealingSecret(address: string): Promise<StoredSealingSecret | null> {
  return ((await run("readonly", (store) => store.get(address.toLowerCase()))) as StoredSealingSecret | undefined) ?? null;
}

export async function writeSealingSecret(record: StoredSealingSecret): Promise<void> {
  await run("readwrite", (store) => store.put({ ...record, address: record.address.toLowerCase() }));
  // Ask the browser not to evict this origin's storage under pressure (best effort; some browsers ask the user).
  await navigator.storage?.persist?.().catch(() => false);
}
