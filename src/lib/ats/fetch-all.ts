import { discoverNewBoards, getEffectiveAllowlist } from "./discover";
import { fetchAshbyJobs } from "./ashby";
import { fetchGreenhouseJobs } from "./greenhouse";
import { fetchLeverJobs } from "./lever";
import { dedupeJobs, normalizeJob, sortJobs } from "./normalize";
import {
  ATS_CONCURRENCY,
  ATS_FETCH_DELAY_MS,
  mapPool,
  sleep,
} from "./rate-limit";
import type {
  CompanyAllowlistEntry,
  FetchCompanyResult,
  NormalizedJob,
  RefreshSummary,
} from "./types";

export async function fetchCompany(
  company: CompanyAllowlistEntry,
): Promise<FetchCompanyResult> {
  switch (company.provider) {
    case "greenhouse":
      return fetchGreenhouseJobs(company);
    case "lever":
      return fetchLeverJobs(company);
    case "ashby":
      return fetchAshbyJobs(company);
    default:
      return {
        company,
        ok: false,
        jobs: [],
        error: `Unknown provider`,
        fetchedAt: new Date().toISOString(),
      };
  }
}

/**
 * Fetch one allowlisted company and merge into the existing job set.
 * Used when a user Watches a company so roles appear without a full refresh.
 */
export async function refreshCompanyJobs(
  company: CompanyAllowlistEntry,
  previous: NormalizedJob[] = [],
): Promise<RefreshResult> {
  const startedAt = new Date().toISOString();
  const previousById = new Map(previous.map((j) => [j.id, j]));
  const boardKey = `${company.provider}:${company.boardToken}`;

  const result = await fetchCompany(company);
  if (!result.ok) {
    return {
      jobs: previous,
      summary: {
        startedAt,
        finishedAt: new Date().toISOString(),
        companiesAttempted: 1,
        companiesSucceeded: 0,
        companiesFailed: 1,
        rawJobsFetched: 0,
        designJobsMatched: previous.filter((j) => j.status === "active").length,
        upserted: previous.length,
        markedPotentiallyClosed: 0,
        failures: [
          {
            company: company.name,
            provider: company.provider,
            error: result.error ?? "Unknown error",
          },
        ],
      },
    };
  }

  const nowIso = new Date().toISOString();
  const fromCompany: NormalizedJob[] = [];
  const seenIds = new Set<string>();

  for (const raw of result.jobs) {
    const provisional = normalizeJob(raw, nowIso, null);
    if (!provisional) continue;
    const withExisting = normalizeJob(
      raw,
      nowIso,
      previousById.get(provisional.id) ?? null,
    );
    if (withExisting) {
      fromCompany.push(withExisting);
      seenIds.add(withExisting.id);
    }
  }

  let markedPotentiallyClosed = 0;
  const keptOthers: NormalizedJob[] = [];
  for (const prev of previous) {
    const sameBoard = `${prev.provider}:${prev.boardToken}` === boardKey;
    if (!sameBoard) {
      keptOthers.push(prev);
      continue;
    }
    if (seenIds.has(prev.id)) continue;
    markedPotentiallyClosed += 1;
    keptOthers.push({ ...prev, status: "potentially_closed" });
  }

  const jobs = sortJobs(dedupeJobs([...keptOthers, ...fromCompany]));
  return {
    jobs,
    summary: {
      startedAt,
      finishedAt: new Date().toISOString(),
      companiesAttempted: 1,
      companiesSucceeded: 1,
      companiesFailed: 0,
      rawJobsFetched: result.jobs.length,
      designJobsMatched: fromCompany.filter((j) => j.status === "active")
        .length,
      upserted: jobs.length,
      markedPotentiallyClosed,
      failures: [],
    },
  };
}

export interface RefreshResult {
  jobs: NormalizedJob[];
  summary: RefreshSummary;
}

export interface RefreshOptions {
  /** Probe unseen ATS candidates and auto-promote design-hiring boards. */
  discover?: boolean;
  /** Override discover batch size (defaults via DISCOVER_BATCH_SIZE / 30). */
  discoverBatchSize?: number;
  /**
   * Max boards to fetch this run. When set with a rotating offset, cron can
   * finish under Vercel time limits and cover the full allowlist across days.
   */
  companyLimit?: number;
  /** Absolute offset into the allowlist before wrapping (defaults to day-based). */
  companyOffset?: number;
  /** Parallel board fetches (defaults to ATS_CONCURRENCY). */
  concurrency?: number;
}

function rotatingSlice<T>(
  items: T[],
  offset: number,
  limit: number | undefined,
): { slice: T[]; offset: number; limit: number } {
  if (items.length === 0) return { slice: [], offset: 0, limit: 0 };
  const start = ((offset % items.length) + items.length) % items.length;
  const take =
    limit === undefined
      ? items.length
      : Math.max(0, Math.min(Math.floor(limit), items.length));
  if (take === 0) return { slice: [], offset: start, limit: 0 };
  if (take >= items.length) {
    return { slice: items, offset: start, limit: items.length };
  }
  const rotated = items.slice(start).concat(items.slice(0, start));
  return { slice: rotated.slice(0, take), offset: start, limit: take };
}

