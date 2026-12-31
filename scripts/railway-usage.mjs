import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const timestamp = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function billingDate(value) {
  const match = typeof value === "string" && timestamp.exec(value);
  if (!match || !new Date(`${match[1]}T00:00:00Z`).toISOString().startsWith(match[1])) {
    throw new Error("Railway CLI returned an invalid billing date.");
  }
  return new Date(value);
}

function usdCents(dollars) {
  if (!Number.isFinite(dollars) || dollars < 0) {
    throw new Error("Railway CLI returned an invalid USD amount.");
  }
  // Shift the decimal before rounding to avoid changing decimal ties in multiplication.
  const [mantissa, exponent = "0"] = String(dollars).split("e");
  const cents = Math.round(Number(`${mantissa}e${Number(exponent) + 2}`));
  if (!Number.isSafeInteger(cents)) {
    throw new Error("Railway CLI returned an invalid USD amount.");
  }
  return cents;
}

export async function railwayUsage({ cli, workspaceId } = {}) {
  if (typeof cli !== "string" || !isAbsolute(cli) || cli.includes("\0")) {
    throw new Error("Railway CLI requires an absolute executable path.");
  }
  if (typeof workspaceId !== "string" || !uuid.test(workspaceId)) {
    throw new Error("Railway usage requires a workspace UUID.");
  }

  let stdout;
  try {
    ({ stdout } = await run(cli, ["usage", "--workspace", workspaceId, "--period", "current", "--json"], {
      encoding: "utf8",
      shell: false,
      timeout: 20_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    }));
  } catch {
    throw new Error("Railway CLI usage request failed.");
  }

  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error("Railway CLI returned invalid usage JSON.");
  }

  const resultWorkspaceId = data?.workspace?.id;
  if (typeof resultWorkspaceId !== "string" || resultWorkspaceId.toLowerCase() !== workspaceId.toLowerCase()) {
    throw new Error("Railway CLI returned usage for an unexpected workspace.");
  }
  if (data.isCurrentPeriod !== true) {
    throw new Error("Railway CLI did not return the current billing period.");
  }

  const start = billingDate(data.billingPeriod?.start);
  const end = billingDate(data.billingPeriod?.end);
  if (start >= end) {
    throw new Error("Railway CLI returned an invalid billing interval.");
  }

  return {
    start: start.toISOString(),
    end: end.toISOString(),
    current: usdCents(data.currentBillDollars),
    estimate: usdCents(data.estimatedBillDollars),
    usage: usdCents(data.currentUsageDollars),
  };
}
