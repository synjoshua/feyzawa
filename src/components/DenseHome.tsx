"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import type { NormalizedJob } from "@/lib/ats/types";
import { relativeTime } from "@/lib/format";
import { fetchApplications } from "@/lib/tracking/client";
import { buildAppByJobMap } from "@/lib/tracking/app-utils";
import {
  closedJobIdSet,
  filterOpenSoftApps,
  purgeLocalSoftMarksForClosedJobs,
} from "@/lib/tracking/purge-closed";
import type {
  ApplicationRecord,
  ApplicationStatus,
} from "@/lib/tracking/types";
import {
  AppliedBadge,
  AppliedButton,
  isPipelineStatus,
} from "./AppliedButton";
import {
  ExperienceBadge,
  StatusBadge,
  WorkStyleBadge,
} from "./Badges";
import { BookmarkButton } from "./BookmarkButton";
import { CompanyLogo } from "./CompanyLogo";
import { NotInterestedButton } from "./NotInterestedButton";
import { HeaderFrame } from "./HeaderFrame";
import {
  IconSaved,
  IconTracker,
  IconWatch,
} from "./HomeIcons";
import { BrandLink, HeaderNav } from "./NavChrome";

type Props = {
  initialJobs: NormalizedJob[];
  updatedAt: string | null;
  source: string;
  companies: string[];
  watchedCompanies: string[];
  signedIn?: boolean;
  /** Server-hydrated applications so reload keeps account state */
  initialApplications?: ApplicationRecord[];
};

type QuickKey =
  | "all"
  | "intern"
  | "new_grad"
  | "senior"
  | "california"
  | "remote";

const CATEGORY_CHIPS: { key: QuickKey; label: string }[] = [
  { key: "all", label: "All" },
  { key: "intern", label: "Intern" },
  { key: "new_grad", label: "New grad" },
  { key: "senior", label: "Senior" },
  { key: "california", label: "California" },
  { key: "remote", label: "Remote" },
];

function isSeniorBand(band: string): boolean {
  return band === "senior" || band === "mid";
}

type SortKey = "default" | "newest" | "oldest";

