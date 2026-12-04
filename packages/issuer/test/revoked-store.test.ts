import { describe, expect, test } from "bun:test";
import { publishRevoked, revokedPublisher } from "../src/revoked-store";

describe("revoked store", () => {
  test("an older reading of the database never stays in the store over a newer one", async () => {
    // The scheduled run read the list, then a revocation was made and written, then the run's write landed last.
    let db = ["cg-a"];
    const store = { value: "", puts: 0, async put(_key: string, value: string) { this.puts += 1; this.value = value; } };
    const to = revokedPublisher(store, "issuer")!;
    const scheduled = publishRevoked(to, async () => {
      const read = [...db];
      await Promise.resolve();
      return read;
    }, 1, "test");
    db = ["cg-a", "cg-b"];
    await publishRevoked(to, async () => [...db], 2, "test");
    expect(await scheduled).toBe(true);
    expect(JSON.parse(store.value).revoked).toEqual(["cg-a", "cg-b"]);
  });

  test("a write is repeated until it matches the database, in any order the database lists the ids", async () => {
    const lists = [["b", "a"], ["a", "b", "c"], ["c", "b", "a"]];
    const written: string[][] = [];
    const store = { async put(_key: string, value: string) { written.push(JSON.parse(value).revoked); } };
    expect(await publishRevoked(revokedPublisher(store, ""), async () => lists.shift() ?? ["a", "b", "c"], 1, "test")).toBe(true);
    expect(written).toEqual([["a", "b"], ["a", "b", "c"]]);
  });

  test("a list that never settles, a failing store or a failing database answer false; no store answers true", async () => {
    let n = 0;
    const store = { puts: 0, async put() { this.puts += 1; } };
    expect(await publishRevoked(revokedPublisher(store, "k"), async () => [`cg-${n++}`], 1, "test")).toBe(false);
    expect(store.puts).toBe(4);
    expect(await publishRevoked(revokedPublisher({ async put() { throw new Error("down"); } }, "k"), async () => [], 1, "test")).toBe(false);
    expect(await publishRevoked(revokedPublisher(store, "k"), async () => { throw new Error("no database"); }, 1, "test")).toBe(false);
    expect(revokedPublisher(undefined, "k")).toBeNull();
    expect(await publishRevoked(null, async () => [], 1, "test")).toBe(true);
  });
});