/**
 * Optionally discover new boards, then fetch allowlisted boards
 * (parallel, rate-limit friendly), normalize, filter design titles,
 * dedupe, and merge lifecycle timestamps.
 */
export async function refreshAllJobs(
  previous: NormalizedJob[] = [],
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const startedAt = new Date().toISOString();

  let discoverySummary: RefreshSummary["discovery"];
  let allowlist: CompanyAllowlistEntry[];

  if (options.discover !== false) {
    const discovered = await discoverNewBoards({
      batchSize: options.discoverBatchSize,
    });
    discoverySummary = discovered.summary;
    allowlist = discovered.allowlist;
  } else {
    allowlist = await getEffectiveAllowlist();
  }

  const dayOffset = Math.floor(Date.now() / 86_400_000);
  const requestedOffset = options.companyOffset ?? dayOffset * (options.companyLimit ?? allowlist.length);
  const { slice: fetchList, offset, limit } = rotatingSlice(
    allowlist,
    requestedOffset,
    options.companyLimit,
  );
  const concurrency = options.concurrency ?? ATS_CONCURRENCY;
  const chunked = limit < allowlist.length;

  const previousById = new Map(previous.map((j) => [j.id, j]));

  const failures: RefreshSummary["failures"] = [];
  let companiesSucceeded = 0;
  let companiesFailed = 0;
  let rawJobsFetched = 0;
  const normalized: NormalizedJob[] = [];
  const seenIds = new Set<string>();

  const results = await mapPool(fetchList, concurrency, async (company) => {
    const result = await fetchCompany(company);
    // Small stagger so we don't burst public ATS endpoints.
    await sleep(Math.min(ATS_FETCH_DELAY_MS, 80));
    return result;
  });

  for (const result of results) {
    const company = result.company;
    if (!result.ok) {
      companiesFailed += 1;
      failures.push({
        company: company.name,
        provider: company.provider,
        error: result.error ?? "Unknown error",
      });
      // On failure, preserve previous jobs for this company (don't mark closed)
      for (const job of previous) {
        if (
          job.companyName === company.name &&
          job.provider === company.provider &&
          job.boardToken === company.boardToken
        ) {
          normalized.push(job);
          seenIds.add(job.id);
        }
      }
    } else {
      companiesSucceeded += 1;
      rawJobsFetched += result.jobs.length;
      const nowIso = new Date().toISOString();
      for (const raw of result.jobs) {
        // Provisional normalize to resolve stable id, then merge lifecycle
        const provisional = normalizeJob(raw, nowIso, null);
        if (!provisional) continue;
        const withExisting = normalizeJob(
          raw,
          nowIso,
          previousById.get(provisional.id) ?? null,
        );
        if (withExisting) {
          normalized.push(withExisting);
          seenIds.add(withExisting.id);
        }
      }
    }
  }

  // Mark previously active jobs missing from successful fetches as potentially closed
  let markedPotentiallyClosed = 0;
  const successfullyFetchedCompanies = new Set(
    fetchList
      .filter(
        (c) =>
          !failures.some(
            (f) => f.company === c.name && f.provider === c.provider,
          ),
      )
      .map((c) => `${c.provider}:${c.boardToken}`),
  );

  for (const prev of previous) {
    if (seenIds.has(prev.id)) continue;
    const key = `${prev.provider}:${prev.boardToken}`;
    if (!successfullyFetchedCompanies.has(key)) {
      // Not fetched this run (chunked / failed) — keep as-is
      if (!normalized.some((j) => j.id === prev.id)) {
        normalized.push(prev);
      }
      continue;
    }
    markedPotentiallyClosed += 1;
    normalized.push({
      ...prev,
      status: "potentially_closed",
      // Preserve application-relevant fields; do not wipe history
    });
  }

  const jobs = sortJobs(dedupeJobs(normalized));
  const finishedAt = new Date().toISOString();

  return {
    jobs,
    summary: {
      startedAt,
      finishedAt,
      companiesAttempted: fetchList.length,
      companiesSucceeded,
      companiesFailed,
      rawJobsFetched,
      designJobsMatched: jobs.filter((j) => j.status === "active").length,
      upserted: jobs.length,
      markedPotentiallyClosed,
      failures,
      discovery: discoverySummary,
      chunk: chunked
        ? {
            offset,
            limit,
            allowlistSize: allowlist.length,
            concurrency,
          }
        : {
            offset: 0,
            limit: allowlist.length,
            allowlistSize: allowlist.length,
            concurrency,
          },
    },
  };
}
