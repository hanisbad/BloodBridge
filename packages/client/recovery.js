// A pending action contains just an operation and key. Never persist payloads
// or let a late acknowledgement delete a newer reservation for the same slot.
export async function openJournal(host) {
  if (typeof host !== "string" || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(host))
    throw new TypeError("Expected a native host name")
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("bloodbridge:" + host, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("pending")
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  db.onversionchange = () => db.close()

  // IndexedDB serializes overlapping read-write transactions, even between
  // extension contexts. Report ownership only after the transaction commits.
  function transaction(slot, mode, update) {
    return new Promise((resolve, reject) => {
      if (typeof slot !== "string" || !/^[a-z0-9_-]{1,64}$/.test(slot))
        throw new TypeError("Invalid action slot")
      const tx = db.transaction("pending", mode, { durability: "strict" })
      const store = tx.objectStore("pending")
      const request = store.get(slot)
      let result
      tx.onabort = () => reject(tx.error ?? new Error("Journal update aborted"))
      tx.oncomplete = () => resolve(result)
      request.onsuccess = () => { result = update(store, request.result) }
    })
  }

  return {
    async reserve(slot, operation) {
      if (typeof operation !== "string" || operation.length > 64 || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(operation))
        throw new TypeError("Invalid operation")
      return transaction(slot, "readwrite", (store, current) => {
        if (current) return { ...current, fresh: false }
        const action = { key: crypto.randomUUID(), operation }
        store.add(action, slot)
        return { ...action, fresh: true }
      })
    },
    read(slot) {
      return transaction(slot, "readonly", (_, action) => action)
    },
    clear(slot, key) {
      return transaction(slot, "readwrite", (store, current) => {
        if (!current || current.key !== key) return false
        store.delete(slot)
        return true
      })
    },
    close() { db.close() }
  }
}
