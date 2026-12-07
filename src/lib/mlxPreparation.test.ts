import { expect, it, vi } from "vitest";
import { MlxModelProbe } from "./mlxPreparation";

it("coalesces pending A→B→A on the same connection without starting B", async () => {
  let finish!: () => void;
  const prepare = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const probe = new MlxModelProbe(prepare, vi.fn());
  const first = probe.ensure("url", "A");
  const obsolete = probe.ensure("url", "B");
  const latest = probe.ensure("url", "A");
  expect(prepare.mock.calls).toEqual([["url", "A"]]);
  finish();
  await Promise.all([first, obsolete, latest]);
  expect(prepare.mock.calls).toEqual([["url", "A"]]);
  expect(probe.state).toEqual({ phase: "ready" });
});

it("deduplicates health refreshes, ignores obsolete results, and retries only on request", async () => {
  const pending: { resolve: () => void; reject: (error: string) => void }[] = [];
  const prepare = vi.fn(
    () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
  );
  const changed = vi.fn();
  const probe = new MlxModelProbe(prepare, changed);
  const first = probe.ensure("url", "selected");
  await probe.ensure("url", "selected");
  expect(prepare.mock.calls).toHaveLength(1);
  probe.reset(); // disconnect / stop, even if the same URL and model reconnect
  const skipped = probe.ensure("url", "other");
  probe.reset();
  const second = probe.ensure("url", "selected");
  expect(prepare.mock.calls).toEqual([["url", "selected"]]);
  pending[0].reject("obsolete connection");
  await Promise.all([first, skipped]);
  expect(probe.state?.phase).toBe("preparing");
  expect(prepare.mock.calls).toEqual([
    ["url", "selected"],
    ["url", "selected"],
  ]);
  pending[1].reject("disk full");
  await second;
  expect(probe.state).toEqual({ phase: "failed", error: "disk full" });
  await probe.ensure("url", "selected");
  expect(prepare.mock.calls).toHaveLength(2);
  const retry = probe.ensure("url", "selected", true);
  pending[2].resolve();
  await retry;
  expect(probe.state?.phase).toBe("ready");
  const other = probe.ensure("url", "other");
  expect(probe.state?.phase).toBe("preparing");
  pending[3].resolve();
  await other;
  expect(prepare).toHaveBeenLastCalledWith("url", "other");
});