function jobPostedMs(job: {
  postedAt: string | null;
  firstSeenAt: string;
}): number {
  const raw = job.postedAt || job.firstSeenAt;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

export function DenseHome({
  initialJobs,
  updatedAt,
  source,
  companies,
  watchedCompanies,
  signedIn = false,
  initialApplications = [],
}: Props) {
  const [q, setQ] = useState("");
  const [chip, setChip] = useState<QuickKey>("all");
  const [company, setCompany] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState("");
  const [appByJob, setAppByJob] = useState<
    Map<string, { id: string; status: ApplicationStatus }>
  >(() =>
    buildAppByJobMap(
      filterOpenSoftApps(initialApplications, closedJobIdSet(initialJobs)),
      initialJobs,
    ),
  );
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const closed = closedJobIdSet(initialJobs);
      purgeLocalSoftMarksForClosedJobs(closed);
      // Merge server + local + any cloud sync of browser-only rows
      const { applications } = await fetchApplications();
      if (cancelled) return;
      const openApps = filterOpenSoftApps(applications, closed);
      setAppByJob(buildAppByJobMap(openApps, initialJobs));
    })();
    return () => {
      cancelled = true;
    };
  }, [initialJobs, initialApplications]);

  async function refreshJobs() {
    setRefreshing(true);
    setRefreshMsg("Fetching Greenhouse / Lever / Ashby…");
    try {
      const res = await fetch("/api/jobs/refresh", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRefreshMsg(data.error || "Refresh failed");
        return;
      }
      setRefreshMsg(
        `Updated · ${data.activeCount ?? 0} active design roles`,
      );
      router.refresh();
    } catch {
      setRefreshMsg("Network error while refreshing");
    } finally {
      setRefreshing(false);
    }
  }

  const activeJobs = useMemo(
    () => initialJobs.filter((j) => j.status === "active"),
    [initialJobs],
  );

  // Same visibility rules as the Open roles list (hide not-interested / siblings).
  const visibleJobs = useMemo(
    () =>
      activeJobs.filter(
        (j) => appByJob.get(j.id)?.status !== "not_interested",
      ),
    [activeJobs, appByJob],
  );

  const companyCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const job of visibleJobs) {
      map.set(job.companyName, (map.get(job.companyName) ?? 0) + 1);
    }
    return map;
  }, [visibleJobs]);

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    const list = visibleJobs.filter((job) => {
      if (query) {
        const hay =
          `${job.title} ${job.companyName} ${job.locationText}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (company && job.companyName !== company) return false;

      switch (chip) {
        case "intern":
          return job.isInternship || job.experienceBand === "intern";
        case "new_grad":
          return job.experienceBand === "new_grad";
        case "senior":
          return isSeniorBand(job.experienceBand);
        case "california":
          return job.isCalifornia;
        case "remote":
          return job.isRemote;
        default:
          return true;
      }
    });

    // Bookmarked (saved) first, open roles next, already-applied last
    const rank = (jobId: string) => {
      const status = appByJob.get(jobId)?.status;
      if (status === "saved") return 0;
      if (status && isPipelineStatus(status)) return 2;
      return 1;
    };
    return [...list].sort((a, b) => {
      const byTrack = rank(a.id) - rank(b.id);
      if (byTrack !== 0) return byTrack;
      if (sort === "newest") return jobPostedMs(b) - jobPostedMs(a);
      if (sort === "oldest") return jobPostedMs(a) - jobPostedMs(b);
      return 0;
    });
  }, [visibleJobs, q, chip, company, appByJob, sort]);

  const internCount = visibleJobs.filter((j) => j.isInternship).length;
  const caCount = visibleJobs.filter((j) => j.isCalifornia).length;
  const remoteCount = visibleJobs.filter((j) => j.isRemote).length;

  function applyQuick(next: QuickKey) {
    // Sync update — avoids transition “steeping” flicker in the status strip
    setChip(next);
  }

  function runSearch(e: FormEvent) {
    e.preventDefault();
    document.getElementById("open-roles")?.scrollIntoView({ behavior: "smooth" });
  }

  function countForFilter(key: QuickKey): number {
    switch (key) {
      case "intern":
        return internCount;
      case "new_grad":
        return visibleJobs.filter((j) => j.experienceBand === "new_grad")
          .length;
      case "senior":
        return visibleJobs.filter((j) => isSeniorBand(j.experienceBand)).length;
      case "california":
        return caCount;
      case "remote":
        return remoteCount;
      case "all":
      default:
        return visibleJobs.length;
    }
  }

  // Same keys/order as chips (skip All) so highlight maps 1:1 left→right
  const filterStats = CATEGORY_CHIPS.filter((c) => c.key !== "all").map(
    (c) => ({
      key: c.key,
      label: c.label,
      count: countForFilter(c.key),
    }),
  );

  return (
    <div className="min-h-screen bg-[#f2e8de] pb-16">
      <HeaderFrame
        brand={<BrandLink as="h1" />}
        nav={<HeaderNav signedIn={signedIn} />}
        below={
          <form
            onSubmit={runSearch}
            className="flex items-center gap-2 rounded-full bg-porcelain p-1 pl-4 shadow-soft"
          >
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Title, company, location…"
              className="min-w-0 flex-1 bg-transparent py-2.5 text-sm text-ink outline-none placeholder:text-ink-soft/50"
              aria-label="Search roles"
            />
            <div className="relative hidden shrink-0 sm:block">
              <select
                value={company}
                onChange={(e) => setCompany(e.target.value)}
                className="max-w-[12rem] appearance-none truncate rounded-full bg-[#f2e8de] py-1.5 pl-3 pr-8 text-xs text-ink outline-none"
                aria-label="Filter by company"
              >
                <option value="">All companies</option>
                {companies.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <svg
                viewBox="0 0 12 12"
                className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-ink-soft"
                aria-hidden
              >
                <path
                  d="M2.5 4.25 6 7.75l3.5-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <button
              type="submit"
              className="focus-ring shrink-0 rounded-full bg-ink px-4 py-2 text-sm font-medium text-porcelain"
            >
              Search
            </button>
          </form>
        }
      />

      <div className="relative z-10 mx-auto mt-5 max-w-6xl px-4 sm:mt-6 sm:px-6">
        <section className="animate-pour overflow-hidden rounded-[1.35rem] border border-[var(--line)] bg-porcelain shadow-panel">
          {/* Group 1: filter chips — one job, same control type */}
          <div className="tea-scroll flex gap-1 overflow-x-auto border-b border-[var(--line)] px-3 pb-0 pt-5 sm:pt-6">
            {CATEGORY_CHIPS.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={() => applyQuick(c.key)}
                className={`focus-ring shrink-0 border-b-2 px-3 pb-2.5 text-sm font-medium transition-colors ${
                  chip === c.key
                    ? "border-gold text-ink"
                    : "border-transparent text-ink-soft hover:text-ink"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="space-y-5 p-4 sm:p-5">
            {/* Group 2: role counts — similarity + proximity (all number tiles) */}
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-soft">
                Role counts
              </p>
              <div className="mt-2 grid w-full grid-cols-5 gap-1.5 sm:gap-2">
                {filterStats.map((stat) => (
                  <button
                    key={stat.key}
                    type="button"
                    onClick={() => applyQuick(stat.key)}
                    className={`focus-ring w-full rounded-xl border px-1.5 py-2.5 text-left transition sm:px-3 sm:py-3 ${
                      chip === stat.key
                        ? "border-gold bg-[#e5bf55]/30"
                        : "border-[var(--line)] bg-[#f2e8de]/50 hover:border-gold hover:bg-[#e5bf55]/20"
                    }`}
                  >
                    <p className="text-lg font-semibold tabular-nums text-ink sm:text-xl">
                      {stat.count}
                    </p>
                    <p className="mt-0.5 text-[10px] leading-tight text-ink-soft sm:text-xs">
                      {stat.label}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            {/* Your tools — icons only, never mixed with counts */}
            <div className="border-t border-[var(--line)] pt-4">
              <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-soft">
                Your tools
              </p>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <Link
                  href="/watchlist"
                  className="focus-ring flex flex-col items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[#f2e8de]/40 px-2 py-3 text-center transition hover:border-gold hover:bg-[#e5bf55]/20"
                >
                  <IconWatch className="h-6 w-6 text-[#6f675f]" />
                  <span className="text-xs font-medium text-ink">Watchlist</span>
                  <span className="text-[10px] text-ink-soft">
                    {watchedCompanies.length} companies
                  </span>
                </Link>
                <Link
                  href="/saved"
                  className="focus-ring flex flex-col items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[#f2e8de]/40 px-2 py-3 text-center transition hover:border-gold hover:bg-[#e5bf55]/20"
                >
                  <IconSaved className="h-6 w-6 text-[#6f675f]" />
                  <span className="text-xs font-medium text-ink">Saved</span>
                  <span className="text-[10px] text-ink-soft">Bookmarks</span>
                </Link>
                <Link
                  href="/tracker"
                  className="focus-ring flex flex-col items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[#f2e8de]/40 px-2 py-3 text-center transition hover:border-gold hover:bg-[#e5bf55]/20"
                >
                  <IconTracker className="h-6 w-6 text-[#6f675f]" />
                  <span className="text-xs font-medium text-ink">Tracker</span>
                  <span className="text-[10px] text-ink-soft">Applications</span>
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* Status strip + live refresh */}
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl border border-[var(--line)] bg-porcelain/90 px-3 py-2.5 text-sm text-ink-soft shadow-soft">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-chartreuse/25 text-xs text-gold">
            ●
          </span>
          <p className="min-w-0 flex-1">
            <span className="inline-block min-w-[1.5ch] font-semibold tabular-nums text-ink">
              {filtered.length}
            </span>{" "}
            roles
            {updatedAt
              ? ` · verified ${relativeTime(updatedAt)} · ${source}`
              : " · not refreshed yet"}
            {refreshMsg ? (
              <span className="mt-0.5 block text-xs text-ink">{refreshMsg}</span>
            ) : (
              <span className="mt-0.5 block text-xs">
                Updates daily at 7:00 AM Pacific — tap Refresh anytime for a live pull.
              </span>
            )}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {(q || chip !== "all" || company || sort !== "newest") && (
              <button
                type="button"
                onClick={() => {
                  setQ("");
                  setChip("all");
                  setCompany("");
                  setSort("newest");
                }}
                className="focus-ring text-xs text-gold underline-offset-2 hover:underline"
              >
                Reset
              </button>
            )}
            <button
              type="button"
              onClick={refreshJobs}
              disabled={refreshing}
              className="focus-ring rounded-full bg-jade px-3.5 py-1.5 text-xs font-medium text-porcelain disabled:opacity-60"
            >
              {refreshing ? "Refreshing…" : "Refresh jobs"}
            </button>
          </div>
        </div>

        {/* Company watch — opt-in only; empty until user taps Watch */}
        <section className="animate-pour stagger-2 mt-5">
          <div className="mb-2 flex items-baseline justify-between px-0.5">
            <h2 className="brand-display text-2xl text-ink">Company watch</h2>
            <Link href="/watchlist" className="text-xs text-gold hover:underline">
              Manage →
            </Link>
          </div>
          {watchedCompanies.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-[var(--line)] bg-porcelain/60 px-4 py-5 text-sm text-ink-soft">
              {signedIn ? (
                <>
                  Nothing watched yet.{" "}
                  <Link href="/watchlist" className="text-gold hover:underline">
                    Pick companies
                  </Link>{" "}
                  to pin them here.
                </>
              ) : (
                <>
                  <Link href="/login" className="text-gold hover:underline">
                    Sign in
                  </Link>{" "}
                  and watch companies to pin them here.
                </>
              )}
            </p>
          ) : (
            <div className="tea-scroll flex gap-2 overflow-x-auto pb-2">
              {watchedCompanies.map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => {
                    // Second click clears the company filter
                    setCompany((prev) => (prev === name ? "" : name));
                    setChip("all");
                    document
                      .getElementById("open-roles")
                      ?.scrollIntoView({ behavior: "smooth" });
                  }}
                  className={`focus-ring flex shrink-0 items-center gap-2.5 rounded-2xl border px-3 py-2 text-left transition ${
                    company === name
                      ? "border-jade bg-jade text-porcelain"
                      : "border-[var(--line)] bg-porcelain hover:border-gold/50"
                  }`}
                >
                  <CompanyLogo companyName={name} size="sm" />
                  <span>
                    <p className="text-sm font-medium">{name}</p>
                    <p
                      className={`text-[11px] ${company === name ? "text-porcelain/80" : "text-ink-soft"}`}
                    >
                      {companyCounts.get(name) ?? 0} open
                    </p>
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Open roles — full filtered list */}
        <section id="open-roles" className="mt-5 scroll-mt-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-0.5">
            <h2 className="brand-display text-2xl text-ink sm:text-3xl">
              Open roles
            </h2>
            <div className="flex items-center gap-2">
              <label className="relative inline-flex text-xs text-ink-soft">
                <span className="sr-only">Sort by</span>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as SortKey)}
                  className="focus-ring appearance-none rounded-full border border-[var(--line)] bg-porcelain py-1.5 pl-3 pr-8 text-xs font-medium leading-none text-ink"
                >
                  <option value="newest">Newest posted</option>
                  <option value="oldest">Oldest posted</option>
                  <option value="default">Default order</option>
                </select>
                <svg
                  viewBox="0 0 12 12"
                  className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-ink-soft"
                  aria-hidden
                >
                  <path
                    d="M2.5 4.25 6 7.75l3.5-3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </label>
              <span className="text-xs text-ink-soft">
                {filtered.length} matching
              </span>
            </div>
          </div>

          <ul className="tea-surface divide-y divide-[var(--line)] overflow-hidden rounded-[1.25rem]">
            {filtered.length === 0 ? (
              <li className="px-4 py-12 text-center text-sm text-ink-soft">
                {company && (companyCounts.get(company) ?? 0) === 0
                  ? `No design roles stored for ${company} yet — tap Refresh jobs (while signed in) to pull their board.`
                  : "No matching roles — reset filters or refresh allowlist boards."}
              </li>
            ) : (
              filtered.map((job) => {
                const tracked = appByJob.get(job.id);
                const applied = tracked
                  ? isPipelineStatus(tracked.status)
                  : false;
                const bookmarked = tracked?.status === "saved";
                return (
                  <li
                    key={job.id}
                    className={`job-row ${
                      bookmarked
                        ? "bg-[#f2e8de]/80"
                        : applied
                          ? "bg-[#ebe6df]/70 opacity-60"
                          : ""
                    }`}
                  >
                    <div
                      className={`flex flex-col gap-2.5 px-3.5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4 ${
                        bookmarked
                          ? "border-l-[3px] border-l-[#c9a85a]"
                          : applied
                            ? "border-l-[3px] border-l-[#b0a69a]"
                            : ""
                      }`}
                    >
                      <div
                        className={`flex min-w-0 items-start gap-3 ${
                          applied ? "grayscale" : ""
                        }`}
                      >
                        <CompanyLogo companyName={job.companyName} />
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              href={`/jobs/${job.id}`}
                              className={`focus-ring text-[15px] font-medium hover:text-gold ${
                                applied ? "text-ink-soft" : "text-ink"
                              }`}
                            >
                              {job.title}
                            </Link>
                            {applied && tracked ? (
                              <AppliedBadge status={tracked.status} />
                            ) : null}
                            <StatusBadge value={job.status} />
                          </div>
                          <p
                            className={`text-xs sm:text-sm ${
                              applied ? "text-ink-soft/70" : "text-ink-soft"
                            }`}
                          >
                            {job.companyName}
                            {job.locationText ? ` · ${job.locationText}` : ""}
                            {job.postedAt || job.firstSeenAt
                              ? ` · Posted ${relativeTime(job.postedAt || job.firstSeenAt)}`
                              : ""}
                          </p>
                          <div
                            className={`flex flex-wrap gap-1 ${
                              applied ? "opacity-70" : ""
                            }`}
                          >
                            <ExperienceBadge value={job.experienceBand} />
                            <WorkStyleBadge value={job.workStyle} />
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <BookmarkButton
                          job={job}
                          initialSavedId={bookmarked ? tracked?.id ?? null : null}
                          onChange={(saved, id) => {
                            setAppByJob((prev) => {
                              const next = new Map(prev);
                              if (saved && id) {
                                next.set(job.id, { id, status: "saved" });
                              } else if (next.get(job.id)?.status === "saved") {
                                next.delete(job.id);
                              }
                              return next;
                            });
                          }}
                        />
                        <NotInterestedButton
                          job={job}
                          initialActive={tracked?.status === "not_interested"}
                          initialId={
                            tracked?.status === "not_interested"
                              ? tracked.id
                              : null
                          }
                          onChange={(active, id) => {
                            setAppByJob((prev) => {
                              const next = new Map(prev);
                              if (active && id) {
                                next.set(job.id, {
                                  id,
                                  status: "not_interested",
                                });
                              } else if (
                                next.get(job.id)?.status === "not_interested"
                              ) {
                                next.delete(job.id);
                              }
                              return next;
                            });
                          }}
                        />
                        <Link
                          href={`/jobs/${job.id}`}
                          className="focus-ring rounded-full border border-[var(--line)] px-3 py-1.5 text-xs text-ink-soft"
                        >
                          Details
                        </Link>
                        <AppliedButton
                          job={job}
                          initialStatus={
                            tracked && isPipelineStatus(tracked.status)
                              ? tracked.status
                              : null
                          }
                          initialId={
                            tracked && isPipelineStatus(tracked.status)
                              ? tracked.id
                              : null
                          }
                          onChange={(status, id) => {
                            setAppByJob((prev) => {
                              const next = new Map(prev);
                              if (!status || !id) next.delete(job.id);
                              else next.set(job.id, { id, status });
                              return next;
                            });
                          }}
                        />
                        {applied ? (
                          <a
                            href={job.applyUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="focus-ring rounded-full border border-[var(--line)] px-3 py-1.5 text-xs text-ink-soft"
                          >
                            Open listing
                          </a>
                        ) : (
                          <a
                            href={job.applyUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="focus-ring rounded-full bg-jade px-3 py-1.5 text-xs font-medium text-porcelain"
                          >
                            Apply
                          </a>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })
            )}
          </ul>
        </section>

        {/* Tracker entry */}
        <Link
          href="/tracker"
          className="focus-ring mt-5 flex items-center gap-3 rounded-2xl border border-[var(--line)] bg-gradient-to-r from-foam to-porcelain px-4 py-3.5 shadow-soft transition hover:border-gold/45"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-jade text-sm font-semibold text-porcelain">
            T
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-ink">
              Application tracker
            </span>
            <span className="block text-xs text-ink-soft">
              Saved · Applied · Interviewing · Offer · Rejected — private notes
            </span>
          </span>
          <span className="text-gold">→</span>
        </Link>
      </div>
    </div>
  );
}
