import { NextResponse } from "next/server";
import { refreshAllJobs } from "@/lib/ats/fetch-all";
import { loadJobs, persistJobs } from "@/lib/jobs/store";
import { purgeSoftMarksAfterRefresh } from "@/lib/tracking/purge-closed";

export const runtime = "nodejs";
/** Pro allows up to 300s; Hobby caps lower — chunked refresh stays under ~60s. */
export const maxDuration = 300;

function cronSecretConfigured(): boolean {
  return Boolean(process.env.CRON_SECRET);
}

function authorize(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    // In local/dev without secret, allow only when not in production
    return process.env.NODE_ENV !== "production";
  }
  const header = request.headers.get("authorization");
  if (header === `Bearer ${secret}`) return true;
  const url = new URL(request.url);
  if (url.searchParams.get("secret") === secret) return true;
  return false;
}

async function handleRefresh(request: Request) {
  if (!authorize(request)) {
    return NextResponse.json(
      {
        error: "Unauthorized",
        cronSecretConfigured: cronSecretConfigured(),
        hint: cronSecretConfigured()
          ? "Send Authorization: Bearer <CRON_SECRET> (Vercel Cron does this automatically)."
          : "Set CRON_SECRET in Vercel Project → Settings → Environment Variables, then redeploy. Vercel Cron will send it as Authorization Bearer.",
      },
      { status: 401 },
    );
  }

  try {
    const existing = await loadJobs();
    // Daily cron: small discovery batch + rotating board slice so Hobby/Pro
    // time limits can't leave the store stale for weeks.
    const companyLimit = Number(process.env.CRON_COMPANY_LIMIT ?? "80");
    const discoverBatch = Number(process.env.DISCOVER_BATCH_SIZE ?? "15");
    const { jobs, summary } = await refreshAllJobs(existing.jobs, {
      discover: true,
      discoverBatchSize: discoverBatch,
      companyLimit: Number.isFinite(companyLimit) ? companyLimit : 80,
      concurrency: Number(process.env.ATS_CONCURRENCY ?? "8"),
    });
    const persist = await persistJobs(jobs, summary);
    const purge = await purgeSoftMarksAfterRefresh(jobs);

    return NextResponse.json({
      ok: true,
      summary,
      persist,
      purge,
      activeCount: jobs.filter((j) => j.status === "active").length,
      totalCount: jobs.length,
    });
  } catch (err) {
    console.error("[cron/refresh]", err);
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Refresh failed",
      },
      { status: 500 },
    );
  }
}

export async function GET(request: Request) {
  return handleRefresh(request);
}

export async function POST(request: Request) {
  return handleRefresh(request);
}
