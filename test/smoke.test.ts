import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { defineHarness, FileOmegaDurableTaskJournalStore } from "../src/smoke.js";

it("imports the Omega packages", () => {
  expect(typeof defineHarness).toBe("function");
  expect(typeof FileOmegaDurableTaskJournalStore).toBe("function");
});

it("file journal store persists across instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-"));
  try {
    const file = join(dir, "journal.jsonl");
    const a = new FileOmegaDurableTaskJournalStore(file);
    await a.save({
      taskId: "t1",
      epochId: "e1",
      stepId: "fix",
      idempotencyKey: "t1:fix",
      stepKind: "activity",
      status: "succeeded",
    } as never);
    const b = new FileOmegaDurableTaskJournalStore(file);
    const rec = await b.get("t1:fix");
    expect(rec?.status).toBe("succeeded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
