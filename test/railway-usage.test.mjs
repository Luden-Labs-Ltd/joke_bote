import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { railwayUsage } from "../scripts/railway-usage.mjs";

const workspaceId = "ed723da3-d064-4ceb-adbb-cb6c15827445";
const period = {
  start: "2026-12-17T18:34:10+07:00",
  end: "2027-01-17T11:34:10Z",
};
const response = {
  workspace: { id: workspaceId },
  isCurrentPeriod: true,
  billingPeriod: period,
  currentBillDollars: 10.075,
  estimatedBillDollars: 22.4745162712831,
  currentUsageDollars: 0,
};

async function stubCli(t, output, { stderr = "", exitCode = 0, expectedId = workspaceId } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "railway-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "railway stub");
  const args = ["usage", "--workspace", expectedId, "--period", "current", "--json"];
  await writeFile(cli, `#!${process.execPath}
    if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(args))}) {
      process.exit(42);
    }
    process.stdout.write(${JSON.stringify(output)});
    process.stderr.write(${JSON.stringify(stderr)});
    process.exitCode = ${exitCode};
  `, { mode: 0o700 });
  return cli;
}

test("reads the requested workspace and converts current usage to USD cents", async t => {
  const expectedId = workspaceId.toUpperCase();
  const cli = await stubCli(t, JSON.stringify(response), { expectedId });
  assert.deepEqual(await railwayUsage({ cli, workspaceId: expectedId }), {
    start: "2026-12-17T11:34:10.000Z",
    end: "2027-01-17T11:34:10.000Z",
    current: 1008,
    estimate: 2247,
    usage: 0,
  });
});

test("requires an absolute executable path and a workspace UUID", async () => {
  await assert.rejects(railwayUsage({ cli: "./railway", workspaceId }), /absolute executable path/);
  await assert.rejects(railwayUsage({ cli: "/not-executed", workspaceId: "--help" }), /workspace UUID/);
});

test("does not disclose subprocess output or command details on failure", async t => {
  const cli = await stubCli(t, "stdout-secret", { stderr: "stderr-secret", exitCode: 1 });
  await assert.rejects(railwayUsage({ cli, workspaceId }), error => {
    assert.equal(error.message, "Railway CLI usage request failed.");
    assert.deepEqual(Object.keys(error), []);
    assert.equal(error.cause, undefined);
    return true;
  });

  const invalidJson = await stubCli(t, "not JSON: secret-account-data");
  await assert.rejects(railwayUsage({ cli: invalidJson, workspaceId }), error => {
    assert.equal(error.message, "Railway CLI returned invalid usage JSON.");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("rejects mismatched workspace, stale period, invalid dates and invalid amounts", async t => {
  const cases = [
    [{ workspace: { id: "7c060c1f-9a0d-4e3d-9c11-cd2f2a966615" } }, /unexpected workspace/],
    [{ isCurrentPeriod: "true" }, /current billing period/],
    [{ isCurrentPeriod: false }, /current billing period/],
    [{ billingPeriod: { ...period, start: "2026-02-29T11:34:10Z" } }, /invalid billing date/],
    [{ billingPeriod: { ...period, start: "2026-12-17T11:34:10" } }, /invalid billing date/],
    [{ billingPeriod: { start: period.start } }, /invalid billing date/],
    [{ billingPeriod: { start: period.end, end: period.start } }, /invalid billing interval/],
    [{ currentBillDollars: "10.00" }, /invalid USD amount/],
    [{ estimatedBillDollars: null }, /invalid USD amount/],
    [{ currentUsageDollars: -1 }, /invalid USD amount/],
    [{ currentUsageDollars: undefined }, /invalid USD amount/],
    [{ currentUsageDollars: Number.MAX_SAFE_INTEGER }, /invalid USD amount/],
  ];
  for (const [fields, expected] of cases) {
    const cli = await stubCli(t, JSON.stringify({ ...response, ...fields }));
    await assert.rejects(railwayUsage({ cli, workspaceId }), expected);
  }
});
