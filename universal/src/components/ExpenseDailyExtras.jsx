import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_PAYER_ID,
  EXPENSE_CATEGORIES,
  aggregateByPayer,
  expenseMetaLine,
  formatHkd,
  formatMoney,
  normalizeExpensePayer,
  normalizePaymentMethod,
  payerLabel,
  paymentMethodLabel,
  toDateId,
} from "../data";
import { getFeatureMeta, getLastEnabledFeature, isFeatureEnabled } from "../data/featureFlags";

function shiftDateId(dateId, deltaDays) {
  const d = new Date(`${dateId}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  return toDateId(d);
}

/** Longest run of consecutive calendar days among sorted gap date ids (length ≥ 2). */
function longestConsecutiveGapRun(gaps) {
  if (gaps.length < 2) return null;
  let best = { length: 1, start: gaps[0], end: gaps[0] };
  let cur = { length: 1, start: gaps[0], end: gaps[0] };
  for (let i = 1; i < gaps.length; i += 1) {
    const prev = gaps[i - 1];
    const next = gaps[i];
    if (shiftDateId(prev, 1) === next) {
      cur.length += 1;
      cur.end = next;
    } else {
      if (cur.length > best.length) best = { ...cur };
      cur = { length: 1, start: next, end: next };
    }
  }
  if (cur.length > best.length) best = { ...cur };
  return best.length >= 2 ? best : null;
}

function sumByDate(expenses, dateId, field = "amount") {
  return expenses
    .filter((e) => e.date === dateId)
    .reduce((s, e) => s + (Number(e[field]) || 0), 0);
}

function topSpendCategoryForDate(expenses, dateId) {
  const byCat = {};
  expenses.forEach((e) => {
    if (e.date !== dateId) return;
    const amt = Number(e.amount) || 0;
    if (amt <= 0 || !e.categoryId) return;
    byCat[e.categoryId] = (byCat[e.categoryId] || 0) + amt;
  });
  const ranked = Object.entries(byCat)
    .map(([id, value]) => {
      const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
      return { id, label: meta?.label || id, color: meta?.color || "#64748b", value };
    })
    .sort((a, b) => b.value - a.value);
  return ranked[0] || null;
}

function rankedSpendCategoriesForDate(expenses, dateId, limit) {
  const byCat = {};
  expenses.forEach((e) => {
    if (e.date !== dateId) return;
    const amt = Number(e.amount) || 0;
    if (amt <= 0 || !e.categoryId) return;
    byCat[e.categoryId] = (byCat[e.categoryId] || 0) + amt;
  });
  const ranked = Object.entries(byCat)
    .map(([id, value]) => {
      const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
      return { id, label: meta?.label || id, color: meta?.color || "#64748b", value };
    })
    .sort((a, b) => b.value - a.value);
  return typeof limit === "number" ? ranked.slice(0, limit) : ranked;
}

function topTwoSpendCategoriesForDate(expenses, dateId) {
  return rankedSpendCategoriesForDate(expenses, dateId, 2);
}

function distinctSpendCategoryCountForDate(expenses, dateId) {
  const ids = new Set();
  expenses.forEach((e) => {
    if (e.date !== dateId) return;
    const amt = Number(e.amount) || 0;
    if (amt <= 0 || !e.categoryId) return;
    ids.add(e.categoryId);
  });
  return ids.size;
}

function maxDistinctCategoryCountBeforeDate(expenses, trip, beforeDateId) {
  if (!trip.startDate || beforeDateId <= trip.startDate) return { max: 0, dateId: null };
  let max = 0;
  let bestDate = null;
  for (let cursor = trip.startDate; cursor < beforeDateId; cursor = shiftDateId(cursor, 1)) {
    const n = distinctSpendCategoryCountForDate(expenses, cursor);
    if (n > max) {
      max = n;
      bestDate = cursor;
    }
  }
  return { max, dateId: bestDate };
}

function loggingStreak(expenses) {
  if (!expenses.length) return 0;
  const dates = new Set(expenses.map((e) => e.date).filter(Boolean));
  let streak = 0;
  let cursor = toDateId(new Date());
  // If today has no entry, start from yesterday (still count ongoing streak)
  if (!dates.has(cursor)) cursor = shiftDateId(cursor, -1);
  while (dates.has(cursor)) {
    streak += 1;
    cursor = shiftDateId(cursor, -1);
  }
  return streak;
}

const LOGGING_STREAK_MILESTONES = [3, 7, 14, 21, 30];

function loggingStreakMilestone(streak) {
  if (streak <= 0) {
    return { streak: 0, prev: 0, target: LOGGING_STREAK_MILESTONES[0], progressPct: 0, remaining: LOGGING_STREAK_MILESTONES[0], master: false };
  }
  let prev = 0;
  for (const target of LOGGING_STREAK_MILESTONES) {
    if (streak < target) {
      const span = target - prev;
      const progressPct = span > 0 ? Math.min(100, Math.round(((streak - prev) / span) * 100)) : 0;
      return { streak, prev, target, progressPct, remaining: target - streak, master: false };
    }
    prev = target;
  }
  return { streak, prev: 30, target: null, progressPct: 100, remaining: 0, master: true };
}

function daysInclusive(startDateId, endDateId) {
  const start = new Date(`${startDateId}T12:00:00`).getTime();
  const end = new Date(`${endDateId}T12:00:00`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1;
  return Math.max(1, Math.floor((end - start) / 86400000) + 1);
}

function dailyAllowanceForDate(expenses, trip, budget, dateId) {
  const endDate = trip.endDate || toDateId(new Date());
  const daysLeft = daysInclusive(dateId, endDate);
  const spentBefore = expenses
    .filter((e) => e.date && e.date < dateId)
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  return (budget - spentBefore) / Math.max(1, daysLeft);
}

function underBudgetDayStatus(expenses, trip, budget, dateId) {
  if (budget <= 0) return null;
  const startDate = trip.startDate;
  const endDate = trip.endDate || toDateId(new Date());
  if (!dateId || dateId < startDate || dateId > endDate) return null;
  const spent = sumByDate(expenses, dateId);
  const allowance = dailyAllowanceForDate(expenses, trip, budget, dateId);
  return {
    dateId,
    spent,
    allowance,
    under: spent <= allowance,
    delta: allowance - spent,
  };
}

function underBudgetStreak(expenses, trip, budget) {
  if (budget <= 0) return 0;
  const startDate = trip.startDate;
  const endDate = trip.endDate || toDateId(new Date());
  let cursor = toDateId(new Date());
  if (cursor > endDate) cursor = endDate;
  if (cursor < startDate) return 0;

  let streak = 0;
  while (cursor >= startDate) {
    const status = underBudgetDayStatus(expenses, trip, budget, cursor);
    if (!status) break;
    if (!status.under) break;
    streak += 1;
    cursor = shiftDateId(cursor, -1);
  }
  return streak;
}

function overBudgetStreak(expenses, trip, budget) {
  if (budget <= 0) return 0;
  const startDate = trip.startDate;
  const endDate = trip.endDate || toDateId(new Date());
  let cursor = toDateId(new Date());
  if (cursor > endDate) cursor = endDate;
  if (cursor < startDate) return 0;

  let streak = 0;
  while (cursor >= startDate) {
    const status = underBudgetDayStatus(expenses, trip, budget, cursor);
    if (!status) break;
    if (status.under) break;
    streak += 1;
    cursor = shiftDateId(cursor, -1);
  }
  return streak;
}

function overBudgetExcessInStreak(expenses, trip, budget) {
  if (budget <= 0) return 0;
  const startDate = trip.startDate;
  const endDate = trip.endDate || toDateId(new Date());
  let cursor = toDateId(new Date());
  if (cursor > endDate) cursor = endDate;
  if (cursor < startDate) return 0;

  let excess = 0;
  while (cursor >= startDate) {
    const status = underBudgetDayStatus(expenses, trip, budget, cursor);
    if (!status) break;
    if (status.under) break;
    excess += Math.max(0, -status.delta);
    cursor = shiftDateId(cursor, -1);
  }
  return excess;
}

/** 連續幾日使費低過前一日（由 anchor 日往回數） */
function consecutiveLowerSpendStreak(expenses, trip) {
  const startDate = trip.startDate;
  if (!startDate) return { streak: 0, savedTotal: 0, pairs: [] };

  const todayId = toDateId(new Date());
  const tripEnd = trip.endDate || todayId;
  let anchor = todayId;
  if (anchor > tripEnd) anchor = tripEnd;

  if (anchor === todayId && sumByDate(expenses, anchor) === 0) {
    anchor = shiftDateId(anchor, -1);
  }
  if (anchor < startDate) return { streak: 0, savedTotal: 0, pairs: [] };

  let streak = 0;
  let savedTotal = 0;
  const pairs = [];

  let day = anchor;
  while (day > startDate) {
    const prev = shiftDateId(day, -1);
    if (prev < startDate) break;

    const spendDay = sumByDate(expenses, day);
    const spendPrev = sumByDate(expenses, prev);
    if (spendPrev <= 0) break;
    if (spendDay >= spendPrev) break;

    const saved = spendPrev - spendDay;
    streak += 1;
    savedTotal += saved;
    pairs.unshift({
      day,
      prev,
      spendDay,
      spendPrev,
      saved,
      dayLabel: day === todayId ? "今日" : formatShortDate(day),
      prevLabel: formatShortDate(prev),
    });
    day = prev;
  }

  return { streak, savedTotal, pairs };
}

/** 截至 endDateId（含）向後數連續幾日喺當日建議上限內 */
function underBudgetStreakThrough(expenses, trip, budget, endDateId) {
  if (budget <= 0 || !endDateId) return 0;
  const startDate = trip.startDate;
  const tripEnd = trip.endDate || toDateId(new Date());
  let cursor = endDateId;
  if (cursor > tripEnd) cursor = tripEnd;
  if (cursor < startDate) return 0;

  let streak = 0;
  while (cursor >= startDate) {
    const status = underBudgetDayStatus(expenses, trip, budget, cursor);
    if (!status) break;
    if (!status.under) break;
    streak += 1;
    cursor = shiftDateId(cursor, -1);
  }
  return streak;
}

function weekBounds(offsetWeeks = 0) {
  const now = new Date();
  const day = (now.getDay() + 6) % 7; // Mon=0
  const monday = new Date(now);
  monday.setHours(12, 0, 0, 0);
  monday.setDate(now.getDate() - day - offsetWeeks * 7);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return { start: toDateId(monday), end: toDateId(sunday) };
}

function inRange(dateId, start, end) {
  return dateId >= start && dateId <= end;
}

function formatWeekRange(bounds) {
  const [, m1, d1] = bounds.start.split("-");
  const [, m2, d2] = bounds.end.split("-");
  return `${Number(m1)}/${Number(d1)}–${Number(m2)}/${Number(d2)}`;
}

function formatShortDate(dateId) {
  if (!dateId) return "—";
  const [, m, d] = dateId.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function weekdayLabel(dateId) {
  const wd = new Date(`${dateId}T12:00:00`).getDay();
  return ["日", "一", "二", "三", "四", "五", "六"][wd];
}

function weekdayIndex(dateId) {
  return new Date(`${dateId}T12:00:00`).getDay();
}

function isWeekendDateId(dateId) {
  const wd = new Date(`${dateId}T12:00:00`).getDay();
  return wd === 0 || wd === 6;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[mid - 1] + sorted[mid]) / 2;
  return sorted[mid];
}

function enumerateElapsedTripDates(trip) {
  const todayId = toDateId(new Date());
  const startDate = trip.startDate;
  if (!startDate) return [];
  const endDate = trip.endDate && trip.endDate < todayId ? trip.endDate : todayId;
  if (endDate < startDate) return [];

  const dates = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    dates.push(cursor);
    cursor = shiftDateId(cursor, 1);
  }
  return dates;
}

function sumExpensesOnDates(expenses, dateSet) {
  return expenses
    .filter((e) => e.date && dateSet.has(e.date))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
}

function dailySpendTotalsInTrip(expenses, trip) {
  const start = trip.startDate;
  const end = trip.endDate || toDateId(new Date());
  if (!start) return [];
  const byDate = {};
  expenses.forEach((e) => {
    if (!e.date || e.date < start || e.date > end) return;
    byDate[e.date] = (byDate[e.date] || 0) + (Number(e.amount) || 0);
  });
  return Object.values(byDate);
}

/** 旅程由開始至今日（或結束日）嘅已過日期，含首尾 */
function elapsedTripDateIds(trip) {
  const start = trip.startDate;
  if (!start) return [];
  const todayId = toDateId(new Date());
  const tripEnd = trip.endDate || todayId;
  const cap = todayId < tripEnd ? todayId : tripEnd;
  if (cap < start) return [];
  const ids = [];
  let cursor = start;
  while (cursor <= cap) {
    ids.push(cursor);
    cursor = shiftDateId(cursor, 1);
  }
  return ids;
}

function tripDayNumber(tripStartDate, dateId) {
  const start = new Date(`${tripStartDate}T12:00:00`).getTime();
  const target = new Date(`${dateId}T12:00:00`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(target)) return null;
  return Math.max(1, Math.floor((target - start) / 86400000) + 1);
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildExpenseCsv({ trip, expenses, includeSummary = true }) {
  const rows = [];
  rows.push(["# 旅程", trip.city || trip.id || "trip"]);
  rows.push(["# 貨幣", trip.targetCurrency]);
  rows.push(["# 匯出日期", toDateId(new Date())]);
  rows.push(["# 筆數", expenses.length]);
  rows.push([]);

  rows.push(["date", "category", "note", "payer", "payment_method", "amount", "currency", "hkd", "rate"]);
  expenses.forEach((e) => {
    const cat = EXPENSE_CATEGORIES.find((c) => c.id === e.categoryId);
    rows.push([
      e.date,
      cat?.label || e.categoryId,
      e.note || "",
      payerLabel(e.payer),
      paymentMethodLabel(e.paymentMethod),
      e.amount,
      trip.targetCurrency,
      Math.round(Number(e.baseAmount) || 0),
      e.storedRate ?? "",
    ]);
  });

  if (includeSummary && expenses.length) {
    const catMap = {};
    expenses.forEach((e) => {
      if (!catMap[e.categoryId]) catMap[e.categoryId] = { count: 0, hkd: 0 };
      catMap[e.categoryId].count += 1;
      catMap[e.categoryId].hkd += Number(e.baseAmount) || 0;
    });
    const totalHkd = Object.values(catMap).reduce((s, c) => s + c.hkd, 0);
    const totalAmount = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);

    rows.push([]);
    rows.push(["# 分類摘要"]);
    rows.push(["category", "count", "total_local", "total_hkd", "pct"]);
    Object.entries(catMap)
      .sort((a, b) => b[1].hkd - a[1].hkd)
      .forEach(([id, data]) => {
        const cat = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const catAmount = expenses
          .filter((e) => e.categoryId === id)
          .reduce((s, e) => s + (Number(e.amount) || 0), 0);
        const pct = totalHkd > 0 ? Math.round((data.hkd / totalHkd) * 100) : 0;
        rows.push([cat?.label || id, data.count, catAmount, Math.round(data.hkd), `${pct}%`]);
      });
    rows.push([]);
    rows.push(["# 總計", expenses.length, totalAmount, Math.round(totalHkd)]);
  }

  const content = rows.map((r) => r.map(escapeCsvCell).join(",")).join("\r\n");
  return `\uFEFF${content}`;
}

function downloadCsv(content, filename) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function ExportCsvPanel({ trip, expenses, filterCategory = "all" }) {
  const [scope, setScope] = useState("all");
  const [includeSummary, setIncludeSummary] = useState(true);
  const [justExported, setJustExported] = useState(false);

  const hasFilter = filterCategory !== "all";
  const filterCat = EXPENSE_CATEGORIES.find((c) => c.id === filterCategory);
  const filteredCount = useMemo(
    () => (hasFilter ? expenses.filter((e) => e.categoryId === filterCategory).length : 0),
    [expenses, hasFilter, filterCategory],
  );

  const exportList = useMemo(() => {
    if (scope === "filtered" && hasFilter) {
      return expenses.filter((e) => e.categoryId === filterCategory);
    }
    return expenses;
  }, [expenses, scope, hasFilter, filterCategory]);

  const stats = useMemo(() => {
    const dates = exportList.map((e) => e.date).filter(Boolean).sort();
    const total = exportList.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const totalHkd = exportList.reduce((s, e) => s + (Number(e.baseAmount) || 0), 0);
    const cats = new Set(exportList.map((e) => e.categoryId)).size;
    return {
      count: exportList.length,
      dateFrom: dates[0] || "—",
      dateTo: dates[dates.length - 1] || "—",
      total,
      totalHkd,
      cats,
    };
  }, [exportList]);

  if (!isFeatureEnabled("export-csv") || !expenses.length) return null;

  function handleExport() {
    if (!exportList.length) return;
    const csv = buildExpenseCsv({ trip, expenses: exportList, includeSummary });
    const slug = (trip.city || "trip").replace(/\s+/g, "-").toLowerCase();
    const scopeTag = scope === "filtered" && hasFilter ? `-${filterCategory}` : "";
    downloadCsv(csv, `${slug}-expenses${scopeTag}-${toDateId(new Date())}.csv`);
    setJustExported(true);
    setTimeout(() => setJustExported(false), 3000);
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">匯出 CSV</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            Excel 相容 · UTF-8 · 含旅程摘要
          </p>
        </div>
        {justExported && (
          <span className="shrink-0 rounded-full bg-jade-soft px-2.5 py-1 text-[11px] font-bold text-jade-deep">
            ✓ 已下載
          </span>
        )}
      </div>

      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">筆數</p>
          <p className="mt-0.5 text-sm font-black text-ink">{stats.count}</p>
        </div>
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">日期範圍</p>
          <p className="mt-0.5 text-xs font-black text-ink">
            {stats.dateFrom === stats.dateTo
              ? formatShortDate(stats.dateFrom)
              : `${formatShortDate(stats.dateFrom)}–${formatShortDate(stats.dateTo)}`}
          </p>
        </div>
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">分類</p>
          <p className="mt-0.5 text-sm font-black text-ink">{stats.cats}</p>
        </div>
      </div>

      <div className="mt-3 rounded-2xl bg-jade-soft/40 px-3 py-2.5 text-center">
        <p className="text-[10px] font-semibold text-ink-faint">匯出小計</p>
        <p className="mt-0.5 font-display text-lg font-black text-jade-deep">
          {formatMoney(stats.total, trip.targetCurrency)}
        </p>
        <p className="text-[11px] text-ink-faint">{formatHkd(stats.totalHkd)}</p>
      </div>

      {hasFilter && (
        <div className="mt-3">
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">匯出範圍</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setScope("all")}
              className={`min-h-10 flex-1 rounded-2xl border text-xs font-bold transition active:scale-[0.98] ${scope === "all" ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
            >
              全部 ({expenses.length})
            </button>
            <button
              type="button"
              onClick={() => setScope("filtered")}
              className={`min-h-10 flex-1 rounded-2xl border text-xs font-bold transition active:scale-[0.98] ${scope === "filtered" ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
            >
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: filterCat?.color || "#64748b" }} />
                {filterCat?.label || filterCategory} ({filteredCount})
              </span>
            </button>
          </div>
        </div>
      )}

      <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 rounded-2xl bg-shell px-3">
        <input
          type="checkbox"
          checked={includeSummary}
          onChange={(e) => setIncludeSummary(e.target.checked)}
          className="h-4 w-4 rounded border-jade/30 text-jade focus:ring-jade"
        />
        <span className="text-xs font-semibold text-ink-soft">附加分類摘要（試算表分析更方便）</span>
      </label>

      <button
        type="button"
        onClick={handleExport}
        disabled={!exportList.length}
        className="mt-3 min-h-12 w-full rounded-2xl bg-gradient-to-r from-jade to-[#34d399] font-bold text-white shadow-[var(--shadow-soft)] transition active:scale-[0.98] disabled:opacity-50"
      >
        ⬇ 下載 CSV{scope === "filtered" && hasFilter ? `（${filterCat?.label || filterCategory}）` : ""}
      </button>
      <p className="mt-2 text-center text-[10px] text-ink-faint">
        含 BOM 標記，Excel / Google Sheets 可直接開啟中文備註
      </p>
    </div>
  );
}

function TopSpenderDayPanel({ trip, expenses }) {
  const analysis = useMemo(() => {
    const byDate = {};
    expenses.forEach((e) => {
      if (!e.date) return;
      if (!byDate[e.date]) byDate[e.date] = { amount: 0, hkd: 0, items: [] };
      byDate[e.date].amount += Number(e.amount) || 0;
      byDate[e.date].hkd += Number(e.baseAmount) || 0;
      byDate[e.date].items.push(e);
    });

    const entries = Object.entries(byDate).map(([date, data]) => ({ date, ...data }));
    if (!entries.length) return null;

    entries.sort((a, b) => b.amount - a.amount);
    const top = entries[0];
    const second = entries[1] || null;
    const activeDays = entries.length;
    const totalAmount = entries.reduce((s, e) => s + e.amount, 0);
    const avgActiveDay = totalAmount / activeDays;
    const aboveAvg = top.amount - avgActiveDay;
    const pctAboveAvg = avgActiveDay > 0 ? Math.round((aboveAvg / avgActiveDay) * 100) : 0;
    const shareOfTrip = totalAmount > 0 ? Math.round((top.amount / totalAmount) * 100) : 0;

    const catMap = {};
    top.items.forEach((e) => {
      catMap[e.categoryId] = (catMap[e.categoryId] || 0) + (Number(e.amount) || 0);
    });
    const topCats = Object.entries(catMap)
      .map(([id, amt]) => ({
        id,
        label: EXPENSE_CATEGORIES.find((c) => c.id === id)?.label || id,
        color: EXPENSE_CATEGORIES.find((c) => c.id === id)?.color || "#64748b",
        amount: amt,
      }))
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 3);

    const top5 = entries.slice(0, 5);
    const maxBar = top.amount || 1;
    const dayNum = tripDayNumber(trip.startDate, top.date);

    let insight = "留意呢日消費模式，之後可以提早收油";
    if (pctAboveAvg >= 80) insight = `比平均日高出 ${pctAboveAvg}%，值得檢視當日大額消費`;
    else if (pctAboveAvg >= 40) insight = "明顯高於平均，睇吓係咪一次性大買";
    else if (shareOfTrip >= 35) insight = `單日佔全程 ${shareOfTrip}%，集中消費日`;
    else if (second && top.amount - second.amount < top.amount * 0.1) insight = "同第二高日差唔多，消費較平均分散";

    return {
      top,
      second,
      avgActiveDay,
      aboveAvg,
      pctAboveAvg,
      shareOfTrip,
      topCats,
      top5,
      maxBar,
      dayNum,
      activeDays,
      insight,
    };
  }, [expenses, trip.startDate]);

  if (!isFeatureEnabled("top-spender-day") || !analysis) return null;

  const { top, second, avgActiveDay, aboveAvg, pctAboveAvg, shareOfTrip, topCats, top5, maxBar, dayNum, activeDays, insight } = analysis;
  const topBar = Math.max(12, Math.round((top.amount / maxBar) * 100));
  const avgBar = Math.max(8, Math.round((avgActiveDay / maxBar) * 100));

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">使費最高嗰日</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            {formatShortDate(top.date)}
            {dayNum ? ` · 旅程第 ${dayNum} 日` : ""}
            {` · ${top.items.length} 筆`}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-coral/15 px-2.5 py-1 text-[11px] font-bold text-coral">
          最高日
        </span>
      </div>

      <div className="mb-3 text-center">
        <p className="font-display text-2xl font-black text-coral">{formatMoney(top.amount, trip.targetCurrency)}</p>
        <p className="mt-0.5 text-[11px] font-semibold text-ink-faint">{formatHkd(top.hkd)}</p>
      </div>

      <div className="space-y-3">
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">爆煲日</p>
            <p className="font-display text-sm font-bold text-coral">{formatMoney(top.amount, trip.targetCurrency)}</p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#f59e0b] to-coral transition-all duration-700"
              style={{ width: `${topBar}%` }}
            />
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">有記帳日平均（{activeDays} 日）</p>
            <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(avgActiveDay, trip.targetCurrency)}</p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-[#94a3b8] transition-all duration-700"
              style={{ width: `${avgBar}%` }}
            />
          </div>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">高出平均</p>
          <p className="mt-0.5 text-sm font-black text-coral">
            {aboveAvg > 0 ? `+${formatMoney(aboveAvg, trip.targetCurrency)}` : "—"}
          </p>
        </div>
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">高出 %</p>
          <p className="mt-0.5 text-sm font-black text-coral">{pctAboveAvg > 0 ? `+${pctAboveAvg}%` : "—"}</p>
        </div>
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">佔全程</p>
          <p className="mt-0.5 text-sm font-black text-ink">{shareOfTrip}%</p>
        </div>
      </div>

      {topCats.length > 0 && (
        <div className="mt-3 rounded-2xl bg-shell/80 px-3 py-2.5">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-faint">當日 Top 分類</p>
          <ul className="mt-2 space-y-1.5">
            {topCats.map((c, i) => (
              <li key={c.id} className="flex items-center gap-2 text-xs">
                <span className="w-4 shrink-0 text-center font-bold text-ink-faint">{i + 1}</span>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: c.color }} />
                <span className="min-w-0 flex-1 truncate font-semibold text-ink">{c.label}</span>
                <span className="font-bold text-ink-soft">{formatMoney(c.amount, trip.targetCurrency)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {top5.length > 1 && (
        <div className="mt-3">
          <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">支出最高 5 日</p>
          <div className="flex items-end justify-between gap-1">
            {top5.map((d, i) => {
              const h = Math.max(16, Math.round((d.amount / maxBar) * 48));
              const isTop = i === 0;
              return (
                <div key={d.date} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                  <span className={`text-[8px] font-bold ${isTop ? "text-coral" : "text-ink-faint"}`}>
                    {formatMoney(d.amount, trip.targetCurrency).replace(/[^\d.,]/g, "").slice(0, 5)}
                  </span>
                  <div
                    className={`w-full max-w-[2.5rem] rounded-t-lg transition-all duration-500 ${isTop ? "bg-gradient-to-t from-coral to-[#f59e0b]" : "bg-[#cbd5e1]"}`}
                    style={{ height: `${h}px` }}
                  />
                  <span className={`text-[9px] ${isTop ? "font-bold text-coral" : "text-ink-faint"}`}>
                    {formatShortDate(d.date)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {second && (
        <p className="mt-2 text-center text-[10px] text-ink-faint">
          第二高：{formatShortDate(second.date)} · {formatMoney(second.amount, trip.targetCurrency)}
        </p>
      )}

      <p className="mt-3 text-center text-xs font-semibold text-coral">{insight}</p>
    </div>
  );
}

function WeekOverWeekCompare({ trip, expenses }) {
  const thisWeek = weekBounds(0);
  const lastWeek = weekBounds(1);

  const thisWeekExpenses = expenses.filter((e) => inRange(e.date, thisWeek.start, thisWeek.end));
  const lastWeekExpenses = expenses.filter((e) => inRange(e.date, lastWeek.start, lastWeek.end));

  const thisWeekSum = thisWeekExpenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const lastWeekSum = lastWeekExpenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const wod = thisWeekSum - lastWeekSum;
  const pctChange = lastWeekSum > 0 ? Math.round((wod / lastWeekSum) * 100) : null;

  const thisWeekDays = new Set(thisWeekExpenses.map((e) => e.date)).size;
  const lastWeekDays = new Set(lastWeekExpenses.map((e) => e.date)).size;
  const thisDailyAvg = thisWeekDays > 0 ? thisWeekSum / thisWeekDays : 0;
  const lastDailyAvg = lastWeekDays > 0 ? lastWeekSum / lastWeekDays : 0;

  const max = Math.max(thisWeekSum, lastWeekSum, 1);
  const thisBar = Math.max(8, Math.round((thisWeekSum / max) * 100));
  const lastBar = Math.max(8, Math.round((lastWeekSum / max) * 100));

  const hasAny = thisWeekSum > 0 || lastWeekSum > 0;

  let insight = "記一筆就會開始週對週比較";
  if (hasAny) {
    if (lastWeekSum === 0 && thisWeekSum > 0) insight = "上週未有記帳，本週係起點";
    else if (wod > 0) insight = pctChange !== null && pctChange >= 20 ? "消費升溫，留意剩餘預算" : "本週比上週使費多";
    else if (wod < 0) insight = pctChange !== null && pctChange <= -20 ? "本週明顯收油，做得好" : "本週比上週慳咗";
    else insight = "兩週使費持平";
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">本週 vs 上週</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            本週 {formatWeekRange(thisWeek)} · 上週 {formatWeekRange(lastWeek)}
          </p>
        </div>
        {hasAny && wod !== 0 && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${wod > 0 ? "bg-coral/15 text-coral" : "bg-jade-soft text-jade-deep"}`}>
            {wod > 0 ? "↑" : "↓"} {pctChange !== null ? `${Math.abs(pctChange)}%` : formatMoney(Math.abs(wod), trip.targetCurrency)}
          </span>
        )}
      </div>

      <div className="space-y-3">
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">本週</p>
            <p className="font-display text-sm font-bold text-ink">{formatMoney(thisWeekSum, trip.targetCurrency)}</p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-700"
              style={{ width: `${thisBar}%` }}
            />
          </div>
          {thisWeekDays > 0 && (
            <p className="mt-1 text-[10px] text-ink-faint">
              {thisWeekDays} 日有記帳 · 日均 {formatMoney(thisDailyAvg, trip.targetCurrency)}
            </p>
          )}
        </div>

        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">上週</p>
            <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(lastWeekSum, trip.targetCurrency)}</p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-[#94a3b8] transition-all duration-700"
              style={{ width: `${lastBar}%` }}
            />
          </div>
          {lastWeekDays > 0 && (
            <p className="mt-1 text-[10px] text-ink-faint">
              {lastWeekDays} 日有記帳 · 日均 {formatMoney(lastDailyAvg, trip.targetCurrency)}
            </p>
          )}
        </div>
      </div>

      <p className={`mt-3 text-center text-xs font-semibold ${wod > 0 ? "text-coral" : wod < 0 ? "text-jade" : "text-ink-faint"}`}>
        {hasAny && wod !== 0
          ? wod > 0
            ? `比上週多 ${formatMoney(wod, trip.targetCurrency)}${pctChange !== null ? `（+${pctChange}%）` : ""}`
            : `比上週少 ${formatMoney(-wod, trip.targetCurrency)}${pctChange !== null ? `（${pctChange}%）` : ""}`
          : insight}
      </p>
    </div>
  );
}

function Recent3DayPacePanel({ trip, expenses, elapsedDays = 1 }) {
  const todayId = toDateId(new Date());
  const last3Days = useMemo(
    () =>
      [0, -1, -2].map((offset) => {
        const dateId = shiftDateId(todayId, offset);
        const value = sumByDate(expenses, dateId);
        return { dateId, value, label: offset === 0 ? "今日" : formatShortDate(dateId) };
      }),
    [expenses, todayId],
  );

  const last3Sum = last3Days.reduce((s, d) => s + d.value, 0);
  const last3Avg = last3Sum / 3;
  const totalSpent = useMemo(
    () => expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0),
    [expenses],
  );
  const tripPace = totalSpent / Math.max(1, elapsedDays);
  const ratio = tripPace > 0 ? last3Avg / tripPace : 0;
  const pacePct = Math.round(ratio * 100);
  const delta = last3Avg - tripPace;

  const maxBar = Math.max(last3Avg, tripPace, 1);
  const recentBar = Math.max(8, Math.round((last3Avg / maxBar) * 100));
  const tripBar = Math.max(8, Math.round((tripPace / maxBar) * 100));

  const hasRecent = last3Sum > 0;

  if (!isFeatureEnabled("recent-3day-pace")) return null;

  let statusLabel = "節奏穩定";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = "近 3 日同全程節奏一致";
  let insightClass = "text-ink-faint";

  if (hasRecent) {
    if (ratio > 1.25) {
      statusLabel = "近期升溫";
      statusClass = "bg-coral/15 text-coral";
      insight = `近 3 日日均比全程快 ${formatMoney(delta, trip.targetCurrency)}，要留意收油`;
      insightClass = "text-coral";
    } else if (ratio > 1.08) {
      statusLabel = "略為加快";
      statusClass = "bg-[#fef3c7] text-[#b45309]";
      insight = `近 3 日日均略高過全程 ${formatMoney(delta, trip.targetCurrency)}`;
      insightClass = "text-[#b45309]";
    } else if (ratio < 0.85) {
      statusLabel = "近期收油";
      statusClass = "bg-jade-soft text-jade-deep";
      insight = `近 3 日日均慳咗 ${formatMoney(-delta, trip.targetCurrency)}，做得好`;
      insightClass = "text-jade";
    }
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">近 3 日使費節奏</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            對比近 3 日日均同第 1–{elapsedDays} 日全程日均
          </p>
        </div>
        {hasRecent && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>
            {statusLabel} · {pacePct}%
          </span>
        )}
      </div>

      <div className="mb-3 flex gap-1.5">
        {last3Days.map((day) => (
          <div
            key={day.dateId}
            className={`min-w-0 flex-1 rounded-xl px-2 py-2 text-center ${
              day.value > 0 ? "bg-jade-soft/60" : "bg-shell"
            }`}
          >
            <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">{day.label}</p>
            <p className={`mt-0.5 text-xs font-black ${day.value > 0 ? "text-jade-deep" : "text-ink-faint"}`}>
              {day.value > 0 ? formatMoney(day.value, trip.targetCurrency) : "—"}
            </p>
          </div>
        ))}
      </div>

      {hasRecent ? (
        <div className="space-y-3">
          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">近 3 日日均</p>
              <p className={`font-display text-sm font-bold ${ratio > 1.08 ? "text-coral" : ratio < 0.85 ? "text-jade" : "text-ink"}`}>
                {formatMoney(last3Avg, trip.targetCurrency)}
              </p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#f59e0b] to-coral transition-all duration-700"
                style={{ width: `${recentBar}%` }}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">全程日均（{elapsedDays} 日）</p>
              <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(tripPace, trip.targetCurrency)}</p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-700"
                style={{ width: `${tripBar}%` }}
              />
            </div>
          </div>
        </div>
      ) : (
        <p className="py-2 text-center text-sm text-ink-faint">近 3 日未有記帳，記一筆就會顯示節奏對比</p>
      )}

      <p className={`mt-3 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TripHalfPaceComparePanel({ trip, expenses }) {
  const stats = useMemo(() => {
    const elapsed = enumerateElapsedTripDates(trip);
    if (elapsed.length < 4) return null;

    const mid = Math.floor(elapsed.length / 2);
    const firstDates = elapsed.slice(0, mid);
    const secondDates = elapsed.slice(mid);
    const firstSet = new Set(firstDates);
    const secondSet = new Set(secondDates);

    const firstSum = sumExpensesOnDates(expenses, firstSet);
    const secondSum = sumExpensesOnDates(expenses, secondSet);
    const firstAvg = firstSum / Math.max(1, firstDates.length);
    const secondAvg = secondSum / Math.max(1, secondDates.length);
    const delta = secondAvg - firstAvg;
    const ratio = firstAvg > 0 ? secondAvg / firstAvg : secondAvg > 0 ? 2 : 1;
    const pctChange =
      firstAvg > 0 ? Math.round(((secondAvg - firstAvg) / firstAvg) * 100) : secondAvg > 0 ? 100 : 0;

    return {
      firstDates,
      secondDates,
      firstAvg,
      secondAvg,
      firstSum,
      secondSum,
      delta,
      ratio,
      pctChange,
      hasData: firstSum > 0 || secondSum > 0,
    };
  }, [trip, expenses]);

  if (!isFeatureEnabled("trip-half-pace-compare")) return null;
  if (!stats) return null;

  const {
    firstDates,
    secondDates,
    firstAvg,
    secondAvg,
    delta,
    ratio,
    pctChange,
    hasData,
  } = stats;

  const maxBar = Math.max(firstAvg, secondAvg, 1);
  const firstBar = Math.max(8, Math.round((firstAvg / maxBar) * 100));
  const secondBar = Math.max(8, Math.round((secondAvg / maxBar) * 100));

  const firstRange = `${formatShortDate(firstDates[0])}–${formatShortDate(firstDates.at(-1))}`;
  const secondRange = `${formatShortDate(secondDates[0])}–${formatShortDate(secondDates.at(-1))}`;

  let statusLabel = "節奏穩定";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = "前半同後半日均接近，消費節奏一致";
  let insightClass = "text-ink-faint";

  if (hasData) {
    if (ratio > 1.2) {
      statusLabel = "後段升溫";
      statusClass = "bg-coral/15 text-coral";
      insight = `後半日均比前半多 ${formatMoney(delta, trip.targetCurrency)}${pctChange !== 0 ? `（+${pctChange}%）` : ""} · 留意購物衝動`;
      insightClass = "text-coral";
    } else if (ratio > 1.05) {
      statusLabel = "略為加快";
      statusClass = "bg-[#fef3c7] text-[#b45309]";
      insight = `後半日均略高 ${formatMoney(delta, trip.targetCurrency)}，尾段可收一收`;
      insightClass = "text-[#b45309]";
    } else if (ratio < 0.85) {
      statusLabel = "後段收油";
      statusClass = "bg-jade-soft text-jade-deep";
      insight = `後半日均慳咗 ${formatMoney(-delta, trip.targetCurrency)}${pctChange !== 0 ? `（${pctChange}%）` : ""} · 節奏控制得好`;
      insightClass = "text-jade";
    }
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">前半 vs 後半日均</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            已過 {firstDates.length + secondDates.length} 日 · 拆成兩段對比
          </p>
        </div>
        {hasData && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>
            {statusLabel}
            {firstAvg > 0 ? ` · ${Math.round(ratio * 100)}%` : ""}
          </span>
        )}
      </div>

      {hasData ? (
        <div className="space-y-3">
          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">
                前半（{firstDates.length} 日 · {firstRange}）
              </p>
              <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(firstAvg, trip.targetCurrency)}</p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-700"
                style={{ width: `${firstBar}%` }}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">
                後半（{secondDates.length} 日 · {secondRange}）
              </p>
              <p
                className={`font-display text-sm font-bold ${ratio > 1.08 ? "text-coral" : ratio < 0.85 ? "text-jade" : "text-ink"}`}
              >
                {formatMoney(secondAvg, trip.targetCurrency)}
              </p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full transition-all duration-700 ${
                  ratio > 1.08
                    ? "bg-gradient-to-r from-[#f59e0b] to-coral"
                    : "bg-gradient-to-r from-[#60a5fa] to-[#6366f1]"
                }`}
                style={{ width: `${secondBar}%` }}
              />
            </div>
          </div>
        </div>
      ) : (
        <p className="py-2 text-center text-sm text-ink-faint">兩段都未有記帳，記幾筆就會顯示對比</p>
      )}

      <p className={`mt-3 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function WeekendWeekdayComparePanel({ trip, expenses }) {
  const stats = useMemo(() => {
    const elapsed = elapsedTripDateIds(trip);
    if (elapsed.length < 2) return null;

    const weekendDates = elapsed.filter((d) => isWeekendDateId(d));
    const weekdayDates = elapsed.filter((d) => !isWeekendDateId(d));
    if (weekendDates.length === 0 || weekdayDates.length === 0) return null;

    const weekendSet = new Set(weekendDates);
    const weekdaySet = new Set(weekdayDates);
    const weekendSum = sumExpensesOnDates(expenses, weekendSet);
    const weekdaySum = sumExpensesOnDates(expenses, weekdaySet);
    const weekendAvg = weekendSum / weekendDates.length;
    const weekdayAvg = weekdaySum / weekdayDates.length;
    const delta = weekendAvg - weekdayAvg;
    const ratio = weekdayAvg > 0 ? weekendAvg / weekdayAvg : weekendAvg > 0 ? 2 : 1;
    const pctChange =
      weekdayAvg > 0 ? Math.round(((weekendAvg - weekdayAvg) / weekdayAvg) * 100) : weekendAvg > 0 ? 100 : 0;

    return {
      weekendDates,
      weekdayDates,
      weekendAvg,
      weekdayAvg,
      weekendSum,
      weekdaySum,
      delta,
      ratio,
      pctChange,
      hasData: weekendSum > 0 || weekdaySum > 0,
    };
  }, [trip, expenses]);

  if (!isFeatureEnabled("weekend-weekday-compare")) return null;
  if (!stats) return null;

  const {
    weekendDates,
    weekdayDates,
    weekendAvg,
    weekdayAvg,
    delta,
    ratio,
    pctChange,
    hasData,
  } = stats;

  const maxBar = Math.max(weekendAvg, weekdayAvg, 1);
  const weekendBar = Math.max(8, Math.round((weekendAvg / maxBar) * 100));
  const weekdayBar = Math.max(8, Math.round((weekdayAvg / maxBar) * 100));

  let statusLabel = "節奏接近";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = "週末同平日日均差唔多，消費節奏平穩";
  let insightClass = "text-ink-faint";

  if (hasData) {
    if (ratio > 1.25) {
      statusLabel = "週末較豪";
      statusClass = "bg-coral/15 text-coral";
      insight = `週末日均多 ${formatMoney(delta, trip.targetCurrency)}${pctChange !== 0 ? `（+${pctChange}%）` : ""} · 市集／活動日預留多啲`;
      insightClass = "text-coral";
    } else if (ratio > 1.08) {
      statusLabel = "週末略高";
      statusClass = "bg-[#fef3c7] text-[#b45309]";
      insight = `週末日均略高 ${formatMoney(delta, trip.targetCurrency)}，出街前心里有數`;
      insightClass = "text-[#b45309]";
    } else if (ratio < 0.85) {
      statusLabel = "平日較高";
      statusClass = "bg-jade-soft text-jade-deep";
      insight = `平日日均高過週末 ${formatMoney(-delta, trip.targetCurrency)} · 可能交通／購物集中喺平日`;
      insightClass = "text-jade";
    }
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">週末 vs 平日日均</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            已過 {weekendDates.length + weekdayDates.length} 日 · 六日＋日 vs 一至五
          </p>
        </div>
        {hasData && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>
            {statusLabel}
            {weekdayAvg > 0 ? ` · ${Math.round(ratio * 100)}%` : ""}
          </span>
        )}
      </div>

      {hasData ? (
        <div className="space-y-3">
          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">
                平日（{weekdayDates.length} 日 · 一至五）
              </p>
              <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(weekdayAvg, trip.targetCurrency)}</p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-700"
                style={{ width: `${weekdayBar}%` }}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <p className="text-[11px] font-semibold text-ink-soft">
                週末（{weekendDates.length} 日 · 六日＋日）
              </p>
              <p
                className={`font-display text-sm font-bold ${ratio > 1.08 ? "text-coral" : ratio < 0.85 ? "text-jade" : "text-ink"}`}
              >
                {formatMoney(weekendAvg, trip.targetCurrency)}
              </p>
            </div>
            <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full transition-all duration-700 ${
                  ratio > 1.08
                    ? "bg-gradient-to-r from-[#f59e0b] to-coral"
                    : "bg-gradient-to-r from-[#60a5fa] to-[#6366f1]"
                }`}
                style={{ width: `${weekendBar}%` }}
              />
            </div>
          </div>
        </div>
      ) : (
        <p className="py-2 text-center text-sm text-ink-faint">週末同平日都未有記帳，記幾筆就會顯示對比</p>
      )}

      <p className={`mt-3 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function LoggingGapHintPanel({ trip, expenses, onPickDate }) {
  const todayId = toDateId(new Date());

  const gapStats = useMemo(() => {
    const elapsed = elapsedTripDateIds(trip);
    if (elapsed.length === 0) return null;
    const logged = new Set(expenses.map((e) => e.date).filter(Boolean));
    const gaps = elapsed.filter((dateId) => !logged.has(dateId));
    return {
      elapsedCount: elapsed.length,
      gaps,
      loggedDays: elapsed.length - gaps.length,
    };
  }, [trip, expenses]);

  if (!isFeatureEnabled("logging-gap-hint")) return null;
  if (!gapStats || gapStats.gaps.length === 0) return null;

  const fillOrderEnabled = isFeatureEnabled("logging-gap-fill-order");
  const { gaps, elapsedCount, loggedDays } = gapStats;
  const oldestGap = gaps[0] ?? null;
  const consecutiveRun = fillOrderEnabled ? longestConsecutiveGapRun(gaps) : null;
  const chipGaps = fillOrderEnabled ? gaps.slice(0, 8) : [...gaps].slice(-8).reverse();
  const coveragePct = Math.round((loggedDays / elapsedCount) * 100);

  let statusLabel = `${gaps.length} 日未記`;
  let statusClass = "bg-[#fef3c7] text-[#b45309]";
  let insight = "撳日期補記，總帳先準";
  let insightClass = "text-[#b45309]";

  if (gaps.length === 1) {
    statusLabel = "1 日漏記";
    insight =
      gaps[0] === todayId
        ? "今日仲未記帳，記一筆就完整"
        : `漏咗 ${formatShortDate(gaps[0])}（週${weekdayLabel(gaps[0])}），撳一下補記`;
  } else if (coveragePct >= 80) {
    statusClass = "bg-jade-soft text-jade-deep";
    insightClass = "text-jade";
    insight = `已記 ${loggedDays}/${elapsedCount} 日 · 補返剩低 ${gaps.length} 日就齊`;
  } else if (gaps.length >= 3) {
    insight = `旅程已過 ${elapsedCount} 日，${gaps.length} 日零記帳 · 逐日補返唔使估`;
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">漏記帳日提示</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            已過 {elapsedCount} 日 · 記帳覆蓋 {coveragePct}%
          </p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>{statusLabel}</span>
      </div>

      {fillOrderEnabled && consecutiveRun && (
        <div className="mb-3 rounded-2xl border border-[#fcd34d]/50 bg-[#fffbeb] px-3 py-2">
          <p className="text-[11px] font-bold text-[#92400e]">
            連續 {consecutiveRun.length} 日漏記 · {formatShortDate(consecutiveRun.start)}
            {consecutiveRun.end !== consecutiveRun.start ? ` → ${formatShortDate(consecutiveRun.end)}` : ""}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-[#b45309]">建議由最早一日開始逐日補返，唔好跳漏中段</p>
        </div>
      )}

      {fillOrderEnabled && oldestGap && onPickDate && (
        <button
          type="button"
          onClick={() => onPickDate(oldestGap)}
          className="mb-3 w-full rounded-2xl border border-jade/25 bg-jade-soft/70 px-3 py-2.5 text-left transition active:scale-[0.99]"
        >
          <p className="text-[10px] font-bold uppercase tracking-wider text-jade">建議下一步</p>
          <p className="mt-0.5 font-display text-sm font-black text-jade-deep">
            補最早漏記 · {oldestGap === todayId ? "今日" : formatShortDate(oldestGap)}
            {oldestGap !== todayId && (
              <span className="ml-1 text-xs font-semibold text-ink-soft">（週{weekdayLabel(oldestGap)}）</span>
            )}
          </p>
        </button>
      )}

      <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5">
        {chipGaps.map((dateId) => {
          const isToday = dateId === todayId;
          return (
            <button
              key={dateId}
              type="button"
              onClick={() => onPickDate?.(dateId)}
              className={`shrink-0 rounded-xl border px-3 py-2 text-left transition active:scale-[0.97] ${
                isToday
                  ? "border-jade/30 bg-jade-soft/80 text-jade-deep"
                  : "border-[#fcd34d]/60 bg-[#fffbeb] text-[#92400e]"
              }`}
            >
              <p className="text-[10px] font-semibold text-ink-faint">{isToday ? "今日" : `週${weekdayLabel(dateId)}`}</p>
              <p className="font-display text-sm font-bold">{formatShortDate(dateId)}</p>
            </button>
          );
        })}
      </div>

      {gaps.length > chipGaps.length && (
        <p className="mt-2 text-center text-[10px] font-semibold text-ink-faint">
          {fillOrderEnabled
            ? `顯示待補 ${chipGaps.length} 日（由舊至新）· 共 ${gaps.length} 日未記`
            : `顯示最近 ${chipGaps.length} 日 · 共 ${gaps.length} 日未記`}
        </p>
      )}

      <p className={`mt-2 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

function UnderBudgetStreakPanel({ trip, expenses, budget }) {
  const todayId = toDateId(new Date());

  const recentDays = useMemo(() => {
    const days = [];
    let cursor = todayId;
    const startDate = trip.startDate;
    const endDate = trip.endDate || todayId;
    if (cursor > endDate) cursor = endDate;
    for (let i = 0; i < 7 && cursor >= startDate; i += 1) {
      const status = underBudgetDayStatus(expenses, trip, budget, cursor);
      if (status) {
        days.unshift({
          ...status,
          label: cursor === todayId ? "今日" : formatShortDate(cursor),
        });
      }
      cursor = shiftDateId(cursor, -1);
    }
    return days;
  }, [expenses, trip, budget, todayId]);

  const streak = useMemo(() => underBudgetStreak(expenses, trip, budget), [expenses, trip, budget]);
  const todayStatus = useMemo(
    () => underBudgetDayStatus(expenses, trip, budget, todayId),
    [expenses, trip, budget, todayId],
  );

  if (!isFeatureEnabled("under-budget-streak") || budget <= 0) return null;

  const startDate = trip.startDate;
  const endDate = trip.endDate || todayId;
  const inTrip = todayId >= startDate && todayId <= endDate;

  let statusLabel = "開始計";
  let statusClass = "bg-shell text-ink-soft";
  let insight = inTrip ? "今日使費喺可用額之內就 +1 日" : "旅程期間每日使費唔超過當日可用額就計入";
  let insightClass = "text-ink-faint";

  if (streak >= 5) {
    statusLabel = "收油高手";
    statusClass = "bg-jade-soft text-jade-deep";
    insight = `連續 ${streak} 日喺預算內，節奏控制得好好`;
    insightClass = "text-jade";
  } else if (streak >= 3) {
    statusLabel = "保持中";
    statusClass = "bg-jade-soft text-jade-deep";
    insight = `已連續 ${streak} 日喺預算內，繼續`;
    insightClass = "text-jade";
  } else if (streak >= 1) {
    statusLabel = `${streak} 日連續`;
    statusClass = "bg-jade-soft/80 text-jade-deep";
    insight = streak === 1 ? "今日喺預算內，聽日繼續" : `連續 ${streak} 日喺預算內`;
    insightClass = "text-jade";
  } else if (todayStatus && !todayStatus.under) {
    statusLabel = "今日超額";
    statusClass = "bg-coral/15 text-coral";
    insight = `今日超咗可用額 ${formatMoney(-todayStatus.delta, trip.targetCurrency)}，聽日收返少少`;
    insightClass = "text-coral";
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">預算內連續日數</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            每日使費 ≤ 當日可用額（剩餘預算 ÷ 剩餘日數）就計入
          </p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>
          {statusLabel}
        </span>
      </div>

      <div className="flex items-baseline gap-2">
        <p className="font-display text-4xl font-black text-jade-deep">{streak}</p>
        <p className="text-sm font-semibold text-ink-soft">日連續喺預算內</p>
      </div>

      {todayStatus && inTrip && (
        <div className="mt-3 rounded-2xl bg-shell px-3 py-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">今日 · 可用 {formatMoney(todayStatus.allowance, trip.targetCurrency)}</p>
            <p className={`text-sm font-black ${todayStatus.under ? "text-jade" : "text-coral"}`}>
              已使 {formatMoney(todayStatus.spent, trip.targetCurrency)}
            </p>
          </div>
          <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full transition-all duration-700 ${
                todayStatus.under ? "bg-gradient-to-r from-jade to-[#34d399]" : "bg-gradient-to-r from-[#f59e0b] to-coral"
              }`}
              style={{ width: `${Math.min(100, Math.max(8, Math.round((todayStatus.spent / Math.max(todayStatus.allowance, 1)) * 100)))}%` }}
            />
          </div>
          <p className={`mt-1.5 text-[10px] font-semibold ${todayStatus.under ? "text-jade" : "text-coral"}`}>
            {todayStatus.under
              ? `仲剩 ${formatMoney(todayStatus.delta, trip.targetCurrency)} 可用`
              : `超出 ${formatMoney(-todayStatus.delta, trip.targetCurrency)}`}
          </p>
        </div>
      )}

      {recentDays.length > 0 && (
        <div className="mt-3 flex gap-1.5">
          {recentDays.map((day) => (
            <div
              key={day.dateId}
              className={`min-w-0 flex-1 rounded-xl px-1.5 py-2 text-center ${
                day.under ? "bg-jade-soft/50" : "bg-coral/10"
              }`}
              title={`${day.label} · ${formatMoney(day.spent, trip.targetCurrency)} / ${formatMoney(day.allowance, trip.targetCurrency)}`}
            >
              <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">{day.label}</p>
              <p className={`mt-0.5 text-[10px] font-black ${day.under ? "text-jade-deep" : "text-coral"}`}>
                {day.under ? "✓" : "!"}
              </p>
            </div>
          ))}
        </div>
      )}

      <p className={`mt-3 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function OverBudgetDayStreakPanel({ trip, expenses, budget }) {
  const todayId = toDateId(new Date());

  const recentDays = useMemo(() => {
    const days = [];
    let cursor = todayId;
    const startDate = trip.startDate;
    const endDate = trip.endDate || todayId;
    if (cursor > endDate) cursor = endDate;
    for (let i = 0; i < 7 && cursor >= startDate; i += 1) {
      const status = underBudgetDayStatus(expenses, trip, budget, cursor);
      if (status) {
        days.unshift({
          ...status,
          label: cursor === todayId ? "今日" : formatShortDate(cursor),
        });
      }
      cursor = shiftDateId(cursor, -1);
    }
    return days;
  }, [expenses, trip, budget, todayId]);

  const streak = useMemo(() => overBudgetStreak(expenses, trip, budget), [expenses, trip, budget]);
  const excessTotal = useMemo(() => overBudgetExcessInStreak(expenses, trip, budget), [expenses, trip, budget]);
  const todayStatus = useMemo(
    () => underBudgetDayStatus(expenses, trip, budget, todayId),
    [expenses, trip, budget, todayId],
  );

  if (!isFeatureEnabled("over-budget-day-streak") || budget <= 0) return null;
  if (streak <= 0) return null;

  const startDate = trip.startDate;
  const endDate = trip.endDate || todayId;
  const inTrip = todayId >= startDate && todayId <= endDate;

  let statusLabel = `${streak} 日連續`;
  let statusClass = "bg-coral/15 text-coral";
  let insight = `連續 ${streak} 日超過當日可用額，累計多使 ${formatMoney(excessTotal, trip.targetCurrency)}`;
  let insightClass = "text-coral";

  if (streak >= 3) {
    statusLabel = "要收油";
    insight = `${insight} · 再爆會愈嚟愈難守尾段預算`;
    insightClass = "text-[#b45309]";
  } else if (streak === 1 && todayStatus) {
    insight = `今日超咗可用額 ${formatMoney(-todayStatus.delta, trip.targetCurrency)} · 聽日守返額就斷鏈`;
  }

  const tomorrowId = shiftDateId(todayId, 1);
  const tomorrowAllowance =
    inTrip && tomorrowId <= endDate ? dailyAllowanceForDate(expenses, trip, budget, tomorrowId) : null;

  return (
    <div className="rounded-2xl border border-coral/25 bg-gradient-to-br from-[#fff7ed]/90 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">連續超支日</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">每日使費 &gt; 當日可用額（剩餘預算 ÷ 剩餘日數）</p>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${statusClass}`}>{statusLabel}</span>
      </div>

      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="flex items-baseline gap-1.5">
          <p className="font-display text-4xl font-black text-coral">{streak}</p>
          <p className="text-sm font-semibold text-ink-soft">日連續超額</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">累計多使</p>
          <p className="font-display text-xl font-black text-coral">{formatMoney(excessTotal, trip.targetCurrency)}</p>
        </div>
      </div>

      {todayStatus && inTrip && !todayStatus.under && (
        <div className="mt-2 rounded-xl bg-white/80 px-3 py-2">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">今日上限 {formatMoney(todayStatus.allowance, trip.targetCurrency)}</p>
            <p className="text-sm font-black text-coral">已使 {formatMoney(todayStatus.spent, trip.targetCurrency)}</p>
          </div>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#f59e0b] to-coral"
              style={{
                width: `${Math.min(100, Math.max(12, Math.round((todayStatus.spent / Math.max(todayStatus.allowance, 1)) * 100)))}%`,
              }}
            />
          </div>
        </div>
      )}

      {tomorrowAllowance != null && tomorrowAllowance > 0 && (
        <p className="mt-2 text-center text-[10px] font-semibold text-ink-soft">
          聽日建議守喺 {formatMoney(tomorrowAllowance, trip.targetCurrency)} 內 · 可打斷超支鏈
        </p>
      )}

      {recentDays.length > 0 && (
        <div className="mt-2 flex gap-1">
          {recentDays.map((day) => (
            <div
              key={day.dateId}
              className={`min-w-0 flex-1 rounded-lg px-1 py-1.5 text-center ${day.under ? "bg-shell/80" : "bg-coral/15"}`}
              title={`${day.label} · ${formatMoney(day.spent, trip.targetCurrency)} / ${formatMoney(day.allowance, trip.targetCurrency)}`}
            >
              <p className="text-[8px] font-bold uppercase tracking-wide text-ink-faint">{day.label.replace("今日", "今")}</p>
              <p className={`text-[10px] font-black ${day.under ? "text-ink-faint" : "text-coral"}`}>
                {day.under ? "·" : "!"}
              </p>
            </div>
          ))}
        </div>
      )}

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function BudgetRecoveryRoutePanel({
  trip,
  expenses,
  budget = 0,
  totalSpent = 0,
  remaining = 0,
  remainingDays = 1,
  days = 1,
  elapsedDays = 1,
  pace = 0,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    if (budget <= 0 || remainingDays <= 0 || days <= 0) return null;
    const endDate = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > endDate) return null;

    const idealDaily = budget / days;
    const recoveryDaily = Math.max(0, remaining) / remainingDays;
    const projectedTotal = pace * days;
    const streak = overBudgetStreak(expenses, trip, budget);

    const aheadPace = totalSpent > idealDaily * Math.max(1, elapsedDays) + idealDaily * 0.02;
    const willOvershoot = projectedTotal > budget;
    const needsRecovery = willOvershoot || streak >= 1 || remaining < 0 || aheadPace;

    if (!needsRecovery) return null;

    const cutVsPace = pace > 0 ? pace - recoveryDaily : 0;
    const cutVsIdeal = idealDaily - recoveryDaily;

    return {
      idealDaily,
      recoveryDaily,
      projectedTotal,
      willOvershoot,
      streak,
      cutVsPace: Math.max(0, cutVsPace),
      cutVsIdeal,
      overshootAmt: Math.max(0, projectedTotal - budget),
      remainingNegative: remaining < 0,
    };
  }, [budget, days, elapsedDays, expenses, pace, remaining, remainingDays, todayId, totalSpent, trip]);

  if (!isFeatureEnabled("budget-recovery-route")) return null;
  if (!stats) return null;

  const { idealDaily, recoveryDaily, streak, cutVsPace, overshootAmt, remainingNegative, projectedTotal, willOvershoot } = stats;

  const maxRef = Math.max(idealDaily, pace, recoveryDaily, 1);
  const paceBar = Math.min(100, Math.round((pace / maxRef) * 100));
  const idealBar = Math.min(100, Math.round((idealDaily / maxRef) * 100));
  const recoveryBar = Math.min(100, Math.max(recoveryDaily > 0 ? 8 : 0, Math.round((recoveryDaily / maxRef) * 100)));

  let badge = "收油";
  let badgeClass = "bg-[#fef3c7] text-[#b45309]";
  let barClass = "bg-gradient-to-r from-[#f59e0b] to-jade";
  let insight = `餘下 ${remainingDays} 日每日守喺 ${formatMoney(recoveryDaily, trip.targetCurrency)} 就啱數`;
  let insightClass = "text-[#b45309]";

  if (remainingNegative) {
    badge = "已超總預算";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-coral to-[#dc2626]";
    insight = `已超 ${formatMoney(-remaining, trip.targetCurrency)} · 餘下每日盡量貼近 ${formatMoney(recoveryDaily, trip.targetCurrency)} 減輕尾段壓力`;
    insightClass = "text-coral";
  } else if (cutVsPace > idealDaily * 0.08) {
    badge = "要減速";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-[#f97316] to-jade";
    insight = `而家日均 ${formatMoney(pace, trip.targetCurrency)} · 之後每日要收 ${formatMoney(cutVsPace, trip.targetCurrency)} 先守得住`;
    insightClass = "text-coral";
  } else if (streak >= 2) {
    insight = `連續 ${streak} 日超日額 · 跟路線每日 ${formatMoney(recoveryDaily, trip.targetCurrency)} 可扭轉預估`;
    insightClass = "text-[#b45309]";
  } else if (willOvershoot) {
    insight = `照而家速度預計超 ${formatMoney(overshootAmt, trip.targetCurrency)} · 改跟路線上限可拉回`;
    insightClass = "text-coral";
  } else {
    insightClass = "text-jade-deep";
    badge = "微調";
    badgeClass = "bg-jade-soft text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-[#fde68a]/60 bg-gradient-to-br from-[#fffbeb] to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">尾段追預算路線</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">餘下旅程每日必守上限（對比而家節奏）</p>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>

      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="font-display text-3xl font-black leading-none text-jade-deep">
            {formatMoney(recoveryDaily, trip.targetCurrency)}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">餘下 {remainingDays} 日 · 每日路線上限</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">而家日均</p>
          <p className="font-display text-lg font-bold text-ink-soft">{formatMoney(pace, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">理想 {formatMoney(idealDaily, trip.targetCurrency)}</p>
        </div>
      </div>

      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-14 shrink-0 text-[9px] font-bold text-ink-faint">而家</span>
          <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink/25" style={{ width: `${paceBar}%` }} />
          </div>
          <span className="w-12 shrink-0 text-right text-[9px] font-semibold text-ink-soft">{formatMoney(pace, trip.targetCurrency)}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-14 shrink-0 text-[9px] font-bold text-jade-deep">路線</span>
          <div className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-jade/10">
            <div className={`h-full rounded-full transition-all ${barClass}`} style={{ width: `${recoveryBar}%` }} />
          </div>
          <span className="w-12 shrink-0 text-right text-[9px] font-bold text-jade-deep">{formatMoney(recoveryDaily, trip.targetCurrency)}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-14 shrink-0 text-[9px] font-bold text-ink-faint">理想</span>
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-jade/40" style={{ width: `${idealBar}%` }} />
          </div>
          <span className="w-12 shrink-0 text-right text-[9px] font-semibold text-ink-faint">{formatMoney(idealDaily, trip.targetCurrency)}</span>
        </div>
      </div>

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

function Sparkline({ values, dateIds, formatValue, lastPointLabel = "今日", lastAxisLabel = "今", avgLabel = "7 日" }) {
  const [activeIdx, setActiveIdx] = useState(null);
  const max = Math.max(...values, 1);
  const avg = values.reduce((s, v) => s + v, 0) / values.length;
  const todayVal = values[values.length - 1] ?? 0;
  const vsAvg = todayVal - avg;
  const w = 280;
  const h = 64;
  const pad = 6;

  const coords = values.map((v, i) => {
    const x = values.length <= 1 ? w / 2 : pad + (i / (values.length - 1)) * (w - pad * 2);
    const y = h - pad - (v / max) * (h - pad * 2);
    return { x, y, v };
  });
  const linePts = coords.map((c) => `${c.x},${c.y}`).join(" ");
  const areaPts = `${pad},${h - pad} ${linePts} ${w - pad},${h - pad}`;
  const avgY = h - pad - (avg / max) * (h - pad * 2);
  const peakIdx = values.indexOf(max);
  const focusIdx = activeIdx ?? values.length - 1;

  function shortLabel(dateId) {
    if (!dateId) return "—";
    const [, m, d] = dateId.split("-");
    return `${Number(m)}/${Number(d)}`;
  }

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-sm font-bold text-ink">
          {formatValue(coords[focusIdx]?.v ?? 0)}
          <span className="ml-1.5 text-[11px] font-semibold text-ink-faint">
            {focusIdx === values.length - 1 ? lastPointLabel : shortLabel(dateIds[focusIdx])}
          </span>
        </p>
        <p className={`text-[11px] font-semibold ${vsAvg > 0 ? "text-coral" : vsAvg < 0 ? "text-jade" : "text-ink-faint"}`}>
          {vsAvg === 0 ? `同 ${avgLabel}平均` : vsAvg > 0 ? `高於平均 ${formatValue(vsAvg)}` : `低於平均 ${formatValue(-vsAvg)}`}
        </p>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-16 w-full touch-manipulation" role="img" aria-label="近 7 日支出趨勢">
        <defs>
          <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0d9488" stopOpacity="0.25" />
            <stop offset="100%" stopColor="#0d9488" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <line x1={pad} y1={avgY} x2={w - pad} y2={avgY} stroke="#94a3b8" strokeWidth="1.5" strokeDasharray="4 3" />
        <polygon points={areaPts} fill="url(#spark-fill)" />
        <polyline fill="none" stroke="#0d9488" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={linePts} />
        {coords.map((c, i) => (
          <circle
            key={i}
            cx={c.x}
            cy={c.y}
            r={i === focusIdx ? 5 : i === peakIdx ? 4 : 3}
            fill={i === focusIdx ? "#0d9488" : i === peakIdx ? "#f97316" : "#fff"}
            stroke={i === focusIdx || i === peakIdx ? (i === peakIdx && i !== focusIdx ? "#f97316" : "#0d9488") : "#0d9488"}
            strokeWidth="2"
            className="cursor-pointer"
            onClick={() => setActiveIdx(i === activeIdx ? null : i)}
          />
        ))}
      </svg>
      <div className="mt-1.5 grid grid-cols-7 gap-0.5 text-center text-[9px] text-ink-faint">
        {dateIds.map((id, i) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveIdx(i === activeIdx ? null : i)}
            className={`min-h-8 rounded-lg py-0.5 transition ${i === focusIdx ? "bg-jade-soft font-bold text-jade-deep" : "hover:bg-shell"}`}
          >
            <span className="block">{i === values.length - 1 ? lastAxisLabel : shortLabel(id)}</span>
            <span className="block truncate text-[8px] opacity-80">{values[i] > 0 ? formatValue(values[i]).replace(/[^\d.,]/g, "").slice(0, 6) : "—"}</span>
          </button>
        ))}
      </div>
      <p className="mt-2 text-center text-[10px] text-ink-faint">
        虛線 = {avgLabel}平均 {formatValue(avg)} · 橙點 = 最高日
      </p>
    </div>
  );
}

export function DailyOptBanner() {
  const enabled = isFeatureEnabled("daily-opt-banner");
  const last = getLastEnabledFeature();
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!last.id || !last.updatedAt) return;
    const key = `expense-opt-dismissed:${last.id}:${last.updatedAt}`;
    setDismissed(localStorage.getItem(key) === "1");
  }, [last.id, last.updatedAt]);

  if (!enabled || !last.id || !last.title || dismissed) return null;
  const meta = getFeatureMeta(last.id);

  return (
    <div className="rounded-3xl border border-amber-300/50 bg-gradient-to-br from-[#fffbeb] to-[#fef3c7] p-4 shadow-[var(--shadow-soft)]">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold uppercase tracking-wider text-amber-700">✨ 今日自動優化</p>
          <p className="mt-1 text-sm font-bold text-ink">{last.title}</p>
          {meta?.description && <p className="mt-1 text-xs leading-relaxed text-ink-soft">{meta.description}</p>}
        </div>
        <button
          type="button"
          onClick={() => {
            if (last.id && last.updatedAt) {
              localStorage.setItem(`expense-opt-dismissed:${last.id}:${last.updatedAt}`, "1");
            }
            setDismissed(true);
          }}
          className="shrink-0 rounded-xl px-2 py-1 text-xs font-bold text-ink-faint"
          aria-label="關閉"
        >
          ✕
        </button>
      </div>
    </div>
  );
}

function PaceVsIdealPanel({ trip, totalSpent, budget, days, elapsedDays, remainingDays }) {
  if (!isFeatureEnabled("pace-vs-ideal") || budget <= 0) return null;

  const idealDaily = budget / Math.max(1, days);
  const actualPace = totalSpent / Math.max(1, elapsedDays);
  const expectedByNow = idealDaily * elapsedDays;
  const delta = totalSpent - expectedByNow;
  const paceRatio = idealDaily > 0 ? actualPace / idealDaily : 0;
  const pacePct = Math.round(paceRatio * 100);
  const maxBar = Math.max(actualPace, idealDaily, 1);
  const actualBar = Math.max(8, Math.round((actualPace / maxBar) * 100));
  const idealBar = Math.max(8, Math.round((idealDaily / maxBar) * 100));

  let statusLabel = "節奏健康";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = "消費節奏同預算理想日均一致，繼續保持";
  let insightClass = "text-jade";

  if (paceRatio < 0.85) {
    statusLabel = "慳油中";
    statusClass = "bg-jade-soft text-jade-deep";
    insight = `比理想節奏慳咗 ${formatMoney(-delta, trip.targetCurrency)}，仲有餘力`;
    insightClass = "text-jade";
  } else if (paceRatio > 1.2) {
    statusLabel = "消費偏快";
    statusClass = "bg-coral/15 text-coral";
    insight = `已超前理想 ${formatMoney(delta, trip.targetCurrency)}，剩 ${remainingDays} 日要收油`;
    insightClass = "text-coral";
  } else if (paceRatio > 1.05) {
    statusLabel = "略為超前";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = `比理想多 ${formatMoney(delta, trip.targetCurrency)}，留意後半段預算`;
    insightClass = "text-[#b45309]";
  }

  return (
    <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">使費節奏（對理想日均）</p>
          <p className="mt-1 text-[11px] text-ink-faint">
            第 {elapsedDays}/{days} 日 · 預算平均每日應使 {formatMoney(idealDaily, trip.targetCurrency)}
          </p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold ${statusClass}`}>
          {statusLabel} · {pacePct}%
        </span>
      </div>

      <div className="space-y-3">
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">實際日均（已過 {elapsedDays} 日）</p>
            <p className={`font-display text-sm font-bold ${paceRatio > 1.05 ? "text-coral" : paceRatio < 0.85 ? "text-jade" : "text-ink"}`}>
              {formatMoney(actualPace, trip.targetCurrency)}
            </p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full transition-all duration-700 ${paceRatio > 1.05 ? "bg-gradient-to-r from-[#f59e0b] to-coral" : "bg-gradient-to-r from-jade to-[#34d399]"}`}
              style={{ width: `${actualBar}%` }}
            />
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">理想日均（全程平均）</p>
            <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(idealDaily, trip.targetCurrency)}</p>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-[#94a3b8] transition-all duration-700"
              style={{ width: `${idealBar}%` }}
            />
          </div>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 text-center">
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">至今應使</p>
          <p className="mt-0.5 text-sm font-black text-ink">{formatMoney(expectedByNow, trip.targetCurrency)}</p>
        </div>
        <div className="rounded-2xl bg-shell px-2 py-2.5">
          <p className="text-[10px] font-semibold text-ink-faint">實際已使</p>
          <p className={`mt-0.5 text-sm font-black ${delta > 0 ? "text-coral" : delta < 0 ? "text-jade" : "text-ink"}`}>
            {formatMoney(totalSpent, trip.targetCurrency)}
          </p>
        </div>
      </div>

      <p className={`mt-3 text-center text-xs font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

/** 用白話講清楚「而家使費狀態」——唔靠抽象數字堆砌 */
export function AnalysisStory({ trip, expenses, days, totalSpent, budget, elapsedDays = 1, remainingDays }) {
  const story = useMemo(() => {
    if (!expenses.length) {
      return {
        tone: "idle",
        headline: "未有記帳",
        lines: ["記第一筆之後，呢度會用白話話你知錢使去邊、節奏快定慢。"],
      };
    }

    const todayId = toDateId(new Date());
    const yesterdayId = shiftDateId(todayId, -1);
    const todaySum = sumByDate(expenses, todayId);
    const yesterdaySum = sumByDate(expenses, yesterdayId);
    const catMap = {};
    expenses.forEach((e) => {
      catMap[e.categoryId] = (catMap[e.categoryId] || 0) + (Number(e.amount) || 0);
    });
    const topCat = Object.entries(catMap).sort((a, b) => b[1] - a[1])[0];
    const topCatMeta = topCat ? EXPENSE_CATEGORIES.find((c) => c.id === topCat[0]) : null;
    const topShare = totalSpent > 0 && topCat ? Math.round((topCat[1] / totalSpent) * 100) : 0;

    const idealDaily = budget > 0 ? budget / Math.max(1, days) : 0;
    const actualPace = totalSpent / Math.max(1, elapsedDays);
    const remaining = budget - totalSpent;

    let tone = "ok";
    let headline = "節奏大致穩陣";
    if (budget > 0 && remaining < 0) {
      tone = "warn";
      headline = "預算已經超咗";
    } else if (budget > 0 && actualPace > idealDaily * 1.2) {
      tone = "warn";
      headline = "使費偏快，要收油";
    } else if (budget > 0 && actualPace < idealDaily * 0.85) {
      tone = "good";
      headline = "使費偏慳，有餘力";
    } else if (todaySum > yesterdaySum && yesterdaySum > 0 && todaySum - yesterdaySum > yesterdaySum * 0.3) {
      tone = "warn";
      headline = "今日使得多過昨日";
    }

    const lines = [];
    if (topCatMeta) {
      lines.push(`最多錢落喺「${topCatMeta.label}」，約佔全程 ${topShare}%（${formatMoney(topCat[1], trip.targetCurrency)}）。`);
    }
    if (budget > 0) {
      lines.push(
        remaining >= 0
          ? `預算仲剩 ${formatMoney(remaining, trip.targetCurrency)}，照理想日均大約仲有 ${remainingDays} 日可用。`
          : `已超預算 ${formatMoney(-remaining, trip.targetCurrency)}，之後每筆都要掂過先。`,
      );
      lines.push(
        `而家日均約 ${formatMoney(actualPace, trip.targetCurrency)}，理想係 ${formatMoney(idealDaily, trip.targetCurrency)}/日。`,
      );
    } else {
      lines.push(`全程已記 ${formatMoney(totalSpent, trip.targetCurrency)}，共 ${expenses.length} 筆。`);
    }
    if (todaySum > 0 || yesterdaySum > 0) {
      const d = todaySum - yesterdaySum;
      lines.push(
        d === 0
          ? `今日同昨日一樣，都係 ${formatMoney(todaySum, trip.targetCurrency)}。`
          : d > 0
            ? `今日 ${formatMoney(todaySum, trip.targetCurrency)}，比昨日多 ${formatMoney(d, trip.targetCurrency)}。`
            : `今日 ${formatMoney(todaySum, trip.targetCurrency)}，比昨日少 ${formatMoney(-d, trip.targetCurrency)}。`,
      );
    }

    return { tone, headline, lines };
  }, [trip, expenses, days, totalSpent, budget, elapsedDays, remainingDays]);

  const toneClass =
    story.tone === "warn"
      ? "border-coral/30 from-[#fff7ed] to-[#ffedd5]"
      : story.tone === "good"
        ? "border-jade/25 from-[#f0fdfa] to-[#ccfbf1]"
        : "border-jade/15 from-white to-[#f8fafc]";

  const badgeClass =
    story.tone === "warn"
      ? "bg-coral/15 text-coral"
      : story.tone === "good"
        ? "bg-jade-soft text-jade-deep"
        : "bg-[#eef3f1] text-ink-soft";

  return (
    <div className={`rounded-3xl border bg-gradient-to-br p-5 shadow-[var(--shadow-soft)] ${toneClass}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-ink-faint">一句睇晒</p>
          <p className="mt-1 font-display text-2xl font-bold leading-tight text-ink">{story.headline}</p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${badgeClass}`}>白話總結</span>
      </div>
      <ul className="mt-4 space-y-2.5">
        {story.lines.map((line, i) => (
          <li key={i} className="flex gap-2.5 text-sm leading-relaxed text-ink-soft">
            <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-jade" />
            <span className="text-[15px] leading-relaxed text-ink-soft">{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LedgerDailyPulse({ trip, expenses, dailyAllowance = null }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const todaySum = useMemo(() => sumByDate(expenses, todayId), [expenses, todayId]);
  const yesterdaySum = useMemo(() => sumByDate(expenses, yesterdayId), [expenses, yesterdayId]);
  const delta = todaySum - yesterdaySum;
  const streak = useMemo(() => loggingStreak(expenses), [expenses]);

  if (!isFeatureEnabled("ledger-daily-pulse")) return null;
  if (todaySum === 0 && yesterdaySum === 0 && streak === 0) return null;

  const maxBar = Math.max(todaySum, yesterdaySum, 1);
  const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));
  const yesterdayBar = Math.max(6, Math.round((yesterdaySum / maxBar) * 100));

  let deltaLabel = "同昨日一樣";
  let deltaClass = "text-ink-faint";
  if (delta > 0) {
    deltaLabel = `↑ ${formatMoney(delta, trip.targetCurrency)}`;
    deltaClass = "text-coral";
  } else if (delta < 0) {
    deltaLabel = `↓ ${formatMoney(-delta, trip.targetCurrency)}`;
    deltaClass = "text-jade";
  }

  const overDaily = dailyAllowance != null && dailyAllowance > 0 && todaySum > dailyAllowance;

  return (
    <div className="rounded-2xl bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">每日脈搏 · 今日 vs 昨日</p>
          <div className="mt-2 grid grid-cols-2 gap-3">
            <div>
              <p className="text-[10px] font-semibold text-ink-faint">今日</p>
              <p className={`font-display text-lg font-black leading-tight ${overDaily ? "text-coral" : "text-jade-deep"}`}>
                {formatMoney(todaySum, trip.targetCurrency)}
              </p>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${overDaily ? "bg-gradient-to-r from-[#f97316] to-coral" : "bg-gradient-to-r from-jade to-[#34d399]"}`}
                  style={{ width: `${todayBar}%` }}
                />
              </div>
            </div>
            <div>
              <p className="text-[10px] font-semibold text-ink-faint">昨日</p>
              <p className="font-display text-lg font-black leading-tight text-ink-soft">
                {formatMoney(yesterdaySum, trip.targetCurrency)}
              </p>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500"
                  style={{ width: `${yesterdayBar}%` }}
                />
              </div>
            </div>
          </div>
        </div>
        {streak > 0 && (
          <div className="shrink-0 rounded-xl bg-jade-soft px-2.5 py-2 text-center">
            <p className="text-[9px] font-bold uppercase tracking-wide text-jade">🔥 streak</p>
            <p className="font-display text-xl font-black text-jade-deep">{streak}</p>
            <p className="text-[9px] font-semibold text-jade">日連續</p>
          </div>
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-semibold">
        <span className={deltaClass}>{deltaLabel}</span>
        {dailyAllowance != null && dailyAllowance > 0 && todaySum > 0 && (
          <>
            <span className="text-ink-faint">·</span>
            <span className={overDaily ? "text-coral" : "text-ink-soft"}>
              {overDaily
                ? `超過日均 ${formatMoney(todaySum - dailyAllowance, trip.targetCurrency)}`
                : `仲可用 ${formatMoney(Math.max(0, dailyAllowance - todaySum), trip.targetCurrency)}`}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

export function TodayDualCurrencyPanel({ trip, expenses, rate = 0 }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const currency = trip.targetCurrency || "JPY";

  const stats = useMemo(() => {
    const todayLocal = sumByDate(expenses, todayId);
    const todayHkd = sumByDate(expenses, todayId, "baseAmount");
    const yesterdayHkd = sumByDate(expenses, yesterdayId, "baseAmount");
    const count = expenses.filter((e) => e.date === todayId).length;
    const avgHkd = count > 0 ? todayHkd / count : 0;
    return { todayLocal, todayHkd, yesterdayHkd, count, avgHkd };
  }, [expenses, todayId, yesterdayId]);

  if (!isFeatureEnabled("today-dual-currency")) return null;
  if (currency === "HKD") return null;
  if (stats.todayLocal <= 0 && stats.todayHkd <= 0) return null;

  const { todayLocal, todayHkd, yesterdayHkd, count, avgHkd } = stats;
  const hkdDelta = todayHkd - yesterdayHkd;
  const liveRate = rate > 0 ? rate : null;
  const lockedRate = todayLocal > 0 && todayHkd > 0 ? todayHkd / todayLocal : null;

  let insight = "當地幣同港幣並排，對帳唔使心算";
  let insightClass = "text-ink-soft";
  if (hkdDelta > 0 && yesterdayHkd > 0) {
    insight = `港幣口徑比昨日多 ${formatHkd(hkdDelta)}，留意信用卡帳`;
    insightClass = "text-[#b45309]";
  } else if (hkdDelta < 0 && yesterdayHkd > 0) {
    insight = `港幣口徑比昨日少 ${formatHkd(-hkdDelta)}，今日收油`;
    insightClass = "text-jade-deep";
  } else if (hkdDelta === 0 && yesterdayHkd > 0 && todayHkd > 0) {
    insight = "港幣口徑同昨日一樣，節奏穩定";
    insightClass = "text-jade-deep";
  } else if (count === 1) {
    insight = `今日 1 筆 · 平均每筆約 ${formatHkd(avgHkd)}`;
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white via-[#f0fdfa]/40 to-jade-soft/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日雙幣對照</p>
        {count > 0 && (
          <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">{count} 筆</span>
        )}
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold text-ink-faint">當地幣 · 今日</p>
          <p className="font-display text-3xl font-black leading-none text-ink">{formatMoney(todayLocal, currency)}</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] font-semibold text-jade">≈ 港幣</p>
          <p className="font-display text-2xl font-black leading-none text-jade-deep">{formatHkd(todayHkd)}</p>
        </div>
      </div>
      {(liveRate != null || lockedRate != null) && todayLocal > 0 && (
        <p className="mt-2 text-center text-[10px] font-semibold text-ink-faint">
          {lockedRate != null && (
            <span>
              記帳匯率約 1 {currency} ≈ HK$ {lockedRate.toFixed(4)}
            </span>
          )}
          {liveRate != null && lockedRate != null && Math.abs(liveRate - lockedRate) / liveRate > 0.02 && (
            <span className="text-[#b45309]"> · 即時匯率已有變動</span>
          )}
        </p>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function Rolling3Vs3PacePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const windows = useMemo(() => {
    const days = Array.from({ length: 6 }, (_, i) => {
      const offset = i - 5;
      const dateId = shiftDateId(todayId, offset);
      const value = sumByDate(expenses, dateId);
      return {
        dateId,
        value,
        offset,
        label: offset === 0 ? "今" : formatShortDate(dateId),
      };
    });
    const prior3 = days.slice(0, 3);
    const recent3 = days.slice(3);
    const priorSum = prior3.reduce((s, d) => s + d.value, 0);
    const recentSum = recent3.reduce((s, d) => s + d.value, 0);
    const priorAvg = priorSum / 3;
    const recentAvg = recentSum / 3;
    return { days, prior3, recent3, priorAvg, recentAvg, priorSum, recentSum };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("rolling-3-vs-3-pace")) return null;
  if (windows.priorSum <= 0 && windows.recentSum <= 0) return null;

  const { days, priorAvg, recentAvg } = windows;
  const delta = recentAvg - priorAvg;
  const ratio = priorAvg > 0 ? recentAvg / priorAvg : recentAvg > 0 ? 2 : 1;
  const pacePct = priorAvg > 0 ? Math.round(ratio * 100) : null;
  const maxBar = Math.max(priorAvg, recentAvg, ...days.map((d) => d.value), 1);

  let statusLabel = "節奏平穩";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = "近段同再前段日均接近，消費節奏冇大跳";
  let insightClass = "text-ink-soft";

  if (priorAvg <= 0 && recentAvg > 0) {
    statusLabel = "近期啟動";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = "再前 3 日幾乎冇使費，近 3 日先開始記帳節奏";
    insightClass = "text-[#b45309]";
  } else if (ratio >= 1.3) {
    statusLabel = "明顯升溫";
    statusClass = "bg-coral/15 text-coral";
    insight = `近 3 日日均比再前 3 日高 ${formatMoney(delta, trip.targetCurrency)}，留意收油`;
    insightClass = "text-coral";
  } else if (ratio >= 1.12) {
    statusLabel = "略為加快";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = `近 3 日日均多 ${formatMoney(delta, trip.targetCurrency)}，消費略升溫`;
    insightClass = "text-[#b45309]";
  } else if (ratio <= 0.8 && priorAvg > 0) {
    statusLabel = "近期收油";
    statusClass = "bg-jade-soft text-jade-deep";
    insight = `近 3 日日均慳咗 ${formatMoney(-delta, trip.targetCurrency)}，節奏控制好`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white via-[#f8fafc]/60 to-jade-soft/25 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">近 3 日 vs 再前 3 日</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">六日窗口日均對比 · 察覺消費加速度</p>
        </div>
        {pacePct != null && recentAvg > 0 && (
          <span className={`shrink-0 rounded-full px-2.5 py-1 text-[10px] font-bold ${statusClass}`}>
            {statusLabel}
            {priorAvg > 0 ? ` · ${pacePct}%` : ""}
          </span>
        )}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="rounded-xl bg-shell/80 px-2.5 py-2 text-center">
          <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">再前 3 日日均</p>
          <p className="font-display text-lg font-black text-ink">
            {priorAvg > 0 ? formatMoney(priorAvg, trip.targetCurrency) : "—"}
          </p>
        </div>
        <div className="rounded-xl bg-jade-soft/50 px-2.5 py-2 text-center">
          <p className="text-[9px] font-bold uppercase tracking-wide text-jade">近 3 日日均</p>
          <p className="font-display text-lg font-black text-jade-deep">
            {recentAvg > 0 ? formatMoney(recentAvg, trip.targetCurrency) : "—"}
          </p>
        </div>
      </div>

      <div className="mt-3 flex items-end justify-between gap-1" aria-hidden>
        {days.map((day) => {
          const h = Math.max(12, Math.round((day.value / maxBar) * 44));
          const isRecent = day.offset >= -2;
          return (
            <div key={day.dateId} className="flex min-w-0 flex-1 flex-col items-center gap-0.5">
              <div
                className={`w-full max-w-[2rem] rounded-t-md ${isRecent ? "bg-jade" : "bg-jade/35"}`}
                style={{ height: `${h}px` }}
              />
              <span className={`text-[8px] font-bold ${day.offset === 0 ? "text-jade-deep" : "text-ink-faint"}`}>
                {day.label}
              </span>
            </div>
          );
        })}
      </div>
      <p className="mt-0.5 text-center text-[9px] font-semibold text-ink-faint">左三格 · 再前段｜右三格 · 近段</p>

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

function spendHeatmapTier(spent, ratio, hasLog) {
  if (!hasLog && spent <= 0) return "empty";
  if (ratio >= 1.05) return "over";
  if (ratio >= 0.85) return "warn";
  if (ratio >= 0.55) return "ok";
  return "calm";
}

const HEATMAP_TIER_CLASS = {
  empty: "bg-[#efe9e0] text-ink-faint",
  calm: "bg-jade/25 text-jade-deep",
  ok: "bg-jade/70 text-white",
  warn: "bg-[#f59e0b]/75 text-white",
  over: "bg-coral text-white",
};

export function TripSpendHeatmapPanel({ trip, expenses, budget = 0, onViewDay }) {
  const todayId = toDateId(new Date());

  const grid = useMemo(() => {
    const ids = elapsedTripDateIds(trip);
    if (!ids.length) return [];
    const medianSpend = median(dailySpendTotalsInTrip(expenses, trip));
    return ids.map((dateId) => {
      const spent = sumByDate(expenses, dateId);
      const hasLog = expenses.some((e) => e.date === dateId);
      let ratio = 0;
      if (budget > 0) {
        const allowance = dailyAllowanceForDate(expenses, trip, budget, dateId);
        ratio = allowance > 0 ? spent / allowance : spent > 0 ? 1.25 : 0;
      } else if (medianSpend > 0) {
        ratio = spent / medianSpend;
      } else if (spent > 0) {
        ratio = 0.7;
      }
      const tier = spendHeatmapTier(spent, ratio, hasLog);
      const dayNum = tripDayNumber(trip.startDate, dateId);
      return {
        dateId,
        spent,
        ratio,
        tier,
        dayNum,
        isToday: dateId === todayId,
        label: dateId === todayId ? "今" : formatShortDate(dateId),
      };
    });
  }, [expenses, trip, budget, todayId]);

  if (!isFeatureEnabled("trip-spend-heatmap")) return null;
  if (grid.length < 2) return null;

  const withSpend = grid.filter((d) => d.spent > 0).length;
  const overDays = grid.filter((d) => d.tier === "over").length;
  const calmDays = grid.filter((d) => d.tier === "calm" || d.tier === "ok").length;

  let insight = "撳方格可跳到該日開支，邊日有色一目了然";
  let insightClass = "text-ink-soft";
  if (overDays >= 2) {
    insight = `${overDays} 日超過建議上限 · 撳紅格回看邊日大手`;
    insightClass = "text-coral";
  } else if (calmDays >= Math.max(3, Math.floor(grid.length * 0.6))) {
    insight = `${calmDays}/${grid.length} 日節奏穩定 · 繼續保持`;
    insightClass = "text-jade-deep";
  } else if (withSpend < grid.length) {
    insight = `${grid.length - withSpend} 日未記帳 · 撳空格補返帳更完整`;
    insightClass = "text-[#b45309]";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white via-[#f8fafc]/50 to-jade-soft/20 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">旅程使費熱圖</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            {budget > 0 ? "相對當日建議上限" : "相對旅程日均"}
          </p>
        </div>
        <span className="rounded-full bg-shell px-2 py-0.5 text-[10px] font-bold text-ink-soft">
          {grid.length} 日
        </span>
      </div>

      <div className="-mx-1 mt-2.5 flex flex-wrap gap-1.5 overflow-x-auto px-1 pb-0.5">
        {grid.map((day) => {
          const cellClass = HEATMAP_TIER_CLASS[day.tier] ?? HEATMAP_TIER_CLASS.empty;
          return (
            <button
              key={day.dateId}
              type="button"
              onClick={() => onViewDay?.(day.dateId)}
              disabled={!onViewDay}
              className={`flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl text-[9px] font-bold transition active:scale-95 disabled:cursor-default ${cellClass} ${
                day.isToday ? "ring-2 ring-jade-deep ring-offset-1" : ""
              }`}
              title={`第 ${day.dayNum} 日 · ${day.label}${day.spent > 0 ? ` · ${formatMoney(day.spent, trip.targetCurrency)}` : " · 未記"}`}
            >
              <span className="text-[8px] opacity-80">D{day.dayNum}</span>
              <span className="text-[10px] font-black leading-none">{day.label}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-0.5 text-[9px] font-semibold text-ink-faint" aria-hidden="true">
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-jade/30" /> 慳
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-jade" /> 正常
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-[#f59e0b]" /> 快滿
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-sm bg-coral" /> 超額
        </span>
      </div>

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

const CONCENTRATION_BAR_COLORS = ["bg-coral", "bg-[#f59e0b]", "bg-jade/80", "bg-jade/25"];

export function TripSpendConcentrationPanel({ trip, expenses, onViewDay }) {
  const stats = useMemo(() => {
    const start = trip.startDate;
    const end = trip.endDate || toDateId(new Date());
    if (!start) return null;

    const byDate = {};
    expenses.forEach((e) => {
      if (!e.date || e.date < start || e.date > end) return;
      const amt = Number(e.amount) || 0;
      if (amt <= 0) return;
      byDate[e.date] = (byDate[e.date] || 0) + amt;
    });

    const days = Object.entries(byDate)
      .map(([dateId, amount]) => ({ dateId, amount }))
      .sort((a, b) => b.amount - a.amount);
    if (days.length < 2) return null;

    const total = days.reduce((s, d) => s + d.amount, 0);
    if (total <= 0) return null;

    const top3 = days.slice(0, 3);
    const top3Sum = top3.reduce((s, d) => s + d.amount, 0);
    const restSum = Math.max(0, total - top3Sum);
    const activeDays = days.length;
    const tripDayCount = elapsedTripDateIds(trip).length || activeDays;

    return {
      total,
      top3,
      restSum,
      top3Share: Math.round((top3Sum / total) * 100),
      top1Share: Math.round((top3[0].amount / total) * 100),
      activeDays,
      tripDayCount,
    };
  }, [expenses, trip]);

  if (!isFeatureEnabled("trip-spend-concentration")) return null;
  if (!stats) return null;

  const { total, top3, restSum, top3Share, top1Share, activeDays, tripDayCount } = stats;

  let statusLabel = "分散";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = `最高 3 日合共佔 ${top3Share}% · 消費分散，節奏較平均`;
  let insightClass = "text-ink-soft";

  if (top1Share >= 45) {
    statusLabel = "高度集中";
    statusClass = "bg-coral/15 text-coral";
    insight = `單一爆煲日佔全程 ${top1Share}% · 撳日子回看大額消費`;
    insightClass = "text-coral";
  } else if (top3Share >= 70) {
    statusLabel = "集中";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = `Top 3 日吃掉 ${top3Share}% 預算 · 尾段可參考呢幾日調整`;
    insightClass = "text-[#b45309]";
  } else if (top3Share >= 55) {
    statusLabel = "略集中";
    statusClass = "bg-shell text-ink-soft";
    insight = `Top 3 日佔 ${top3Share}% · 有幾日消費明顯偏高`;
    insightClass = "text-ink-faint";
  }

  const segments = [
    ...top3.map((d, i) => ({ key: d.dateId, amount: d.amount, color: CONCENTRATION_BAR_COLORS[i] })),
    ...(restSum > 0 ? [{ key: "rest", amount: restSum, color: CONCENTRATION_BAR_COLORS[3] }] : []),
  ];

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white via-[#fff7ed]/30 to-shell/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">使費集中日洞察</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            {activeDays}/{tripDayCount} 日有記帳 · 全程 {formatMoney(total, trip.targetCurrency)}
          </p>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusClass}`}>{statusLabel}</span>
      </div>

      <div className="mt-2.5 flex h-3 overflow-hidden rounded-full bg-[#efe9e0]" aria-hidden>
        {segments.map((seg) => (
          <div
            key={seg.key}
            className={`h-full min-w-[4px] ${seg.color}`}
            style={{ width: `${Math.max(4, Math.round((seg.amount / total) * 100))}%` }}
          />
        ))}
      </div>

      <ul className="mt-2.5 space-y-1.5">
        {top3.map((day, i) => {
          const share = Math.round((day.amount / total) * 100);
          const dayNum = tripDayNumber(trip.startDate, day.dateId);
          return (
            <li key={day.dateId}>
              <button
                type="button"
                onClick={() => onViewDay?.(day.dateId)}
                disabled={!onViewDay}
                className="flex w-full items-center gap-2 rounded-xl bg-white/70 px-2 py-1.5 text-left transition active:scale-[0.99] disabled:cursor-default"
              >
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[10px] font-black text-white ${CONCENTRATION_BAR_COLORS[i]}`}
                >
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-ink">
                    {formatShortDate(day.dateId)}
                    {dayNum ? ` · D${dayNum}` : ""}
                  </p>
                  <p className="text-[10px] font-semibold text-ink-faint">{share}% 全程</p>
                </div>
                <p className="shrink-0 font-display text-sm font-black text-jade-deep">
                  {formatMoney(day.amount, trip.targetCurrency)}
                </p>
              </button>
            </li>
          );
        })}
      </ul>

      {restSum > 0 && (
        <p className="mt-1 text-center text-[10px] font-semibold text-ink-faint">
          其餘 {activeDays - top3.length > 0 ? activeDays - top3.length : 0} 日 · {formatMoney(restSum, trip.targetCurrency)}（
          {Math.max(0, 100 - top3Share)}%）
        </p>
      )}

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function CategoryPaceDriftPanel({
  trip,
  expenses,
  days = 1,
  elapsedDays = 1,
  filterCategory,
  setFilterCategory,
}) {
  const stats = useMemo(() => {
    if (!days || elapsedDays < 2) return null;

    const timePct = Math.min(100, Math.round((elapsedDays / days) * 100));
    const byCat = {};

    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      const cat = e.categoryId;
      if (!cat || !e.date || amt <= 0) return;
      if (!expenseInTripOnDate(trip, e.date)) return;
      byCat[cat] = (byCat[cat] || 0) + amt;
    });

    const total = Object.values(byCat).reduce((s, v) => s + v, 0);
    if (total <= 0) return null;

    const rows = Object.entries(byCat)
      .map(([id, amount]) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const spendPct = (amount / total) * 100;
        const drift = spendPct - timePct;
        return {
          id,
          label: meta?.label || id,
          color: meta?.color || "#64748b",
          amount,
          spendPct,
          spendPctRounded: Math.round(spendPct),
          drift,
          driftRounded: Math.round(drift),
        };
      })
      .sort((a, b) => Math.abs(b.drift) - Math.abs(a.drift));

    if (rows.length < 2) return null;

    const topAhead = rows.filter((r) => r.drift > 2).sort((a, b) => b.drift - a.drift)[0] ?? null;
    const topBehind = rows.filter((r) => r.drift < -2).sort((a, b) => a.drift - b.drift)[0] ?? null;
    const displayRows = rows.filter((r) => Math.abs(r.drift) >= 2).slice(0, 4);
    const visibleRows = displayRows.length > 0 ? displayRows : rows.slice(0, 3);

    return { timePct, total, rows, visibleRows, topAhead, topBehind, elapsedDays, days };
  }, [expenses, trip, days, elapsedDays]);

  if (!isFeatureEnabled("category-pace-drift")) return null;
  if (!stats) return null;

  const { timePct, total, visibleRows, topAhead, topBehind, elapsedDays: elapsed, days: tripDays } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const maxSpendPct = Math.max(...visibleRows.map((r) => r.spendPct), timePct, 1);

  let statusLabel = "大致平衡";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = `旅程已過 ${timePct}% · 各分類佔比同行程節奏大致對齊`;
  let insightClass = "text-ink-soft";

  if (topAhead && topAhead.driftRounded >= 12) {
    statusLabel = "明顯超前";
    statusClass = "bg-coral/15 text-coral";
    insight = `「${topAhead.label}」已用 ${topAhead.spendPctRounded}% 總支出，超前行程 ${topAhead.driftRounded}% · 後段宜收`;
    insightClass = "text-coral";
  } else if (topAhead && topAhead.driftRounded >= 5) {
    statusLabel = "略有超前";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = `「${topAhead.label}」超前行程約 ${topAhead.driftRounded}% · 留意後段預算`;
    insightClass = "text-[#b45309]";
  } else if (topBehind && topBehind.driftRounded <= -8) {
    statusLabel = "有餘裕";
    statusClass = "bg-jade-soft text-jade-deep";
    insight = `「${topBehind.label}」落後行程 ${-topBehind.driftRounded}% · 後段仲有空間加碼`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white via-[#f0fdf4]/25 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">分類節奏漂移</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            行程 {elapsed}/{tripDays} 日（{timePct}%）· 全程 {formatMoney(total, trip.targetCurrency)}
          </p>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusClass}`}>{statusLabel}</span>
      </div>

      <div className="relative mt-3">
        <div className="relative mb-1 h-2 overflow-hidden rounded-full bg-[#efe9e0]" aria-hidden>
          <div className="absolute inset-y-0 w-px bg-ink/25" style={{ left: `${Math.min(98, timePct)}%` }} title={`行程進度 ${timePct}%`} />
        </div>
        <p className="text-center text-[9px] font-semibold text-ink-faint">│ 豎線 = 旅程時間進度 {timePct}%</p>
      </div>

      <ul className="mt-2 space-y-2">
        {visibleRows.map((row) => {
          const barW = Math.max(4, Math.round((row.spendPct / maxSpendPct) * 100));
          const markerLeft = Math.min(98, Math.round((timePct / maxSpendPct) * 100));
          const driftLabel =
            row.driftRounded === 0
              ? "對齊"
              : row.driftRounded > 0
                ? `超前 ${row.driftRounded}%`
                : `落後 ${-row.driftRounded}%`;
          const driftClass =
            row.driftRounded > 5 ? "text-coral" : row.driftRounded < -4 ? "text-jade-deep" : "text-ink-faint";
          const active = filterCategory === row.id;

          return (
            <li key={row.id}>
              <button
                type="button"
                disabled={!canFilter}
                onClick={() => canFilter && setFilterCategory(active ? "all" : row.id)}
                className={`w-full rounded-xl px-2 py-1.5 text-left transition active:scale-[0.99] disabled:cursor-default ${
                  active ? "bg-jade/15 ring-1 ring-jade/40" : "bg-white/70"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: row.color }} />
                    <p className="truncate text-xs font-bold text-ink">{row.label}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-[10px] font-bold text-ink-soft">{row.spendPctRounded}% 總支出</p>
                    <p className={`text-[10px] font-semibold ${driftClass}`}>{driftLabel}</p>
                  </div>
                </div>
                <div className="relative mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                  <div className="h-full rounded-full" style={{ width: `${barW}%`, backgroundColor: row.color }} />
                  <div
                    className="absolute inset-y-0 w-0.5 bg-ink/40"
                    style={{ left: `${markerLeft}%` }}
                    aria-hidden
                  />
                </div>
              </button>
            </li>
          );
        })}
      </ul>

      {canFilter && (
        <p className="mt-1 text-center text-[9px] font-semibold text-ink-faint">撳分類可篩選記帳清單</p>
      )}

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

const TRIP_BUDGET_MILESTONES = [25, 50, 75, 90, 100];

export function TripBudgetMilestonesPanel({
  trip,
  expenses,
  totalSpent = 0,
  budget = 0,
  days = 1,
  elapsedDays = 1,
}) {
  const stats = useMemo(() => {
    if (budget <= 0) return null;

    const budgetPct = Math.min(100, Math.round((totalSpent / budget) * 100));
    const timePct = days > 0 ? Math.min(100, Math.round((elapsedDays / days) * 100)) : 0;

    const byDate = {};
    expenses.forEach((e) => {
      if (!e.date || !expenseInTripOnDate(trip, e.date)) return;
      const amt = Number(e.amount) || 0;
      if (amt <= 0) return;
      byDate[e.date] = (byDate[e.date] || 0) + amt;
    });

    const elapsed = elapsedTripDateIds(trip);
    let cumulative = 0;
    const crossDates = {};
    for (const dateId of elapsed) {
      cumulative += byDate[dateId] || 0;
      const pct = (cumulative / budget) * 100;
      for (const m of TRIP_BUDGET_MILESTONES) {
        if (crossDates[m] == null && pct >= m) {
          crossDates[m] = dateId;
        }
      }
    }

    const nextMilestone = TRIP_BUDGET_MILESTONES.find((m) => budgetPct < m) ?? null;
    const lastPassed = [...TRIP_BUDGET_MILESTONES].reverse().find((m) => budgetPct >= m) ?? 0;
    const toNextPct = nextMilestone != null ? Math.max(0, nextMilestone - budgetPct) : 0;
    const toNextAmount = nextMilestone != null ? Math.max(0, (nextMilestone / 100) * budget - totalSpent) : 0;

    const rows = TRIP_BUDGET_MILESTONES.map((m) => ({
      pct: m,
      reached: budgetPct >= m,
      crossDate: crossDates[m] ?? null,
      dayNum: crossDates[m] && trip.startDate ? tripDayNumber(trip.startDate, crossDates[m]) : null,
    }));

    return { budgetPct, timePct, nextMilestone, lastPassed, toNextPct, toNextAmount, rows };
  }, [trip, expenses, totalSpent, budget, days, elapsedDays]);

  if (!isFeatureEnabled("trip-budget-milestones")) return null;
  if (!stats) return null;

  const { budgetPct, timePct, nextMilestone, lastPassed, toNextPct, toNextAmount, rows } = stats;

  let statusLabel = "進行中";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = `已用 ${budgetPct}% 預算 · 行程 ${timePct}%`;
  let insightClass = "text-ink-soft";

  if (budgetPct >= 100) {
    statusLabel = "已用盡";
    statusClass = "bg-coral/15 text-coral";
    insight = "預算已用盡 · 後段要靠應急款或收油";
    insightClass = "text-coral";
  } else if (budgetPct >= 90) {
    statusLabel = "臨界";
    statusClass = "bg-coral/15 text-coral";
    insight = `距滿額仲要 ${formatMoney(toNextAmount, trip.targetCurrency)} · 宜收緊非必要支出`;
    insightClass = "text-coral";
  } else if (nextMilestone != null) {
    insight = `距 ${nextMilestone}% 關仲差 ${toNextPct}%（約 ${formatMoney(toNextAmount, trip.targetCurrency)}）`;
    if (budgetPct > timePct + 8) {
      statusLabel = "快線";
      statusClass = "bg-[#fef3c7] text-[#b45309]";
      insight = `使費快過行程進度 · ${insight}`;
      insightClass = "text-[#b45309]";
    } else if (budgetPct < timePct - 12) {
      statusLabel = "有餘裕";
      insight = `預算落後行程 · ${insight}，後段有空間加碼體驗`;
      insightClass = "text-jade-deep";
    }
  }

  if (lastPassed >= 50 && lastPassed < 100 && budgetPct <= timePct + 5) {
    const crossed = rows.find((r) => r.pct === lastPassed);
    if (crossed?.dayNum) {
      insight = `已過 ${lastPassed}% 關（第 ${crossed.dayNum} 日）· 節奏尚算穩定`;
      insightClass = "text-jade-deep";
    }
  }

  return (
    <div className="rounded-2xl border border-amber-200/40 bg-gradient-to-br from-white via-[#fffbeb]/40 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">旅程預算里程碑</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            {formatMoney(totalSpent, trip.targetCurrency)} / {formatMoney(budget, trip.targetCurrency)}
          </p>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusClass}`}>{statusLabel}</span>
      </div>

      <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className={`h-full rounded-full transition-all duration-700 ${budgetPct >= 90 ? "bg-coral" : budgetPct >= 70 ? "bg-[#f59e0b]" : "bg-jade"}`}
          style={{ width: `${Math.max(4, budgetPct)}%` }}
        />
      </div>
      <div className="mt-1 flex justify-between text-[9px] font-semibold text-ink-faint">
        <span>0%</span>
        <span className="font-bold text-ink-soft">{budgetPct}%</span>
        <span>100%</span>
      </div>

      <div className="mt-2.5 flex gap-1 overflow-x-auto pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {rows.map((row) => {
          const isNext = nextMilestone === row.pct;
          const reached = row.reached;
          const chipClass = reached
            ? "border-jade/30 bg-jade-soft/80 text-jade-deep"
            : isNext
              ? "border-amber-300/70 bg-[#fffbeb] text-[#b45309] ring-1 ring-amber-200/50"
              : "border-[#efe9e0] bg-white/70 text-ink-faint";
          const sub =
            reached && row.crossDate
              ? row.dayNum
                ? `D${row.dayNum}`
                : formatShortDate(row.crossDate)
              : isNext
                ? `差 ${Math.max(0, row.pct - budgetPct)}%`
                : "—";
          return (
            <div
              key={row.pct}
              className={`flex min-w-[3.1rem] shrink-0 flex-col items-center rounded-xl border px-1.5 py-1.5 ${chipClass}`}
            >
              <span className="text-[10px] font-black leading-none">
                {reached ? "✓" : ""}
                {row.pct}%
              </span>
              <span className="mt-0.5 text-[8px] font-semibold leading-tight opacity-90">{sub}</span>
            </div>
          );
        })}
      </div>

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function SevenDayLoggingDots({ expenses }) {
  const todayId = toDateId(new Date());
  const days = useMemo(() => {
    const loggedDates = new Set(expenses.map((e) => e.date).filter(Boolean));
    return Array.from({ length: 7 }, (_, i) => {
      const dateId = shiftDateId(todayId, i - 6);
      return {
        dateId,
        logged: loggedDates.has(dateId),
        isToday: dateId === todayId,
      };
    });
  }, [expenses, todayId]);

  if (!isFeatureEnabled("seven-day-logging-dots")) return null;

  const loggedCount = days.filter((d) => d.logged).length;
  let insight = "記一筆就亮起今日圓點";
  if (loggedCount >= 6) insight = "近一週記帳好密，旅行帳目唔會漏";
  else if (loggedCount >= 4) insight = "記帳節奏唔錯，有空檔可以補返";
  else if (loggedCount >= 1) insight = "有記低就唔怕忘，試吓填滿更多日";

  return (
    <div className="rounded-2xl bg-white/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">近 7 日記帳</p>
        <span className="rounded-full bg-jade-soft px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          {loggedCount}/7 日
        </span>
      </div>
      <div className="mt-2.5 flex justify-between gap-1">
        {days.map((d) => (
          <div key={d.dateId} className="flex min-w-0 flex-1 flex-col items-center gap-1">
            <span
              className={`flex h-9 w-9 items-center justify-center rounded-full border-2 text-[11px] font-black transition-all ${
                d.logged
                  ? d.isToday
                    ? "border-jade bg-jade text-white shadow-[0_2px_8px_rgba(45,125,108,0.35)]"
                    : "border-jade/40 bg-jade-soft text-jade-deep"
                  : d.isToday
                    ? "border-dashed border-jade/50 bg-white text-ink-faint"
                    : "border-transparent bg-[#efe9e0] text-ink-faint"
              }`}
              title={`${formatShortDate(d.dateId)}${d.logged ? " · 有記帳" : " · 未記"}`}
            >
              {d.logged ? "✓" : "·"}
            </span>
            <span className={`text-[9px] font-semibold ${d.isToday ? "text-jade-deep" : "text-ink-faint"}`}>
              {weekdayLabel(d.dateId)}
            </span>
          </div>
        ))}
      </div>
      <p className="mt-2 text-center text-[11px] font-semibold text-ink-soft">{insight}</p>
    </div>
  );
}

export function TodayEntryPacePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const endCap = trip.endDate && trip.endDate < todayId ? trip.endDate : todayId;
    const startDate = trip.startDate;
    if (!startDate || endCap < startDate) {
      return { todayCount: 0, todaySpent: 0, avgEntriesPerDay: 0, tripAvgPerEntry: 0, elapsedDays: 1 };
    }
    const elapsedDays = daysInclusive(startDate, endCap);
    const todayEntries = expenses.filter((e) => e.date === todayId);
    const todayCount = todayEntries.length;
    const todaySpent = todayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const totalCount = expenses.length;
    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const avgEntriesPerDay = totalCount / Math.max(1, elapsedDays);
    const tripAvgPerEntry = totalCount > 0 ? totalSpent / totalCount : 0;
    const todayAvgPerEntry = todayCount > 0 ? todaySpent / todayCount : 0;
    return {
      todayCount,
      todaySpent,
      avgEntriesPerDay,
      tripAvgPerEntry,
      todayAvgPerEntry,
      elapsedDays,
      totalCount,
    };
  }, [expenses, trip.startDate, trip.endDate, todayId]);

  if (!isFeatureEnabled("today-entry-pace")) return null;
  if (stats.totalCount === 0 && stats.todayCount === 0) return null;

  const { todayCount, todaySpent, avgEntriesPerDay, tripAvgPerEntry, todayAvgPerEntry } = stats;
  const entryDelta = todayCount - avgEntriesPerDay;

  let paceLabel = "接近旅程平均";
  let paceTone = "text-ink-soft";
  if (todayCount === 0 && avgEntriesPerDay >= 0.5) {
    paceLabel = "今日未記帳，補一筆就唔會漏";
    paceTone = "text-ink-faint";
  } else if (entryDelta >= 2) {
    paceLabel = "今日筆數偏多，可能係細碎消費";
    paceTone = "text-[#b45309]";
  } else if (entryDelta <= -1.5 && todayCount > 0) {
    paceLabel = "今日筆數少，可能係大單日";
    paceTone = "text-jade-deep";
  } else if (todayCount > 0 && todayAvgPerEntry > tripAvgPerEntry * 1.35 && tripAvgPerEntry > 0) {
    paceLabel = "平均每筆高過旅程慣常，留意大額";
    paceTone = "text-[#b45309]";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-jade-soft/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日記帳節奏</p>
        <span className="rounded-full bg-white/80 px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          日均 {avgEntriesPerDay.toFixed(1)} 筆
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <div className="rounded-xl bg-white/90 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-ink-faint">今日筆數</p>
          <p className="font-display text-2xl font-black text-ink">{todayCount}</p>
          {todayCount > 0 && (
            <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
              共 {formatMoney(todaySpent, trip.targetCurrency)}
            </p>
          )}
        </div>
        <div className="rounded-xl bg-white/90 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-ink-faint">平均每筆</p>
          <p className="font-display text-2xl font-black text-ink">
            {todayCount > 0 ? formatMoney(todayAvgPerEntry, trip.targetCurrency) : "—"}
          </p>
          {tripAvgPerEntry > 0 && (
            <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
              旅程平均 {formatMoney(tripAvgPerEntry, trip.targetCurrency)}
            </p>
          )}
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${paceTone}`}>{paceLabel}</p>
    </div>
  );
}

export function TodayYesterdayEntryComparePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);

  const stats = useMemo(() => {
    const todayEntries = expenses.filter((e) => e.date === todayId);
    const yesterdayEntries = expenses.filter((e) => e.date === yesterdayId);
    const todayCount = todayEntries.length;
    const yesterdayCount = yesterdayEntries.length;
    const todaySpent = todayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const yesterdaySpent = yesterdayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const todayAvg = todayCount > 0 ? todaySpent / todayCount : 0;
    const yesterdayAvg = yesterdayCount > 0 ? yesterdaySpent / yesterdayCount : 0;
    return {
      todayCount,
      yesterdayCount,
      todaySpent,
      yesterdaySpent,
      todayAvg,
      yesterdayAvg,
      countDelta: todayCount - yesterdayCount,
      spentDelta: todaySpent - yesterdaySpent,
    };
  }, [expenses, todayId, yesterdayId]);

  if (!isFeatureEnabled("today-yesterday-entry-compare")) return null;
  if (stats.todayCount === 0 && stats.yesterdayCount === 0) return null;

  const maxCount = Math.max(stats.todayCount, stats.yesterdayCount, 1);
  const todayBar = Math.max(8, Math.round((stats.todayCount / maxCount) * 100));
  const yesterdayBar = Math.max(8, Math.round((stats.yesterdayCount / maxCount) * 100));

  let insight = "兩日記帳密度相近";
  let insightTone = "text-ink-soft";
  const { countDelta, spentDelta, todayAvg, yesterdayAvg, todayCount, yesterdayCount } = stats;

  if (todayCount === 0 && yesterdayCount > 0) {
    insight = "今日未記帳；昨日有記，補返就唔會漏";
    insightTone = "text-ink-faint";
  } else if (countDelta >= 2 && spentDelta <= 0) {
    insight = "今日筆數多但總額唔升，可能係細碎消費";
    insightTone = "text-[#b45309]";
  } else if (countDelta <= -1 && spentDelta >= 0 && yesterdayCount > 0) {
    insight = "今日筆數少但使費唔減，可能係少筆大額";
    insightTone = "text-[#b45309]";
  } else if (countDelta >= 2) {
    insight = `比昨日多 ${countDelta} 筆，記帳更密`;
    insightTone = "text-jade-deep";
  } else if (countDelta <= -2) {
    insight = `比昨日少 ${-countDelta} 筆，大單為主`;
    insightTone = "text-jade-deep";
  } else if (todayAvg > 0 && yesterdayAvg > 0 && todayAvg > yesterdayAvg * 1.4) {
    insight = "平均每筆高過昨日，留意大額支出";
    insightTone = "text-coral";
  } else if (todayAvg > 0 && yesterdayAvg > 0 && todayAvg < yesterdayAvg * 0.72) {
    insight = "平均每筆低過昨日，可能係零碎小買";
    insightTone = "text-jade";
  }

  const countDeltaLabel =
    countDelta === 0 ? "同昨日" : countDelta > 0 ? `+${countDelta} 筆` : `${countDelta} 筆`;

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 昨日 · 記帳筆數</p>
        <span className={`text-[10px] font-bold ${countDelta > 0 ? "text-coral" : countDelta < 0 ? "text-jade" : "text-ink-faint"}`}>
          {countDeltaLabel}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">今日</p>
          <p className="font-display text-2xl font-black text-jade-deep">{stats.todayCount}</p>
          <p className="text-[10px] font-semibold text-ink-soft">
            {stats.todayCount > 0 ? `均 ${formatMoney(todayAvg, trip.targetCurrency)}/筆` : "—"}
          </p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-500"
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">昨日</p>
          <p className="font-display text-2xl font-black text-ink-soft">{stats.yesterdayCount}</p>
          <p className="text-[10px] font-semibold text-ink-soft">
            {stats.yesterdayCount > 0 ? `均 ${formatMoney(yesterdayAvg, trip.targetCurrency)}/筆` : "—"}
          </p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500"
              style={{ width: `${yesterdayBar}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightTone}`}>{insight}</p>
    </div>
  );
}

export function TodayVsTripPacePanel({ trip, expenses, elapsedDays = 1 }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const daysElapsed = Math.max(1, elapsedDays);
    const tripPace = totalSpent / daysElapsed;
    const todaySum = sumByDate(expenses, todayId);
    const ratio = tripPace > 0 ? todaySum / tripPace : todaySum > 0 ? 2 : 0;
    const delta = todaySum - tripPace;
    return { tripPace, todaySum, ratio, delta, daysElapsed, totalSpent };
  }, [expenses, elapsedDays, todayId]);

  if (!isFeatureEnabled("today-vs-trip-pace")) return null;
  if (stats.totalSpent <= 0 && stats.todaySum <= 0) return null;

  const { tripPace, todaySum, ratio, delta, daysElapsed } = stats;
  const maxBar = Math.max(tripPace, todaySum, 1);
  const paceBar = Math.max(6, Math.round((tripPace / maxBar) * 100));
  const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));

  let insight = "今日同旅程至今日均接近";
  let insightClass = "text-ink-soft";
  if (todaySum === 0 && tripPace > 0) {
    insight = `至今日均約 ${formatMoney(tripPace, trip.targetCurrency)} · 今日未記帳`;
    insightClass = "text-ink-faint";
  } else if (ratio >= 1.5) {
    insight = `比至今日均多 ${formatMoney(delta, trip.targetCurrency)}，今日節奏偏快`;
    insightClass = "text-coral";
  } else if (ratio >= 1.15) {
    insight = `略高過至今日均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (ratio <= 0.65 && todaySum > 0) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}，低過旅程至今日均`;
    insightClass = "text-jade-deep";
  } else if (ratio <= 0.85 && todaySum > 0) {
    insight = `比至今日均少 ${formatMoney(-delta, trip.targetCurrency)}，節奏健康`;
    insightClass = "text-jade";
  }

  const deltaLabel =
    delta === 0 ? "同均" : delta > 0 ? `+${formatMoney(delta, trip.targetCurrency)}` : `−${formatMoney(-delta, trip.targetCurrency)}`;

  return (
    <div className="rounded-2xl border border-sky-200/60 bg-gradient-to-br from-white to-sky-50/50 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 至今日均</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">
          第 {daysElapsed} 日 · 日均基準
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">至今日均</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(tripPace, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35 transition-all duration-500" style={{ width: `${paceBar}%` }} />
          </div>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-sky-700">今日</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(todaySum, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full transition-all duration-500 ${ratio > 1.15 ? "bg-coral" : ratio < 0.85 && todaySum > 0 ? "bg-jade" : "bg-sky-500/70"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
      </div>
      <div className="mt-2 flex items-center justify-center gap-2">
        <span
          className={`text-[10px] font-bold ${delta > 0 ? "text-coral" : delta < 0 ? "text-jade-deep" : "text-ink-faint"}`}
        >
          {deltaLabel}
        </span>
        <span className="text-[10px] text-ink-faint">·</span>
        <p className={`text-[11px] font-semibold ${insightClass}`}>{insight}</p>
      </div>
    </div>
  );
}

export function TodayVsMedianDayPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const dailyTotals = dailySpendTotalsInTrip(expenses, trip);
    const medianDay = median(dailyTotals);
    const todaySum = sumByDate(expenses, todayId);
    const sampleDays = dailyTotals.length;
    const ratio = medianDay > 0 ? todaySum / medianDay : 0;
    const delta = todaySum - medianDay;
    const sorted = [...dailyTotals].sort((a, b) => a - b);
    let percentile = null;
    if (sampleDays >= 3 && todaySum > 0) {
      const below = sorted.filter((v) => v < todaySum).length;
      percentile = Math.round((below / sampleDays) * 100);
    }
    return { medianDay, todaySum, sampleDays, ratio, delta, percentile };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("today-vs-median-day")) return null;
  if (stats.sampleDays < 2) return null;

  const { medianDay, todaySum, sampleDays, ratio, delta, percentile } = stats;

  const maxBar = Math.max(medianDay, todaySum, 1);
  const medianBar = Math.max(6, Math.round((medianDay / maxBar) * 100));
  const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));

  let insight = "今日同旅程典型一日接近";
  let insightClass = "text-ink-soft";
  if (todaySum === 0 && medianDay > 0) {
    insight = `旅程典型一日約 ${formatMoney(medianDay, trip.targetCurrency)}，今日未記帳`;
    insightClass = "text-ink-faint";
  } else if (ratio >= 1.5) {
    insight = `比中位日多 ${formatMoney(delta, trip.targetCurrency)}，今日偏豪`;
    insightClass = "text-coral";
  } else if (ratio >= 1.15) {
    insight = `略高過典型一日 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (ratio <= 0.65 && todaySum > 0) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}，低過旅程典型一日`;
    insightClass = "text-jade-deep";
  } else if (ratio <= 0.85 && todaySum > 0) {
    insight = `比典型一日少 ${formatMoney(-delta, trip.targetCurrency)}，節奏健康`;
    insightClass = "text-jade";
  }

  const badge =
    percentile != null
      ? `高過 ${percentile}% 行程日`
      : `基於 ${sampleDays} 個有記帳日`;

  return (
    <div className="rounded-2xl bg-white/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 旅程中位日</p>
        <span className="rounded-full bg-[#f1f5f4] px-2 py-0.5 text-[10px] font-bold text-ink-soft">{badge}</span>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-2">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">典型一日</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(medianDay, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/40" style={{ width: `${medianBar}%` }} />
          </div>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-jade-deep">今日</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(todaySum, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${ratio > 1.15 ? "bg-coral" : ratio < 0.85 && todaySum > 0 ? "bg-jade" : "bg-jade/70"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayVsSevenDayAvgPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const priorDays = Array.from({ length: 7 }, (_, i) => {
      const dateId = shiftDateId(todayId, -(i + 1));
      return { dateId, value: sumByDate(expenses, dateId) };
    }).reverse();
    const priorValues = priorDays.map((d) => d.value);
    const priorSum = priorValues.reduce((s, v) => s + v, 0);
    const avg7 = priorSum / 7;
    const todaySum = sumByDate(expenses, todayId);
    const ratio = avg7 > 0 ? todaySum / avg7 : todaySum > 0 ? 2 : 0;
    const delta = todaySum - avg7;
    const activePriorDays = priorValues.filter((v) => v > 0).length;
    return { priorDays, avg7, todaySum, ratio, delta, activePriorDays, priorSum };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-vs-seven-day-avg")) return null;

  const { priorDays, avg7, todaySum, ratio, delta, activePriorDays } = stats;
  const priorHasData = activePriorDays > 0;
  if (!priorHasData && todaySum === 0) return null;

  const maxBar = Math.max(avg7, todaySum, ...priorDays.map((d) => d.value), 1);
  const avgBar = Math.max(6, Math.round((avg7 / maxBar) * 100));
  const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));

  let insight = priorHasData ? "今日同近一週平均接近" : "過去 7 日未記帳，今日係第一個參考點";
  let insightClass = "text-ink-soft";
  if (priorHasData && todaySum === 0) {
    insight = `近 7 日日均約 ${formatMoney(avg7, trip.targetCurrency)}，今日未記帳`;
    insightClass = "text-ink-faint";
  } else if (priorHasData && ratio >= 1.45) {
    insight = `比近 7 日平均多 ${formatMoney(delta, trip.targetCurrency)}，今日明顯偏高`;
    insightClass = "text-coral";
  } else if (priorHasData && ratio >= 1.12) {
    insight = `略高過近 7 日平均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (priorHasData && ratio <= 0.7 && todaySum > 0) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}，低過近一週平均`;
    insightClass = "text-jade-deep";
  } else if (priorHasData && ratio <= 0.88 && todaySum > 0) {
    insight = `比近 7 日平均少 ${formatMoney(-delta, trip.targetCurrency)}，節奏健康`;
    insightClass = "text-jade";
  }

  const sparkMax = Math.max(...priorDays.map((d) => d.value), todaySum, 1);

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-[#f0f9ff]/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 近 7 日平均</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">
          {activePriorDays}/7 日有記帳
        </span>
      </div>
      <div className="mt-2 flex items-end gap-0.5">
        {priorDays.map((day) => {
          const h = day.value > 0 ? Math.max(4, Math.round((day.value / sparkMax) * 36)) : 3;
          return (
            <div key={day.dateId} className="flex min-w-0 flex-1 flex-col items-center gap-0.5">
              <div
                className={`w-full max-w-[18px] rounded-t-md ${day.value > 0 ? "bg-jade/45" : "bg-[#efe9e0]"}`}
                style={{ height: `${h}px` }}
                title={`${formatShortDate(day.dateId)} · ${formatMoney(day.value, trip.targetCurrency)}`}
              />
              <span className="text-[8px] font-bold text-ink-faint">{weekdayLabel(day.dateId)}</span>
            </div>
          );
        })}
        <div className="flex min-w-0 flex-1 flex-col items-center gap-0.5">
          <div
            className={`w-full max-w-[18px] rounded-t-md ${todaySum > 0 ? "bg-coral/80" : "bg-[#efe9e0]"}`}
            style={{ height: `${todaySum > 0 ? Math.max(4, Math.round((todaySum / sparkMax) * 36)) : 3}px` }}
            title={`今日 · ${formatMoney(todaySum, trip.targetCurrency)}`}
          />
          <span className="text-[8px] font-bold text-coral">今</span>
        </div>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-2">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">近 7 日日均</p>
          <p className="font-display text-lg font-black text-ink">
            {priorHasData ? formatMoney(avg7, trip.targetCurrency) : "—"}
          </p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${avgBar}%` }} />
          </div>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-jade-deep">今日</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(todaySum, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${ratio > 1.12 ? "bg-coral" : ratio < 0.88 && todaySum > 0 ? "bg-jade" : "bg-jade/70"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayCategoryLeaderPanel({ trip, expenses, filterCategory, setFilterCategory }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const dayEntries = expenses.filter((e) => e.date === todayId);
    const dayTotal = dayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    if (dayTotal <= 0) return null;

    const dayMap = {};
    dayEntries.forEach((e) => {
      dayMap[e.categoryId] = (dayMap[e.categoryId] || 0) + (Number(e.amount) || 0);
    });
    const ranked = EXPENSE_CATEGORIES.filter((c) => (dayMap[c.id] || 0) > 0)
      .map((c) => ({ ...c, value: dayMap[c.id] }))
      .sort((a, b) => b.value - a.value);
    if (!ranked.length) return null;

    const leader = ranked[0];
    const runnerUp = ranked[1] ?? null;
    const tripTotal = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const tripCatTotal = expenses
      .filter((e) => e.categoryId === leader.id)
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const dayShare = dayTotal > 0 ? leader.value / dayTotal : 0;
    const tripShare = tripTotal > 0 ? tripCatTotal / tripTotal : 0;
    const entryCount = dayEntries.length;

    return {
      leader,
      runnerUp,
      dayTotal,
      dayShare,
      tripShare,
      entryCount,
      categoryCount: ranked.length,
    };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-category-leader")) return null;
  if (!stats) return null;

  const { leader, runnerUp, dayTotal, dayShare, tripShare, entryCount, categoryCount } = stats;
  const dayPct = Math.round(dayShare * 100);
  const tripPct = Math.round(tripShare * 100);
  const isThemeDay = dayPct >= 50 && dayShare >= tripShare * 1.35;
  const runnerPct =
    runnerUp && dayTotal > 0 ? Math.round((runnerUp.value / dayTotal) * 100) : 0;
  const isFiltered = filterCategory === leader.id;

  let insight = `今日以「${leader.label}」為主（${dayPct}%）`;
  let insightClass = "text-ink-soft";
  if (isThemeDay && tripPct > 0) {
    const lift = Math.round(((dayShare - tripShare) / tripShare) * 100);
    insight = `典型「${leader.label}日」· 佔比高過全程 ${lift > 0 ? lift : 0}%`;
    insightClass = "text-[#b45309]";
  } else if (categoryCount >= 3 && dayPct <= 45) {
    insight = `分類較分散 · 次位「${runnerUp?.label}」${runnerPct}%`;
    insightClass = "text-jade-deep";
  } else if (tripPct > 0 && dayShare < tripShare * 0.75) {
    insight = `今日「${leader.label}」低過旅程慣常佔比，其他類別較活躍`;
    insightClass = "text-jade";
  } else if (runnerUp && dayPct - runnerPct <= 12) {
    insight = `「${leader.label}」同「${runnerUp.label}」接近，混合消費日`;
    insightClass = "text-ink-soft";
  }

  const barPct = Math.max(8, Math.min(100, dayPct));

  function onLeaderTap() {
    if (!setFilterCategory) return;
    setFilterCategory(isFiltered ? "all" : leader.id);
  }

  const cardInner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日主導分類</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          {entryCount} 筆 · {categoryCount} 類
        </span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-lg font-black text-white shadow-sm"
          style={{ backgroundColor: leader.color }}
          aria-hidden
        >
          {leader.label.slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-xl font-black text-ink">{leader.label}</p>
          <p className="mt-0.5 text-sm font-semibold text-ink-soft">
            {formatMoney(leader.value, trip.targetCurrency)}
            <span className="text-ink-faint"> · 佔今日 {dayPct}%</span>
          </p>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${barPct}%`, backgroundColor: leader.color }}
            />
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] font-semibold text-ink-faint">全程佔比</p>
          <p className="font-display text-lg font-black text-jade-deep">{tripPct}%</p>
        </div>
      </div>
      {runnerUp && (
        <p className="mt-2 text-[10px] font-semibold text-ink-faint">
          次位 {runnerUp.label} · {formatMoney(runnerUp.value, trip.targetCurrency)}（{runnerPct}%）
        </p>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {setFilterCategory && (
        <p className="mt-1.5 text-center text-[10px] font-semibold text-jade">
          {isFiltered ? "已篩選此分類 · 再撳取消" : "撳卡片篩選此分類支出"}
        </p>
      )}
    </>
  );

  const cardClass = `rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
    isThemeDay
      ? "border-amber-300/40 bg-gradient-to-br from-[#fffbeb]/95 to-white"
      : "border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/90"
  }`;

  if (setFilterCategory) {
    return (
      <button
        type="button"
        onClick={onLeaderTap}
        className={`${cardClass} w-full text-left transition active:scale-[0.99] ${isFiltered ? "ring-2 ring-jade/40" : ""}`}
      >
        {cardInner}
      </button>
    );
  }

  return <div className={cardClass}>{cardInner}</div>;
}

export function TodaySpendDayRankPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const elapsed = elapsedTripDateIds(trip).filter((d) => d <= todayId);
    const dayRows = elapsed
      .map((dateId) => ({ dateId, total: sumByDate(expenses, dateId) }))
      .filter((d) => d.total > 0)
      .sort((a, b) => b.total - a.total);

    const todayTotal = sumByDate(expenses, todayId);
    if (dayRows.length === 0 && todayTotal <= 0) return null;

    const rank = todayTotal > 0 ? dayRows.findIndex((d) => d.dateId === todayId) + 1 : 0;
    const topDay = dayRows[0] ?? null;
    const loggedDays = dayRows.length;
    const isTop = rank === 1 && todayTotal > 0;
    const gapToTop =
      topDay && todayTotal > 0 && !isTop ? Math.max(0, topDay.total - todayTotal) : 0;
    const secondDay = dayRows.length > 1 ? dayRows[1] : null;
    const leadOverSecond =
      isTop && secondDay ? Math.max(0, todayTotal - secondDay.total) : 0;

    const totalsAsc = dayRows.map((d) => d.total).sort((a, b) => a - b);
    let median = 0;
    if (totalsAsc.length) {
      const mid = Math.floor(totalsAsc.length / 2);
      median =
        totalsAsc.length % 2 === 1
          ? totalsAsc[mid]
          : (totalsAsc[mid - 1] + totalsAsc[mid]) / 2;
    }

    return {
      todayTotal,
      rank,
      loggedDays,
      topDay,
      isTop,
      gapToTop,
      leadOverSecond,
      secondDay,
      median,
    };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("today-spend-day-rank")) return null;
  if (!stats) return null;

  const { todayTotal, rank, loggedDays, topDay, isTop, gapToTop, leadOverSecond, median } = stats;

  if (loggedDays === 0) return null;

  const maxBar = Math.max(todayTotal, topDay?.total ?? 0, median, 1);
  const todayBar = Math.max(6, Math.round((todayTotal / maxBar) * 100));
  const topBar = topDay ? Math.max(6, Math.round((topDay.total / maxBar) * 100)) : 0;
  const medianBar = median > 0 ? Math.max(6, Math.round((median / maxBar) * 100)) : 0;

  let headline = todayTotal > 0 ? `第 ${rank} 高` : "今日未記帳";
  let headlineClass = "text-ink";
  if (isTop && loggedDays >= 2) {
    headline = "旅程最高日 🥇";
    headlineClass = "text-[#b45309]";
  } else if (isTop && loggedDays === 1) {
    headline = "首個有支出日";
    headlineClass = "text-jade-deep";
  } else if (todayTotal === 0) {
    headlineClass = "text-ink-faint";
  } else if (rank <= 3 && loggedDays >= 4) {
    headlineClass = "text-coral";
  }

  let insight = "對照旅程各日使費，掌握今日喺整趟嘅位置";
  let insightClass = "text-ink-soft";
  if (todayTotal === 0 && topDay) {
    insight = `目前最高係 ${formatShortDate(topDay.dateId)} · ${formatMoney(topDay.total, trip.targetCurrency)}`;
    insightClass = "text-ink-faint";
  } else if (isTop && leadOverSecond > 0 && loggedDays >= 2) {
    insight = `領先第二高 ${formatMoney(leadOverSecond, trip.targetCurrency)} · 留意今日節奏`;
    insightClass = "text-[#b45309]";
  } else if (isTop && loggedDays === 1) {
    insight = "繼續記帳就會同其他日子排名對比";
    insightClass = "text-jade-deep";
  } else if (gapToTop > 0 && topDay) {
    const pct = topDay.total > 0 ? Math.round((gapToTop / topDay.total) * 100) : 0;
    insight = `距離最高日（${formatShortDate(topDay.dateId)}）仲差 ${formatMoney(gapToTop, trip.targetCurrency)}${pct >= 15 ? `（${pct}%）` : ""}`;
    insightClass = rank <= 3 ? "text-coral" : "text-ink-soft";
  } else if (median > 0 && todayTotal > 0) {
    const vsMed = todayTotal - median;
    if (vsMed <= -median * 0.2) {
      insight = `低過各日使費中位 ${formatMoney(-vsMed, trip.targetCurrency)} · 收油日`;
      insightClass = "text-jade-deep";
    } else if (vsMed >= median * 0.25) {
      insight = `高過各日使費中位 ${formatMoney(vsMed, trip.targetCurrency)}`;
      insightClass = "text-[#b45309]";
    }
  }

  const badge =
    loggedDays >= 2
      ? `${loggedDays} 個有支出日`
      : "1 個有支出日";

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isTop && loggedDays >= 2
          ? "border-amber-300/45 bg-gradient-to-br from-[#fffbeb]/90 to-white"
          : "border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/85"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日使費排名</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep">{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className={`font-display text-2xl font-black leading-none ${headlineClass}`}>{headline}</p>
          {todayTotal > 0 && (
            <p className="mt-1 text-sm font-semibold text-ink-soft">
              {formatMoney(todayTotal, trip.targetCurrency)}
              {loggedDays >= 2 && rank > 0 && (
                <span className="text-ink-faint"> · 共 {loggedDays} 日排第 {rank}</span>
              )}
            </p>
          )}
        </div>
        {topDay && !isTop && todayTotal > 0 && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">最高日</p>
            <p className="text-xs font-bold text-ink">{formatShortDate(topDay.dateId)}</p>
            <p className="text-[11px] font-semibold text-coral">{formatMoney(topDay.total, trip.targetCurrency)}</p>
          </div>
        )}
      </div>
      {todayTotal > 0 && loggedDays >= 2 && (
        <div className="mt-2.5 space-y-1.5">
          {topDay && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-[10px] font-semibold text-ink-faint">最高</span>
              <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                <div className="h-full rounded-full bg-coral/80" style={{ width: `${topBar}%` }} />
              </div>
            </div>
          )}
          {median > 0 && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-[10px] font-semibold text-ink-faint">中位</span>
              <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${medianBar}%` }} />
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-[10px] font-semibold text-jade-deep">今日</span>
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full ${isTop ? "bg-amber-500" : rank <= 3 ? "bg-coral/70" : "bg-jade/70"}`}
                style={{ width: `${todayBar}%` }}
              />
            </div>
          </div>
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayLowSpendTripRankPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const elapsed = elapsedTripDateIds(trip).filter((d) => d <= todayId);
    const dayRows = elapsed
      .map((dateId) => ({ dateId, total: sumByDate(expenses, dateId) }))
      .filter((d) => d.total > 0)
      .sort((a, b) => a.total - b.total);

    const todayTotal = sumByDate(expenses, todayId);
    if (dayRows.length === 0 && todayTotal <= 0) return null;

    const rank = todayTotal > 0 ? dayRows.findIndex((d) => d.dateId === todayId) + 1 : 0;
    const lowDay = dayRows[0] ?? null;
    const loggedDays = dayRows.length;
    const isLowest = rank === 1 && todayTotal > 0;
    const tiedLowest =
      isLowest && dayRows.filter((d) => d.total === todayTotal).length > 1;
    const gapToLow =
      lowDay && todayTotal > 0 && !isLowest ? Math.max(0, todayTotal - lowDay.total) : 0;
    const secondLow = dayRows.length > 1 ? dayRows[1] : null;
    const leadOverSecond =
      isLowest && secondLow && todayTotal < secondLow.total
        ? Math.max(0, secondLow.total - todayTotal)
        : 0;

    const totalsAsc = dayRows.map((d) => d.total).sort((a, b) => a - b);
    let median = 0;
    if (totalsAsc.length) {
      const mid = Math.floor(totalsAsc.length / 2);
      median =
        totalsAsc.length % 2 === 1
          ? totalsAsc[mid]
          : (totalsAsc[mid - 1] + totalsAsc[mid]) / 2;
    }

    const prevLowDay =
      isLowest && !tiedLowest && dayRows.length >= 2 && dayRows[0].dateId === todayId
        ? dayRows[1]
        : null;

    return {
      todayTotal,
      rank,
      loggedDays,
      lowDay,
      isLowest,
      tiedLowest,
      gapToLow,
      leadOverSecond,
      secondLow,
      median,
      prevLowDay,
    };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("today-low-spend-trip-rank")) return null;
  if (!stats) return null;

  const {
    todayTotal,
    rank,
    loggedDays,
    lowDay,
    isLowest,
    tiedLowest,
    gapToLow,
    leadOverSecond,
    median,
    prevLowDay,
  } = stats;

  if (loggedDays === 0) return null;

  const maxBar = Math.max(todayTotal, lowDay?.total ?? 0, median, 1);
  const todayBar = Math.max(6, Math.round((todayTotal / maxBar) * 100));
  const lowBar = lowDay ? Math.max(6, Math.round((lowDay.total / maxBar) * 100)) : 0;
  const medianBar = median > 0 ? Math.max(6, Math.round((median / maxBar) * 100)) : 0;

  let headline = todayTotal > 0 ? `第 ${rank} 慳` : "今日未記帳";
  let headlineClass = "text-ink";
  if (isLowest && loggedDays >= 2 && !tiedLowest) {
    headline = "旅程慳費新低 🌿";
    headlineClass = "text-jade-deep";
  } else if (isLowest && tiedLowest && loggedDays >= 2) {
    headline = "並列最低支出日";
    headlineClass = "text-jade";
  } else if (isLowest && loggedDays === 1) {
    headline = "首個有支出日";
    headlineClass = "text-jade-deep";
  } else if (todayTotal === 0) {
    headlineClass = "text-ink-faint";
  } else if (rank <= 3 && loggedDays >= 4) {
    headline = `慳費前三 · 第 ${rank}`;
    headlineClass = "text-jade";
  }

  let insight = "對照旅程各日使費，睇今日係咪慳油日";
  let insightClass = "text-ink-soft";
  if (todayTotal === 0 && lowDay) {
    insight = `目前最低係 ${formatShortDate(lowDay.dateId)} · ${formatMoney(lowDay.total, trip.targetCurrency)}`;
    insightClass = "text-ink-faint";
  } else if (isLowest && leadOverSecond > 0 && loggedDays >= 2 && !tiedLowest) {
    insight = `比第二慳嘅日再少 ${formatMoney(leadOverSecond, trip.targetCurrency)} · 繼續守`;
    insightClass = "text-jade-deep";
  } else if (isLowest && loggedDays === 1) {
    insight = "記多幾日就可以同其他日子慳費排名對比";
    insightClass = "text-jade-deep";
  } else if (gapToLow > 0 && lowDay) {
    const pct = lowDay.total > 0 ? Math.round((gapToLow / lowDay.total) * 100) : 0;
    insight = `距最低日（${formatShortDate(lowDay.dateId)}）多 ${formatMoney(gapToLow, trip.targetCurrency)}${pct >= 20 ? `（+${pct}%）` : ""}`;
    insightClass = rank <= 3 ? "text-jade" : "text-ink-soft";
  } else if (median > 0 && todayTotal > 0) {
    const vsMed = todayTotal - median;
    if (vsMed <= -median * 0.2) {
      insight = `低過各日使費中位 ${formatMoney(-vsMed, trip.targetCurrency)} · 收油出色`;
      insightClass = "text-jade-deep";
    } else if (vsMed >= median * 0.25) {
      insight = `高過各日使費中位 ${formatMoney(vsMed, trip.targetCurrency)} · 可參考最低日`;
      insightClass = "text-ink-soft";
    }
  }

  if (prevLowDay && isLowest && !tiedLowest && todayTotal < prevLowDay.total) {
    const beat = prevLowDay.total - todayTotal;
    insight = `打破 ${formatShortDate(prevLowDay.dateId)} 最低紀錄 · 再慳 ${formatMoney(beat, trip.targetCurrency)}`;
    insightClass = "text-jade-deep";
  }

  const badge =
    loggedDays >= 2 ? `${loggedDays} 個有支出日` : "1 個有支出日";

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isLowest && loggedDays >= 2 && !tiedLowest
          ? "border-jade/40 bg-gradient-to-br from-[#ecfdf5]/95 to-white"
          : rank <= 3 && loggedDays >= 3 && todayTotal > 0
            ? "border-jade/20 bg-gradient-to-br from-white to-[#f0f7f5]/90"
            : "border-[#dbeafe]/50 bg-gradient-to-br from-white to-[#f8fafc]/80"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日慳費排名</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep">{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className={`font-display text-2xl font-black leading-none ${headlineClass}`}>{headline}</p>
          {todayTotal > 0 && (
            <p className="mt-1 text-sm font-semibold text-ink-soft">
              {formatMoney(todayTotal, trip.targetCurrency)}
              {loggedDays >= 2 && rank > 0 && (
                <span className="text-ink-faint"> · 慳費排第 {rank}</span>
              )}
            </p>
          )}
        </div>
        {lowDay && !isLowest && todayTotal > 0 && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">最低日</p>
            <p className="text-xs font-bold text-ink">{formatShortDate(lowDay.dateId)}</p>
            <p className="text-[11px] font-semibold text-jade-deep">{formatMoney(lowDay.total, trip.targetCurrency)}</p>
          </div>
        )}
      </div>
      {todayTotal > 0 && loggedDays >= 2 && (
        <div className="mt-2.5 space-y-1.5">
          {lowDay && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-[10px] font-semibold text-ink-faint">最低</span>
              <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                <div className="h-full rounded-full bg-jade/80" style={{ width: `${lowBar}%` }} />
              </div>
            </div>
          )}
          {median > 0 && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-[10px] font-semibold text-ink-faint">中位</span>
              <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${medianBar}%` }} />
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-[10px] font-semibold text-jade-deep">今日</span>
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full ${isLowest ? "bg-jade" : rank <= 3 ? "bg-jade/60" : "bg-sky-500/50"}`}
                style={{ width: `${todayBar}%` }}
              />
            </div>
          </div>
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayBiggestEntryPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const todayEntries = expenses.filter((e) => e.date === todayId);
    if (!todayEntries.length) return null;

    const top = todayEntries.reduce((best, e) => {
      const amt = Number(e.amount) || 0;
      if (!best || amt > Number(best.amount)) return e;
      return best;
    }, null);
    if (!top) return null;

    const todayTotal = sumByDate(expenses, todayId);
    const topAmount = Number(top.amount) || 0;
    const share = todayTotal > 0 ? (topAmount / todayTotal) * 100 : 0;
    const cat = EXPENSE_CATEGORIES.find((c) => c.id === top.categoryId);
    const entryCount = todayEntries.length;

    return { top, todayTotal, topAmount, share, cat, entryCount };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-biggest-entry")) return null;
  if (!stats) return null;

  const { top, todayTotal, topAmount, share, cat, entryCount } = stats;
  const meta = expenseMetaLine(top);
  const isDominant = share >= 55 && entryCount >= 2;

  let insight = entryCount === 1 ? "今日只得一筆，就係呢個數" : `佔今日使費 ${Math.round(share)}%`;
  let insightClass = "text-ink-soft";
  if (isDominant) {
    insight = `今日 ${Math.round(share)}% 使費集中喺呢一筆，留意大額`;
    insightClass = "text-[#b45309]";
  } else if (share >= 40 && entryCount >= 3) {
    insight = "今日有幾筆細項，呢筆係最大頭";
    insightClass = "text-jade-deep";
  }

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isDominant
          ? "border-coral/25 bg-gradient-to-br from-[#fff5f3]/95 to-white"
          : "border-jade/15 bg-gradient-to-br from-white to-jade-soft/25"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日最大單筆</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">
          今日 {entryCount} 筆 · {formatMoney(todayTotal, trip.targetCurrency)}
        </span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-lg font-black text-white shadow-sm"
          style={{ backgroundColor: cat?.color || "#0d9488" }}
          aria-hidden
        >
          {(cat?.label || "?").slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-2xl font-black leading-none text-ink">
            {formatMoney(topAmount, trip.targetCurrency)}
          </p>
          <p className="mt-1 truncate text-sm font-semibold text-ink">
            {cat?.label || "其他"}
            {top.note ? ` · ${top.note}` : ""}
          </p>
          {meta && <p className="mt-0.5 truncate text-[10px] font-semibold text-ink-faint">{meta}</p>}
        </div>
        {entryCount >= 2 && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">佔今日</p>
            <p className={`font-display text-xl font-black ${isDominant ? "text-coral" : "text-jade-deep"}`}>
              {Math.round(share)}%
            </p>
          </div>
        )}
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

function maxEntryForDate(expenses, dateId) {
  const dayEntries = expenses.filter((e) => e.date === dateId);
  if (!dayEntries.length) return null;
  return dayEntries.reduce((best, e) => {
    const amt = Number(e.amount) || 0;
    if (!best || amt > Number(best.amount)) return e;
    return best;
  }, null);
}

export function TodayYesterdayBiggestComparePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);

  const stats = useMemo(() => {
    const todayTop = maxEntryForDate(expenses, todayId);
    const yesterdayTop = maxEntryForDate(expenses, yesterdayId);
    if (!todayTop && !yesterdayTop) return null;

    const todayTotal = sumByDate(expenses, todayId);
    const yesterdayTotal = sumByDate(expenses, yesterdayId);
    const todayAmt = todayTop ? Number(todayTop.amount) || 0 : 0;
    const yesterdayAmt = yesterdayTop ? Number(yesterdayTop.amount) || 0 : 0;
    const todayShare = todayTotal > 0 && todayAmt > 0 ? (todayAmt / todayTotal) * 100 : 0;
    const yesterdayShare =
      yesterdayTotal > 0 && yesterdayAmt > 0 ? (yesterdayAmt / yesterdayTotal) * 100 : 0;
    const delta = todayAmt - yesterdayAmt;
    const todayCat = todayTop ? EXPENSE_CATEGORIES.find((c) => c.id === todayTop.categoryId) : null;
    const yesterdayCat = yesterdayTop
      ? EXPENSE_CATEGORIES.find((c) => c.id === yesterdayTop.categoryId)
      : null;
    const sameCategory =
      todayTop && yesterdayTop && todayTop.categoryId === yesterdayTop.categoryId;

    return {
      todayTop,
      yesterdayTop,
      todayAmt,
      yesterdayAmt,
      todayTotal,
      yesterdayTotal,
      todayShare,
      yesterdayShare,
      delta,
      todayCat,
      yesterdayCat,
      sameCategory,
    };
  }, [expenses, todayId, yesterdayId]);

  if (!isFeatureEnabled("today-yesterday-biggest-compare")) return null;
  if (!stats) return null;

  const {
    todayTop,
    yesterdayTop,
    todayAmt,
    yesterdayAmt,
    todayTotal,
    yesterdayTotal,
    todayShare,
    yesterdayShare,
    delta,
    todayCat,
    yesterdayCat,
    sameCategory,
  } = stats;

  const maxBar = Math.max(todayAmt, yesterdayAmt, 1);
  const barPct = (v) => Math.max(v > 0 ? 8 : 0, Math.round((v / maxBar) * 100));

  let insight = "對照兩日最大單筆，掌握大額消費節奏";
  let insightClass = "text-ink-soft";
  if (!todayTop && yesterdayTop) {
    insight = `昨日最大 ${formatMoney(yesterdayAmt, trip.targetCurrency)} · 今日尚未有大額記錄`;
    insightClass = "text-ink-faint";
  } else if (todayTop && !yesterdayTop) {
    insight = "昨日未有記帳，今日第一筆大額就係參考起點";
    insightClass = "text-jade-deep";
  } else if (todayTop && yesterdayTop) {
    if (delta > 0 && yesterdayAmt > 0 && delta >= yesterdayAmt * 0.35) {
      insight = `今日最大單筆高過昨日 ${formatMoney(delta, trip.targetCurrency)}，留意大額集中度`;
      insightClass = "text-coral";
    } else if (delta > 0) {
      insight = `今日大額比昨日多 ${formatMoney(delta, trip.targetCurrency)}`;
      insightClass = "text-[#b45309]";
    } else if (delta < 0) {
      insight = `今日大額比昨日少 ${formatMoney(-delta, trip.targetCurrency)} · 收油做得好`;
      insightClass = "text-jade-deep";
    } else {
      insight = sameCategory
        ? `兩日最大單筆同價，都係「${todayCat?.label || "其他"}」`
        : "兩日最大單筆金額一樣";
      insightClass = "text-jade";
    }
    if (sameCategory && delta !== 0) {
      insight = `${todayCat?.label || "同分類"} 再使 ${delta > 0 ? "多" : "少"} ${formatMoney(Math.abs(delta), trip.targetCurrency)}`;
    }
  }

  const renderEntry = (entry, amt, total, share, cat, label, labelClass) => {
    if (!entry) {
      return (
        <div className="rounded-xl border border-dashed border-[#e7e0d6] bg-shell/40 px-2.5 py-2 text-center">
          <p className={`text-[10px] font-bold uppercase tracking-wider ${labelClass}`}>{label}</p>
          <p className="mt-1 text-xs font-semibold text-ink-faint">未記帳</p>
        </div>
      );
    }
    const meta = expenseMetaLine(entry);
    return (
      <div className="rounded-xl border border-[#e7e0d6]/80 bg-white/90 px-2.5 py-2">
        <div className="flex items-center justify-between gap-1">
          <p className={`text-[10px] font-bold uppercase tracking-wider ${labelClass}`}>{label}</p>
          {total > 0 && share > 0 && (
            <span className="text-[9px] font-semibold text-ink-faint">佔當日 {Math.round(share)}%</span>
          )}
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sm font-black text-white"
            style={{ backgroundColor: cat?.color || "#64748b" }}
            aria-hidden
          >
            {(cat?.label || "?").slice(0, 1)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-display text-lg font-black leading-none text-ink">
              {formatMoney(amt, trip.targetCurrency)}
            </p>
            <p className="mt-0.5 truncate text-[11px] font-semibold text-ink-soft">
              {cat?.label || "其他"}
              {entry.note ? ` · ${entry.note}` : ""}
            </p>
            {meta && <p className="truncate text-[9px] font-semibold text-ink-faint">{meta}</p>}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="rounded-2xl border border-[#fde68a]/40 bg-gradient-to-br from-[#fffbeb]/95 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 昨日 · 最大單筆</p>
        {todayTop && yesterdayTop && (
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
              delta > 0 ? "bg-coral/10 text-coral" : delta < 0 ? "bg-jade/15 text-jade-deep" : "bg-shell text-ink-soft"
            }`}
          >
            {delta === 0 ? "持平" : delta > 0 ? `↑ ${formatMoney(delta, trip.targetCurrency)}` : `↓ ${formatMoney(-delta, trip.targetCurrency)}`}
          </span>
        )}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {renderEntry(yesterdayTop, yesterdayAmt, yesterdayTotal, yesterdayShare, yesterdayCat, "昨日", "text-ink-faint")}
        {renderEntry(todayTop, todayAmt, todayTotal, todayShare, todayCat, "今日", "text-jade-deep")}
      </div>
      {todayAmt > 0 && yesterdayAmt > 0 && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">昨日</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div className="h-full rounded-full bg-ink-faint/40" style={{ width: `${barPct(yesterdayAmt)}%` }} />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full ${delta > 0 ? "bg-coral/80" : delta < 0 ? "bg-jade" : "bg-amber-400/80"}`}
                style={{ width: `${barPct(todayAmt)}%` }}
              />
            </div>
          </div>
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayMedianEntryBenchmarkPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const allAmounts = expenses
      .map((e) => Number(e.amount) || 0)
      .filter((a) => a > 0);
    if (!allAmounts.length) return null;

    const todayAmounts = expenses
      .filter((e) => e.date === todayId)
      .map((e) => Number(e.amount) || 0)
      .filter((a) => a > 0);
    if (!todayAmounts.length) return null;

    const tripMedian = median(allAmounts);
    const todayMedian = median(todayAmounts);
    const todayCount = todayAmounts.length;
    const tripCount = allAmounts.length;
    const delta = todayMedian - tripMedian;
    const ratio = tripMedian > 0 ? todayMedian / tripMedian : 0;
    const below = allAmounts.filter((a) => a < todayMedian).length;
    const pctRank = Math.min(99, Math.max(1, Math.round((below / allAmounts.length) * 100)));

    return {
      tripMedian,
      todayMedian,
      todayCount,
      tripCount,
      delta,
      ratio,
      pctRank,
    };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-median-entry-benchmark")) return null;
  if (!stats) return null;

  const { tripMedian, todayMedian, todayCount, tripCount, delta, ratio, pctRank } = stats;
  const maxBar = Math.max(tripMedian, todayMedian, 1);
  const tripBar = Math.max(6, Math.round((tripMedian / maxBar) * 100));
  const todayBar = Math.max(6, Math.round((todayMedian / maxBar) * 100));

  let insight = "今日每筆金額接近旅程典型水準";
  let insightClass = "text-ink-soft";
  if (todayCount === 1) {
    insight = `今日只有 1 筆 · 對照全程 ${tripCount} 筆中位數`;
    insightClass = "text-ink-faint";
  } else if (ratio >= 1.45) {
    insight = `今日每筆中位數高過全程 ${Math.round((ratio - 1) * 100)}% · 大額為主`;
    insightClass = "text-coral";
  } else if (ratio >= 1.2) {
    insight = `每筆略大過平時 · 高於全程中位 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (ratio <= 0.68) {
    insight = "今日多係細額零碎 · 中位數明顯低過全程";
    insightClass = "text-jade-deep";
  } else if (ratio <= 0.85) {
    insight = `每筆偏細 · 比全程中位數慳 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  } else if (pctRank >= 75) {
    insight = `今日中位數高過全程 ${pctRank}% 嘅單筆 · 偏大額`;
    insightClass = "text-[#b45309]";
  } else if (pctRank <= 30 && todayCount >= 2) {
    insight = `今日中位數只高過 ${pctRank}% 行程單筆 · 零碎消費日`;
    insightClass = "text-jade-deep";
  }

  const deltaBadge =
    delta === 0
      ? "持平"
      : delta > 0
        ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
        : `↓ ${formatMoney(-delta, trip.targetCurrency)}`;

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-[#f0f7f5]/90 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日每筆 · 中位數對全程</p>
        <span
          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
            delta > 0 ? "bg-coral/10 text-coral" : delta < 0 ? "bg-jade/15 text-jade-deep" : "bg-shell text-ink-soft"
          }`}
        >
          {deltaBadge}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">全程中位</p>
          <p className="font-display text-xl font-black text-ink">{formatMoney(tripMedian, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">{tripCount} 筆</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">今日中位</p>
          <p className="font-display text-xl font-black text-jade-deep">{formatMoney(todayMedian, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">今日 {todayCount} 筆</p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0 text-[9px] font-semibold text-ink-faint">全程</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/40" style={{ width: `${tripBar}%` }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${ratio >= 1.25 ? "bg-coral/75" : ratio <= 0.8 ? "bg-jade" : "bg-jade/60"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function ConsecutiveLowerSpendStreakPanel({ trip, expenses }) {
  const stats = useMemo(() => consecutiveLowerSpendStreak(expenses, trip), [expenses, trip]);

  if (!isFeatureEnabled("consecutive-lower-spend-streak")) return null;
  if (stats.streak <= 0) return null;

  const { streak, savedTotal, pairs } = stats;
  const maxSpend = Math.max(...pairs.map((p) => p.spendPrev), 1);

  let badge = `${streak} 日收油`;
  let badgeClass = "bg-jade-soft text-jade-deep";
  let insight = `相比前一日累計慳咗 ${formatMoney(savedTotal, trip.targetCurrency)}`;
  let insightClass = "text-jade";

  if (streak >= 5) {
    badge = "收油達人";
    insight = `連續 ${streak} 日逐日收油 · 累計慳 ${formatMoney(savedTotal, trip.targetCurrency)}`;
    insightClass = "text-jade-deep";
  } else if (streak >= 3) {
    badge = "節奏好好";
    insight = `已連續 ${streak} 日低過前一日 · 繼續保持`;
    insightClass = "text-jade-deep";
  } else if (streak === 1) {
    insight = `今日比昨日少 ${formatMoney(pairs[pairs.length - 1]?.saved ?? 0, trip.targetCurrency)}`;
    insightClass = "text-ink-soft";
  }

  return (
    <div className="rounded-2xl border border-jade/20 bg-gradient-to-br from-[#ecfdf5]/90 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">連續收油日</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-baseline gap-2">
        <p className="font-display text-4xl font-black text-jade-deep">{streak}</p>
        <p className="text-sm font-semibold text-ink-soft">日逐日低過前一日</p>
      </div>
      {savedTotal > 0 && (
        <p className="mt-1 text-[11px] font-bold text-jade-deep">
          累計慳咗 {formatMoney(savedTotal, trip.targetCurrency)}
        </p>
      )}
      {pairs.length > 0 && (
        <div className="mt-2.5 space-y-1.5">
          {pairs.slice(-4).map((p) => {
            const dayBar = Math.max(6, Math.round((p.spendDay / maxSpend) * 100));
            const prevBar = Math.max(6, Math.round((p.spendPrev / maxSpend) * 100));
            return (
              <div key={p.day} className="rounded-xl bg-shell/60 px-2 py-1.5">
                <p className="text-[9px] font-semibold text-ink-faint">
                  {p.dayLabel} vs {p.prevLabel}
                </p>
                <div className="mt-1 flex items-center gap-2">
                  <span className="w-8 shrink-0 text-[9px] font-bold text-jade-deep">{p.dayLabel}</span>
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div className="h-full rounded-full bg-jade" style={{ width: `${dayBar}%` }} />
                  </div>
                  <span className="w-14 shrink-0 text-right text-[9px] font-bold text-jade-deep">
                    {formatMoney(p.spendDay, trip.targetCurrency)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="w-8 shrink-0 text-[9px] font-semibold text-ink-faint">{p.prevLabel}</span>
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${prevBar}%` }} />
                  </div>
                  <span className="w-14 shrink-0 text-right text-[9px] font-semibold text-ink-faint">
                    {formatMoney(p.spendPrev, trip.targetCurrency)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayVsFirstTripDayPanel({ trip, expenses, onViewDay }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const firstId = trip.startDate;
    if (!firstId || firstId > todayId) return null;
    if (firstId === todayId) return null;

    const firstSum = sumByDate(expenses, firstId);
    const todaySum = sumByDate(expenses, todayId);
    const firstCount = expenses.filter((e) => e.date === firstId).length;
    const todayCount = expenses.filter((e) => e.date === todayId).length;
    if (firstSum === 0 && todaySum === 0) return null;

    const delta = todaySum - firstSum;
    const pct =
      firstSum > 0 ? Math.round((delta / firstSum) * 100) : todaySum > 0 ? null : 0;
    const dayN = tripDayNumber(firstId, todayId);
    const maxBar = Math.max(firstSum, todaySum, 1);
    const firstBar = Math.max(6, Math.round((firstSum / maxBar) * 100));
    const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));

    return {
      firstId,
      firstSum,
      todaySum,
      firstCount,
      todayCount,
      delta,
      pct,
      dayN,
      firstBar,
      todayBar,
    };
  }, [expenses, todayId, trip.startDate]);

  if (!isFeatureEnabled("today-vs-first-trip-day")) return null;
  if (!stats) return null;

  const { firstId, firstSum, todaySum, firstCount, todayCount, delta, pct, dayN, firstBar, todayBar } = stats;

  let badge = "對照";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = "出發日同今日使費接近，節奏穩定";
  let insightClass = "text-ink-soft";

  if (todaySum === 0 && firstSum > 0) {
    insight = `出發日記咗 ${formatMoney(firstSum, trip.targetCurrency)} · 今日仲未記帳`;
    insightClass = "text-ink-faint";
  } else if (firstSum === 0 && todaySum > 0) {
    insight = "出發日無記帳，以今日為行程內基準";
    insightClass = "text-ink-faint";
  } else if (delta > 0 && pct !== null && pct >= 35) {
    badge = "今日較快";
    badgeClass = "bg-coral/10 text-coral";
    insight = `今日比出發日多 ${formatMoney(delta, trip.targetCurrency)}（+${pct}%）· 留意後段預算`;
    insightClass = "text-coral";
  } else if (delta > 0) {
    badge = `+${pct ?? "—"}%`;
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `今日高過出發日 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (delta < 0 && pct !== null && pct <= -25) {
    badge = "收油";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `比出發日慳 ${formatMoney(-delta, trip.targetCurrency)}（${pct}%）· 節奏更健康`;
    insightClass = "text-jade-deep";
  } else if (delta < 0) {
    badge = `${pct ?? "—"}%`;
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = `今日低過出發日 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  const deltaBadge =
    delta === 0
      ? "持平"
      : delta > 0
        ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
        : `↓ ${formatMoney(-delta, trip.targetCurrency)}`;

  const canJump = typeof onViewDay === "function";

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f8fafc] px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">出發首日 vs 今日</p>
        <div className="flex flex-wrap items-center gap-1.5">
          {dayN != null && dayN > 1 && (
            <span className="rounded-full bg-shell px-2 py-0.5 text-[10px] font-semibold text-ink-faint">第 {dayN} 日</span>
          )}
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">出發 · {formatShortDate(firstId)}</p>
          <p className="font-display text-xl font-black text-ink">{formatMoney(firstSum, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">{firstCount} 筆</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">今日</p>
          <p className="font-display text-xl font-black text-jade-deep">{formatMoney(todaySum, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">{todayCount} 筆</p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">首日</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/45" style={{ width: `${firstBar}%` }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > 0 && (pct ?? 0) >= 25 ? "bg-coral/75" : delta < 0 ? "bg-jade" : "bg-jade/55"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span
          className={`text-[10px] font-bold ${
            delta > 0 ? "text-coral" : delta < 0 ? "text-jade-deep" : "text-ink-faint"
          }`}
        >
          {deltaBadge}
          {pct !== null && delta !== 0 ? ` · ${pct > 0 ? "+" : ""}${pct}%` : ""}
        </span>
        {canJump && (
          <button
            type="button"
            onClick={() => onViewDay(firstId)}
            className="rounded-full border border-jade/25 bg-white px-2.5 py-1 text-[10px] font-bold text-jade-deep active:scale-[0.98]"
          >
            睇出發日明細
          </button>
        )}
      </div>
      <p className={`mt-1.5 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function YesterdayVsTripAvgPanel({ trip, expenses, onViewDay }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || yesterdayId < trip.startDate || yesterdayId > tripEnd) return null;

    const dailyTotals = dailySpendTotalsInTrip(expenses, trip);
    const loggedDayCount = dailyTotals.length;
    if (loggedDayCount < 2) return null;

    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const tripAvgLogged = loggedDayCount > 0 ? totalSpent / loggedDayCount : 0;
    const yesterdaySum = sumByDate(expenses, yesterdayId);
    const yesterdayCount = expenses.filter((e) => e.date === yesterdayId).length;

    if (yesterdaySum === 0 && yesterdayCount === 0 && tripAvgLogged <= 0) return null;

    const delta = yesterdaySum - tripAvgLogged;
    const pct = tripAvgLogged > 0 ? Math.round((delta / tripAvgLogged) * 100) : null;
    const maxBar = Math.max(yesterdaySum, tripAvgLogged, 1);
    const yBar = Math.max(6, Math.round((yesterdaySum / maxBar) * 100));
    const avgBar = Math.max(6, Math.round((tripAvgLogged / maxBar) * 100));

    const daySpends = elapsedTripDateIds(trip)
      .map((id) => ({ id, spent: sumByDate(expenses, id) }))
      .filter((d) => d.spent > 0);
    const spendRank =
      yesterdaySum > 0 && daySpends.length > 0
        ? daySpends.filter((d) => d.spent > yesterdaySum).length + 1
        : null;
    const spendRankTotal = daySpends.length;

    return {
      yesterdayId,
      yesterdaySum,
      yesterdayCount,
      tripAvgLogged,
      loggedDayCount,
      delta,
      pct,
      yBar,
      avgBar,
      spendRank,
      spendRankTotal,
    };
  }, [expenses, todayId, trip, yesterdayId]);

  if (!isFeatureEnabled("yesterday-vs-trip-avg")) return null;
  if (!stats) return null;

  const {
    yesterdayId: yId,
    yesterdaySum,
    yesterdayCount,
    tripAvgLogged,
    loggedDayCount,
    delta,
    pct,
    yBar,
    avgBar,
    spendRank,
    spendRankTotal,
  } = stats;

  let badge = "接近平均";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `昨日同旅程 ${loggedDayCount} 個有記帳日嘅平均差不多`;
  let insightClass = "text-ink-soft";

  if (yesterdaySum === 0 && yesterdayCount === 0) {
    badge = "未記帳";
    badgeClass = "bg-[#efe9e0] text-ink-faint";
    insight = `昨日未有記帳 · 有記帳日平均約 ${formatMoney(tripAvgLogged, trip.targetCurrency)}`;
    insightClass = "text-ink-faint";
  } else if (tripAvgLogged > 0 && delta >= tripAvgLogged * 0.4) {
    badge = "偏高一日";
    badgeClass = "bg-coral/10 text-coral";
    insight = `昨日高過平均 ${formatMoney(delta, trip.targetCurrency)}${pct !== null ? `（+${pct}%）` : ""} · 今日可收油`;
    insightClass = "text-coral";
  } else if (tripAvgLogged > 0 && delta >= tripAvgLogged * 0.15) {
    badge = `+${pct ?? "—"}%`;
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `昨日略高過平均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (tripAvgLogged > 0 && delta <= -tripAvgLogged * 0.25) {
    badge = "慳費日";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `昨日慳咗 ${formatMoney(-delta, trip.targetCurrency)}${pct !== null ? `（${pct}%）` : ""} · 節奏健康`;
    insightClass = "text-jade-deep";
  } else if (delta < 0 && tripAvgLogged > 0) {
    badge = `${pct ?? "—"}%`;
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = `昨日低過平均 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  if (spendRank != null && spendRankTotal >= 3 && yesterdaySum > 0) {
    if (spendRank === 1) {
      insight = `昨日係旅程至今最高消費日 · ${insight}`;
      insightClass = "text-coral";
    } else if (spendRank === spendRankTotal) {
      insight = `昨日係旅程至今最慳嘅有記帳日 · ${insight}`;
      if (insightClass === "text-ink-soft") insightClass = "text-jade-deep";
    } else if (spendRank <= 2 && spendRankTotal >= 4) {
      insight = `昨日使費排旅程第 ${spendRank} 高 · ${insight}`;
    }
  }

  const deltaBadge =
    yesterdaySum === 0
      ? "—"
      : delta === 0
        ? "持平"
        : delta > 0
          ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
          : `↓ ${formatMoney(-delta, trip.targetCurrency)}`;

  const canJump = typeof onViewDay === "function" && yesterdaySum + yesterdayCount > 0;

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f0f7ff]/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">昨日 vs 旅程日均</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <p className="mt-0.5 text-[9px] font-semibold text-ink-faint">
        基於 {loggedDayCount} 個有記帳日 · 平均 {formatMoney(tripAvgLogged, trip.targetCurrency)}/日
      </p>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">昨日 · {formatShortDate(yId)}</p>
          <p className="font-display text-xl font-black text-ink">{formatMoney(yesterdaySum, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">
            {yesterdayCount > 0 ? `${yesterdayCount} 筆` : "未記帳"}
          </p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">旅程日均</p>
          <p className="font-display text-xl font-black text-jade-deep">{formatMoney(tripAvgLogged, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">有記帳日</p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">昨日</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > tripAvgLogged * 0.2 ? "bg-coral/70" : "bg-ink-faint/50"}`}
              style={{ width: `${yBar}%` }}
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">日均</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-jade/45" style={{ width: `${avgBar}%` }} />
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span
          className={`text-[10px] font-bold ${
            delta > 0 ? "text-coral" : delta < 0 ? "text-jade-deep" : "text-ink-faint"
          }`}
        >
          {deltaBadge}
          {pct !== null && yesterdaySum > 0 && delta !== 0 ? ` · ${pct > 0 ? "+" : ""}${pct}%` : ""}
        </span>
        {canJump && (
          <button
            type="button"
            onClick={() => onViewDay(yId)}
            className="rounded-full border border-jade/25 bg-white px-2.5 py-1 text-[10px] font-bold text-jade-deep active:scale-[0.98]"
          >
            睇昨日明細
          </button>
        )}
      </div>
      <p className={`mt-1.5 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayVsTripLoggedAvgPanel({ trip, expenses, onFocusQuickAdd }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const elapsed = elapsedTripDateIds(trip);
    const priorLogged = elapsed
      .filter((id) => id !== todayId)
      .map((id) => ({ id, spent: sumByDate(expenses, id) }))
      .filter((d) => d.spent > 0);

    if (priorLogged.length < 1) return null;

    const priorTotal = priorLogged.reduce((s, d) => s + d.spent, 0);
    const tripAvgExToday = priorTotal / priorLogged.length;
    const todaySum = sumByDate(expenses, todayId);
    const todayCount = expenses.filter((e) => e.date === todayId).length;

    const delta = todaySum - tripAvgExToday;
    const pct = tripAvgExToday > 0 ? Math.round((delta / tripAvgExToday) * 100) : null;
    const maxBar = Math.max(todaySum, tripAvgExToday, 1);
    const todayBar = Math.max(6, Math.round((todaySum / maxBar) * 100));
    const avgBar = Math.max(6, Math.round((tripAvgExToday / maxBar) * 100));
    const headroom = tripAvgExToday - todaySum;

    const daySpends = elapsed
      .map((id) => ({ id, spent: sumByDate(expenses, id) }))
      .filter((d) => d.spent > 0);
    const spendRank =
      todaySum > 0 && daySpends.length > 0
        ? daySpends.filter((d) => d.spent > todaySum).length + 1
        : null;
    const spendRankTotal = daySpends.length;

    const hour = new Date().getHours();
    const dayProgress = Math.min(1, Math.max(0.08, (hour + 1) / 24));
    const projectedEod = todaySum > 0 ? todaySum / dayProgress : 0;

    return {
      todaySum,
      todayCount,
      tripAvgExToday,
      priorLoggedCount: priorLogged.length,
      delta,
      pct,
      todayBar,
      avgBar,
      headroom,
      spendRank,
      spendRankTotal,
      projectedEod,
      dayProgress,
    };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-vs-trip-logged-avg")) return null;
  if (!stats) return null;

  const {
    todaySum,
    todayCount,
    tripAvgExToday,
    priorLoggedCount,
    delta,
    pct,
    todayBar,
    avgBar,
    headroom,
    spendRank,
    spendRankTotal,
    projectedEod,
    dayProgress,
  } = stats;

  let badge = "接近平均";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `今日同旅程 ${priorLoggedCount} 個有記帳日（不含今日）平均差不多`;
  let insightClass = "text-ink-soft";

  if (todaySum === 0 && todayCount === 0) {
    badge = "未記帳";
    badgeClass = "bg-[#efe9e0] text-ink-faint";
    insight = `今日未記帳 · 其他日平均約 ${formatMoney(tripAvgExToday, trip.targetCurrency)}，仲有鬆動空間`;
    insightClass = "text-ink-faint";
  } else if (tripAvgExToday > 0 && delta >= tripAvgExToday * 0.4) {
    badge = "偏高";
    badgeClass = "bg-coral/10 text-coral";
    insight = `今日已高過平均 ${formatMoney(delta, trip.targetCurrency)}${pct !== null ? `（+${pct}%）` : ""} · 留意剩餘時間`;
    insightClass = "text-coral";
  } else if (tripAvgExToday > 0 && delta >= tripAvgExToday * 0.15) {
    badge = `+${pct ?? "—"}%`;
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `略高過平均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (tripAvgExToday > 0 && delta <= -tripAvgExToday * 0.25) {
    badge = "慳緊";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}${pct !== null ? `（${pct}%）` : ""} · 節奏健康`;
    insightClass = "text-jade-deep";
  } else if (delta < 0 && tripAvgExToday > 0) {
    badge = `${pct ?? "—"}%`;
    badgeClass = "bg-jade-soft text-jade-deep";
    insight =
      headroom > 0
        ? `仲可以再用約 ${formatMoney(headroom, trip.targetCurrency)} 先到平均`
        : `低過平均 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  if (
    todaySum > 0 &&
    dayProgress < 0.92 &&
    projectedEod > tripAvgExToday * 1.2 &&
    delta < tripAvgExToday * 0.15
  ) {
    insight = `按而家節奏收工可能約 ${formatMoney(projectedEod, trip.targetCurrency)} · 高過平均`;
    insightClass = "text-[#b45309]";
  }

  if (spendRank != null && spendRankTotal >= 3) {
    if (spendRank === 1) {
      insight = `今日暫時係旅程最高消費日 · ${insight}`;
      insightClass = "text-coral";
    } else if (spendRank === spendRankTotal) {
      insight = `今日暫時係旅程最慳嘅有記帳日 · ${insight}`;
      if (insightClass === "text-ink-soft") insightClass = "text-jade-deep";
    }
  }

  const deltaBadge =
    todaySum === 0
      ? "—"
      : delta === 0
        ? "持平"
        : delta > 0
          ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
          : `↓ ${formatMoney(-delta, trip.targetCurrency)}`;

  const canQuickAdd = typeof onFocusQuickAdd === "function";

  return (
    <div className="rounded-2xl border border-jade/20 bg-gradient-to-br from-white to-[#f0fdf9]/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 旅程日均</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <p className="mt-0.5 text-[9px] font-semibold text-ink-faint">
        不含今日 · 基於 {priorLoggedCount} 個有記帳日 · 平均 {formatMoney(tripAvgExToday, trip.targetCurrency)}/日
      </p>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-jade-deep">今日 · {formatShortDate(todayId)}</p>
          <p className="font-display text-xl font-black text-ink">{formatMoney(todaySum, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">
            {todayCount > 0 ? `${todayCount} 筆` : "未記帳"}
          </p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">旅程日均</p>
          <p className="font-display text-xl font-black text-jade-deep">{formatMoney(tripAvgExToday, trip.targetCurrency)}</p>
          <p className="text-[9px] font-semibold text-ink-faint">其他有記帳日</p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > tripAvgExToday * 0.2 ? "bg-coral/80" : "bg-jade/70"}`}
              style={{ width: `${todayBar}%` }}
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">日均</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/45" style={{ width: `${avgBar}%` }} />
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span
          className={`text-[10px] font-bold ${
            delta > 0 ? "text-coral" : delta < 0 ? "text-jade-deep" : "text-ink-faint"
          }`}
        >
          {deltaBadge}
          {pct !== null && todaySum > 0 && delta !== 0 ? ` · ${pct > 0 ? "+" : ""}${pct}%` : ""}
        </span>
        {canQuickAdd && todayCount === 0 && (
          <button
            type="button"
            onClick={onFocusQuickAdd}
            className="rounded-full border border-jade/25 bg-white px-2.5 py-1 text-[10px] font-bold text-jade-deep active:scale-[0.98]"
          >
            記今日第一筆
          </button>
        )}
      </div>
      <p className={`mt-1.5 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayLeaderCategoryDailyBaselinePanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const todayEntries = expenses.filter((e) => e.date === todayId);
    const todayByCat = {};
    todayEntries.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (amt <= 0 || !e.categoryId) return;
      todayByCat[e.categoryId] = (todayByCat[e.categoryId] || 0) + amt;
    });

    const todayRanked = Object.entries(todayByCat)
      .map(([id, value]) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        return { id, label: meta?.label || id, color: meta?.color || "#64748b", value };
      })
      .sort((a, b) => b.value - a.value);

    if (!todayRanked.length) return null;

    const priorIds = elapsedTripDateIds(trip).filter((id) => id !== todayId);

    function categoryDailyBaseline(categoryId) {
      const dailyValues = priorIds
        .map((dateId) =>
          expenses
            .filter((e) => e.date === dateId && e.categoryId === categoryId)
            .reduce((s, e) => s + (Number(e.amount) || 0), 0),
        )
        .filter((v) => v > 0);
      if (!dailyValues.length) return null;
      const sum = dailyValues.reduce((s, v) => s + v, 0);
      return { avg: sum / dailyValues.length, sampleDays: dailyValues.length };
    }

    const rows = todayRanked
      .map((row) => {
        const baseline = categoryDailyBaseline(row.id);
        if (!baseline) return { ...row, avg: null, sampleDays: 0, delta: 0, ratio: 0, pct: null };
        const delta = row.value - baseline.avg;
        const ratio = baseline.avg > 0 ? row.value / baseline.avg : row.value > 0 ? 2 : 0;
        const pct = baseline.avg > 0 ? Math.round((delta / baseline.avg) * 100) : null;
        return { ...row, ...baseline, delta, ratio, pct };
      })
      .sort((a, b) => {
        if (a.avg == null && b.avg == null) return b.value - a.value;
        if (a.avg == null) return 1;
        if (b.avg == null) return -1;
        return b.ratio - a.ratio;
      });

    const leader = todayRanked[0];
    const focus =
      rows.find((r) => r.id === leader.id && r.avg != null) ??
      rows.find((r) => r.avg != null) ??
      leader;

    const todayTotal = todayRanked.reduce((s, r) => s + r.value, 0);
    const leaderShare = todayTotal > 0 ? leader.value / todayTotal : 0;

    return { focus, leader, leaderShare, hasComparable: focus.avg != null };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-leader-category-daily-baseline")) return null;
  if (!stats) return null;

  const { focus, leader, leaderShare, hasComparable } = stats;
  const dayPct = Math.round(leaderShare * 100);
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const isFiltered = filterCategory === focus.id;

  let badge = "無基線";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `今日以「${leader.label}」為主（${dayPct}%）· 旅程未夠其他日參考`;
  let insightClass = "text-ink-faint";

  const maxBar = Math.max(focus.value, focus.avg ?? 0, 1);
  const todayBar = Math.max(6, Math.round((focus.value / maxBar) * 100));
  const avgBar = focus.avg != null ? Math.max(6, Math.round((focus.avg / maxBar) * 100)) : 0;

  if (hasComparable && focus.avg != null) {
    const { delta, ratio, pct, avg, sampleDays } = focus;
    if (ratio >= 1.5) {
      badge = pct !== null && pct > 0 ? `+${pct}%` : "明顯偏高";
      badgeClass = "bg-coral/10 text-coral";
      insight = `「${focus.label}」比該類日均多 ${formatMoney(delta, trip.targetCurrency)} · 今日偏科較勁`;
      insightClass = "text-coral";
    } else if (ratio >= 1.2) {
      badge = `+${pct ?? "—"}%`;
      badgeClass = "bg-[#fff7ed] text-[#b45309]";
      insight = `高過該類日均 ${formatMoney(delta, trip.targetCurrency)} · 留意是否大額集中`;
      insightClass = "text-[#b45309]";
    } else if (ratio <= 0.7 && focus.value > 0) {
      badge = `${pct ?? "—"}%`;
      badgeClass = "bg-jade/15 text-jade-deep";
      insight = `低過該類日均 ${formatMoney(-delta, trip.targetCurrency)} · 今日較收`;
      insightClass = "text-jade-deep";
    } else if (ratio <= 0.9 && focus.value > 0) {
      badge = "接近基線";
      badgeClass = "bg-jade-soft text-jade-deep";
      insight = `「${focus.label}」同旅程該類日均差不多 · 節奏穩定`;
      insightClass = "text-jade";
    } else {
      badge = "接近基線";
      badgeClass = "bg-shell text-ink-soft";
      insight = `基於 ${sampleDays} 個有該類支出的日子 · 日均 ${formatMoney(avg, trip.targetCurrency)}`;
      insightClass = "text-ink-soft";
    }
  }

  function onCardTap() {
    if (!canFilter) return;
    setFilterCategory(isFiltered ? "all" : focus.id);
  }

  const deltaBadge =
    !hasComparable || focus.avg == null
      ? "—"
      : focus.delta === 0
        ? "持平"
        : focus.delta > 0
          ? `↑ ${formatMoney(focus.delta, trip.targetCurrency)}`
          : `↓ ${formatMoney(-focus.delta, trip.targetCurrency)}`;

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#fffbeb]/20 to-shell/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日主打分類 vs 該類日均</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <button
        type="button"
        onClick={onCardTap}
        disabled={!canFilter}
        className={`mt-2 w-full rounded-xl px-1 py-0.5 text-left transition active:scale-[0.99] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/35" : ""
        }`}
      >
        <div className="flex items-start gap-3">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-base font-black text-white shadow-sm"
            style={{ backgroundColor: focus.color }}
            aria-hidden
          >
            {focus.label.slice(0, 1)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-display text-lg font-black text-ink">{focus.label}</p>
            <p className="mt-0.5 text-sm font-semibold text-ink-soft">
              今日 {formatMoney(focus.value, trip.targetCurrency)}
              <span className="text-ink-faint"> · 佔 {dayPct}%</span>
            </p>
          </div>
          {hasComparable && focus.avg != null && (
            <div className="shrink-0 text-right">
              <p className="text-[10px] font-semibold text-ink-faint">該類日均</p>
              <p className="font-display text-lg font-black text-jade-deep">{formatMoney(focus.avg, trip.targetCurrency)}</p>
              <p className="text-[9px] font-semibold text-ink-faint">{focus.sampleDays} 日參考</p>
            </div>
          )}
        </div>
      </button>
      {hasComparable && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full ${(focus.ratio ?? 0) > 1.2 ? "bg-coral/80" : ""}`}
                style={{
                  width: `${todayBar}%`,
                  ...((focus.ratio ?? 0) > 1.2 ? {} : { backgroundColor: focus.color }),
                }}
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">日均</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div className="h-full rounded-full bg-ink-faint/40" style={{ width: `${avgBar}%` }} />
            </div>
          </div>
          <div className="flex justify-center">
            <span
              className={`text-[10px] font-bold ${
                (focus.delta ?? 0) > 0 ? "text-coral" : (focus.delta ?? 0) < 0 ? "text-jade-deep" : "text-ink-faint"
              }`}
            >
              {deltaBadge}
              {focus.pct != null && focus.delta !== 0 ? ` · ${focus.pct > 0 ? "+" : ""}${focus.pct}%` : ""}
            </span>
          </div>
        </div>
      )}
      <p className={`mt-1.5 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {canFilter && (
        <p className="mt-1 text-center text-[10px] font-semibold text-jade">
          {isFiltered ? "已篩選此分類 · 再撳取消" : "撳卡片篩選此分類支出"}
        </p>
      )}
    </div>
  );
}

function tripLast7DateIdsEnding(trip, endId) {
  const ids = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const id = shiftDateId(endId, -offset);
    if (trip.startDate && id < trip.startDate) continue;
    if (trip.endDate && id > trip.endDate) continue;
    ids.push(id);
  }
  return ids;
}

function sumCategoryByDate(expenses, dateId, categoryId) {
  return expenses
    .filter((e) => e.date === dateId && e.categoryId === categoryId)
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
}

export function LeaderCategorySevenDayTrendPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const todayEntries = expenses.filter((e) => e.date === todayId);
    const todayByCat = {};
    todayEntries.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (amt <= 0 || !e.categoryId) return;
      todayByCat[e.categoryId] = (todayByCat[e.categoryId] || 0) + amt;
    });

    const leaderEntry = Object.entries(todayByCat).sort((a, b) => b[1] - a[1])[0];
    if (!leaderEntry) return null;

    const [categoryId, todayCatSum] = leaderEntry;
    const meta = EXPENSE_CATEGORIES.find((c) => c.id === categoryId);
    const label = meta?.label || categoryId;
    const color = meta?.color || "#64748b";

    const dateIds = tripLast7DateIdsEnding(trip, todayId);
    if (dateIds.length < 2) return null;

    const values = dateIds.map((id) => sumCategoryByDate(expenses, id, categoryId));
    const nonzeroDays = values.filter((v) => v > 0).length;
    if (nonzeroDays < 1) return null;

    const recent3 = values.slice(-3).reduce((s, v) => s + v, 0);
    const prior3 = values.slice(-6, -3).reduce((s, v) => s + v, 0);
    const momentum = recent3 - prior3;

    return { categoryId, label, color, todayCatSum, dateIds, values, momentum, recent3, prior3 };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("leader-category-seven-day-trend")) return null;
  if (!stats) return null;

  const { categoryId, label, color, dateIds, values, momentum, recent3, prior3 } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const isFiltered = filterCategory === categoryId;

  let badge = "走勢穩定";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `近 7 日「${label}」支出節奏平穩，撳點可對照每日金額`;
  let insightClass = "text-ink-soft";

  if (prior3 === 0 && recent3 > 0) {
    badge = "本週起步";
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = `近 3 日該類共 ${formatMoney(recent3, trip.targetCurrency)} · 剛開始有記錄`;
    insightClass = "text-jade";
  } else if (momentum > 0 && prior3 > 0) {
    const pct = Math.round((momentum / prior3) * 100);
    badge = pct >= 35 ? "升溫" : "略升";
    badgeClass = pct >= 35 ? "bg-coral/10 text-coral" : "bg-[#fff7ed] text-[#b45309]";
    insight =
      pct >= 35
        ? `近 3 日比再前 3 日多 ${formatMoney(momentum, trip.targetCurrency)}（+${pct}%）· 留意集中消費`
        : `近 3 日該類多咗 ${formatMoney(momentum, trip.targetCurrency)}`;
    insightClass = pct >= 35 ? "text-coral" : "text-[#b45309]";
  } else if (momentum < 0 && prior3 > 0) {
    const pct = Math.round((-momentum / prior3) * 100);
    badge = pct >= 25 ? "收油" : "略降";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `近 3 日比再前 3 日慳 ${formatMoney(-momentum, trip.targetCurrency)}${pct >= 10 ? `（-${pct}%）` : ""}`;
    insightClass = "text-jade-deep";
  }

  function onHeaderTap() {
    if (!canFilter) return;
    setFilterCategory(isFiltered ? "all" : categoryId);
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#f0fdf9]/25 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">主打分類 · 近 7 日走勢</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <button
        type="button"
        onClick={onHeaderTap}
        disabled={!canFilter}
        className={`mt-1.5 flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition active:scale-[0.99] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/30" : "hover:bg-shell/60"
        }`}
      >
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-sm font-black text-white"
          style={{ backgroundColor: color }}
          aria-hidden
        >
          {label.slice(0, 1)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-display text-base font-black text-ink">{label}</span>
          <span className="block text-[10px] font-semibold text-ink-faint">今日此類 · 7 日點陣可點選日期</span>
        </span>
      </button>
      <div className="mt-2">
        <Sparkline
          values={values}
          dateIds={dateIds}
          formatValue={(v) => formatMoney(v, trip.targetCurrency)}
          lastPointLabel="今日"
          lastAxisLabel="今"
          avgLabel="7 日"
        />
      </div>
      <p className={`mt-1 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {canFilter && (
        <p className="mt-1 text-center text-[10px] font-semibold text-jade">
          {isFiltered ? "已篩選此分類 · 再撳標題取消" : "撳分類標題篩選近 7 日相關支出"}
        </p>
      )}
    </div>
  );
}

function expenseLogTimestamp(entry) {
  const t = entry?.updatedAt ?? entry?.createdAt;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : null;
}

function formatRecencyZh(msAgo) {
  const ms = Math.max(0, msAgo);
  if (ms < 45_000) return "剛剛";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins} 分鐘前`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 24) return `${hours} 小時前`;
  const days = Math.floor(ms / 86_400_000);
  return `${days} 日前`;
}

function formatShortClock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function TodayLastEntryRecencyPanel({ trip, expenses, onFocusQuickAdd }) {
  const todayId = toDateId(new Date());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const withTs = expenses
      .map((e) => ({ entry: e, ts: expenseLogTimestamp(e), amount: Number(e.amount) || 0 }))
      .filter((row) => row.amount > 0 && row.ts != null);

    const todayRows = withTs.filter((row) => row.entry.date === todayId);
    const todayCount = expenses.filter((e) => e.date === todayId && (Number(e.amount) || 0) > 0).length;

    if (todayRows.length > 0) {
      const latest = todayRows.reduce((best, row) => (row.ts > best.ts ? row : best), todayRows[0]);
      return {
        scope: "today",
        entry: latest.entry,
        ts: latest.ts,
        todayCount,
        todayWithTs: todayRows.length,
      };
    }

    if (withTs.length === 0) return todayCount > 0 ? { scope: "today-no-ts", todayCount, todayWithTs: 0 } : null;

    const latest = withTs.reduce((best, row) => (row.ts > best.ts ? row : best), withTs[0]);
    return {
      scope: "trip",
      entry: latest.entry,
      ts: latest.ts,
      todayCount,
      todayWithTs: 0,
    };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-last-entry-recency")) return null;
  if (!stats) return null;

  if (stats.scope === "today-no-ts") {
    return (
      <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white to-shell/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">上次記帳 · 今日</p>
        <p className="mt-1 font-display text-lg font-black text-ink">今日有 {stats.todayCount} 筆</p>
        <p className="mt-1 text-center text-[11px] font-semibold text-ink-soft">舊記錄未有時間戳，新記帳會顯示「幾耐前」</p>
      </div>
    );
  }

  const { entry, ts, scope, todayCount } = stats;
  const msAgo = now - ts;
  const recency = formatRecencyZh(msAgo);
  const cat = EXPENSE_CATEGORIES.find((c) => c.id === entry.categoryId);
  const label = cat?.label || entry.categoryId || "開支";
  const color = cat?.color || "#64748b";

  let badge = recency;
  let badgeClass = "bg-jade-soft text-jade-deep";
  let insight = `於 ${formatShortClock(ts)} 記入 · 今日共 ${todayCount} 筆`;
  let insightClass = "text-ink-soft";

  if (scope === "trip") {
    badge = "今日未記";
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `最近一筆係 ${recency}（${entry.date === todayId ? "今日" : entry.date}）· 撳下面補記今日`;
    insightClass = "text-[#b45309]";
  } else if (msAgo >= 6 * 3_600_000) {
    badgeClass = "bg-coral/10 text-coral";
    insight = "超過 6 小時無新記帳 · 有漏記？撳一下快速補記";
    insightClass = "text-coral";
  } else if (msAgo >= 2 * 3_600_000) {
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = "已一陣無記帳 · 順手補返零碎支出";
    insightClass = "text-[#b45309]";
  } else if (msAgo < 15 * 60_000) {
    insight = "記帳節奏緊湊 · 繼續保持";
    insightClass = "text-jade";
  }

  const canQuickAdd = typeof onFocusQuickAdd === "function";

  const inner = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          {scope === "today" ? "上次記帳 · 今日" : "上次記帳 · 旅程"}
        </p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-base font-black text-white shadow-sm"
          style={{ backgroundColor: color }}
          aria-hidden
        >
          {label.slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-2xl font-black text-ink">{recency}</p>
          <p className="mt-0.5 text-sm font-semibold text-ink-soft">
            {formatMoney(Number(entry.amount) || 0, trip.targetCurrency)}
            <span className="text-ink-faint"> · {label}</span>
          </p>
          {entry.note && entry.note !== label && (
            <p className="mt-0.5 truncate text-[10px] font-medium text-ink-faint">{entry.note}</p>
          )}
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </>
  );

  if (!canQuickAdd) {
    return (
      <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#f0fdf9]/20 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        {inner}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onFocusQuickAdd()}
      className="w-full rounded-2xl border border-jade/20 bg-gradient-to-br from-white via-[#f0fdf9]/30 to-shell/30 px-3 py-2.5 text-left shadow-[var(--shadow-soft)] transition active:scale-[0.99]"
    >
      {inner}
      <p className="mt-1.5 text-center text-[10px] font-semibold text-jade">撳卡片開快速記帳</p>
    </button>
  );
}

export function TodayBiggestTripRankPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const amounts = expenses
      .map((e) => ({ id: e.id, amount: Number(e.amount) || 0, date: e.date, categoryId: e.categoryId, note: e.note }))
      .filter((e) => e.amount > 0);
    if (!amounts.length) return null;

    const todayEntries = amounts.filter((e) => e.date === todayId);
    if (!todayEntries.length) return null;

    const todayTopRow = todayEntries.reduce((best, e) => (e.amount > best.amount ? e : best), todayEntries[0]);
    const todayTopEntry = expenses.find((e) => e.id === todayTopRow.id) ?? todayTopRow;
    const sorted = [...amounts].sort((a, b) => b.amount - a.amount);
    const tripTop = sorted[0];
    const rank = sorted.findIndex((e) => e.id === todayTopRow.id) + 1;
    const totalEntries = sorted.length;
    const isRecord = rank === 1;
    const gapToRecord = !isRecord && tripTop ? Math.max(0, tripTop.amount - todayTopRow.amount) : 0;
    const second = sorted.length > 1 ? sorted[1] : null;
    const leadOverSecond = isRecord && second ? Math.max(0, todayTopRow.amount - second.amount) : 0;

    const cat = EXPENSE_CATEGORIES.find((c) => c.id === todayTopRow.categoryId);

    return {
      todayTop: todayTopRow,
      todayTopEntry,
      tripTop,
      rank,
      totalEntries,
      isRecord,
      gapToRecord,
      leadOverSecond,
      second,
      cat,
    };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-biggest-trip-rank")) return null;
  if (!stats) return null;

  const { todayTop, todayTopEntry, tripTop, rank, totalEntries, isRecord, gapToRecord, leadOverSecond, cat } = stats;

  const maxBar = Math.max(todayTop.amount, tripTop?.amount ?? 0, 1);
  const todayBar = Math.max(6, Math.round((todayTop.amount / maxBar) * 100));
  const recordBar = tripTop ? Math.max(6, Math.round((tripTop.amount / maxBar) * 100)) : 0;

  let headline = `全程第 ${rank} 大`;
  let headlineClass = "text-ink";
  if (isRecord && totalEntries >= 2) {
    headline = "旅程最高單筆 🏆";
    headlineClass = "text-[#b45309]";
  } else if (isRecord && totalEntries === 1) {
    headline = "首筆記帳";
    headlineClass = "text-jade-deep";
  } else if (rank <= 3 && totalEntries >= 5) {
    headlineClass = "text-coral";
  }

  let insight = `共 ${totalEntries} 筆支出 · 對照全程單筆大小`;
  let insightClass = "text-ink-soft";
  if (isRecord && leadOverSecond > 0 && totalEntries >= 2) {
    insight = `領先第二高 ${formatMoney(leadOverSecond, trip.targetCurrency)} · 留意大額`;
    insightClass = "text-[#b45309]";
  } else if (isRecord && totalEntries === 1) {
    insight = "繼續記帳就會同其他單筆排名對比";
    insightClass = "text-jade-deep";
  } else if (gapToRecord > 0 && tripTop) {
    const tripTopCat = EXPENSE_CATEGORIES.find((c) => c.id === tripTop.categoryId);
    insight = `距離紀錄（${formatShortDate(tripTop.date)} · ${tripTopCat?.label || "其他"}）仲差 ${formatMoney(gapToRecord, trip.targetCurrency)}`;
    insightClass = rank <= 3 ? "text-coral" : "text-ink-soft";
  } else if (second && rank === 2) {
    insight = `僅次於 ${formatMoney(tripTop.amount, trip.targetCurrency)} 嘅紀錄`;
    insightClass = "text-[#b45309]";
  }

  const meta = expenseMetaLine(todayTopEntry);

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isRecord && totalEntries >= 2
          ? "border-amber-300/40 bg-gradient-to-br from-[#fffbeb]/95 to-white"
          : rank <= 3 && totalEntries >= 5
            ? "border-coral/20 bg-gradient-to-br from-[#fff5f3]/90 to-white"
            : "border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/90"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日最大單 · 全程排名</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${isRecord ? "bg-amber-100 text-[#b45309]" : "bg-[#f1f5f4] text-ink-soft"}`}>
          {headline}
        </span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-base font-black text-white shadow-sm"
          style={{ backgroundColor: cat?.color || "#0d9488" }}
          aria-hidden
        >
          {(cat?.label || "?").slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className={`font-display text-2xl font-black leading-none ${headlineClass}`}>
            {formatMoney(todayTop.amount, trip.targetCurrency)}
          </p>
          <p className="mt-0.5 truncate text-sm font-semibold text-ink">
            {cat?.label || "其他"}
            {todayTop.note ? ` · ${todayTop.note}` : ""}
          </p>
          {meta && <p className="mt-0.5 truncate text-[10px] font-semibold text-ink-faint">{meta}</p>}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] font-semibold text-ink-faint">排名</p>
          <p className={`font-display text-xl font-black ${headlineClass}`}>
            {rank}
            <span className="text-sm font-bold text-ink-faint">/{totalEntries}</span>
          </p>
        </div>
      </div>
      {totalEntries >= 2 && (
        <div className="mt-2.5 space-y-1.5">
          {tripTop && !isRecord && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-[10px] font-semibold text-ink-faint">紀錄</span>
              <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                <div className="h-full rounded-full bg-coral/80" style={{ width: `${recordBar}%` }} />
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-[10px] font-semibold text-jade-deep">今日</span>
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full ${isRecord ? "bg-amber-500" : rank <= 3 ? "bg-coral/70" : "bg-jade/70"}`}
                style={{ width: `${todayBar}%` }}
              />
            </div>
          </div>
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function WeekToDateTodaySharePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const week = weekBounds(0);
    const cap = todayId < week.end ? todayId : week.end;
    const startTrip = trip.startDate;
    const endTrip = trip.endDate;

    const days = [];
    let cursor = week.start;
    while (cursor <= cap) {
      if (startTrip && cursor < startTrip) {
        cursor = shiftDateId(cursor, 1);
        continue;
      }
      if (endTrip && cursor > endTrip) break;
      days.push({
        dateId: cursor,
        total: sumByDate(expenses, cursor),
        isToday: cursor === todayId,
      });
      cursor = shiftDateId(cursor, 1);
    }

    const weekSum = days.reduce((s, d) => s + d.total, 0);
    const todaySum = sumByDate(expenses, todayId);
    const loggedDays = days.filter((d) => d.total > 0).length;
    const todayInWeek = days.some((d) => d.dateId === todayId);
    const maxDay = days.reduce((best, d) => (d.total > (best?.total ?? 0) ? d : best), null);

    const todayShare = weekSum > 0 && todaySum > 0 ? (todaySum / weekSum) * 100 : 0;
    const avgOnLogged = loggedDays > 0 ? weekSum / loggedDays : 0;

    return {
      days,
      weekSum,
      todaySum,
      loggedDays,
      todayInWeek,
      todayShare,
      avgOnLogged,
      maxDay,
      week,
    };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("week-to-date-today-share")) return null;
  if (!stats.days.length) return null;
  if (stats.weekSum <= 0 && stats.todaySum <= 0) return null;

  const { days, weekSum, todaySum, loggedDays, todayInWeek, todayShare, avgOnLogged, maxDay, week } = stats;
  const maxBar = Math.max(...days.map((d) => d.total), 1);

  let headline = formatMoney(weekSum, trip.targetCurrency);
  let headlineClass = "text-ink";
  let badge = `週一至今 · ${formatWeekRange({ ...week, end: todayId < week.end ? todayId : week.end })}`;

  let insight = `${loggedDays} 日有記帳 · 掌握本週節奏`;
  let insightClass = "text-ink-soft";

  if (!todayInWeek) {
    insight = "今日唔喺本週統計範圍內";
    insightClass = "text-ink-faint";
  } else if (todaySum === 0 && weekSum > 0) {
    insight = `本週已使 ${formatMoney(weekSum, trip.targetCurrency)} · 今日未記帳`;
    headlineClass = "text-jade-deep";
  } else if (todayShare >= 55 && loggedDays >= 2) {
    headlineClass = "text-[#b45309]";
    insight = `今日佔本週 ${Math.round(todayShare)}% · 消費集中喺今日`;
    insightClass = "text-[#b45309]";
  } else if (todayShare >= 40) {
    insight = `今日佔本週 ${Math.round(todayShare)}% · 留意週內節奏`;
    insightClass = "text-coral";
  } else if (avgOnLogged > 0 && todaySum > avgOnLogged * 1.25) {
    insight = `高過本週日均 ${formatMoney(todaySum - avgOnLogged, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (avgOnLogged > 0 && todaySum > 0 && todaySum <= avgOnLogged * 0.75) {
    insight = `低過本週日均 · 收油日`;
    insightClass = "text-jade-deep";
  } else if (todaySum > 0) {
    insight = `今日佔本週 ${Math.round(todayShare)}%${maxDay && maxDay.dateId === todayId && loggedDays >= 2 ? " · 本週最高日" : ""}`;
    insightClass = "text-ink-soft";
  }

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        todayShare >= 55 && todaySum > 0
          ? "border-coral/25 bg-gradient-to-br from-[#fff5f3]/90 to-white"
          : "border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/85"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">本週累計 · 今日佔比</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className={`font-display text-2xl font-black leading-none ${headlineClass}`}>{headline}</p>
          <p className="mt-1 text-sm font-semibold text-ink-soft">本週累計（週一至今）</p>
        </div>
        {todaySum > 0 && weekSum > 0 && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">今日佔比</p>
            <p className={`font-display text-xl font-black ${todayShare >= 40 ? "text-coral" : "text-jade-deep"}`}>
              {Math.round(todayShare)}%
            </p>
            <p className="text-[10px] font-semibold text-ink-faint">{formatMoney(todaySum, trip.targetCurrency)}</p>
          </div>
        )}
      </div>
      {days.length >= 2 && weekSum > 0 && (
        <div className="mt-2.5 flex items-end gap-1">
          {days.map((d) => {
            const h = Math.max(4, Math.round((d.total / maxBar) * 100));
            const label = weekdayLabel(d.dateId).replace("週", "");
            return (
              <div key={d.dateId} className="flex min-w-0 flex-1 flex-col items-center gap-0.5">
                <div className="flex h-12 w-full items-end justify-center">
                  <div
                    title={`${formatShortDate(d.dateId)} · ${formatMoney(d.total, trip.targetCurrency)}`}
                    className={`w-full max-w-[28px] rounded-t-md transition-all ${
                      d.isToday
                        ? todayShare >= 40
                          ? "bg-coral/80"
                          : "bg-jade/80"
                        : d.total > 0
                          ? "bg-ink-faint/30"
                          : "bg-[#efe9e0]"
                    }`}
                    style={{ height: `${h}%` }}
                  />
                </div>
                <span
                  className={`text-[9px] font-bold ${d.isToday ? "text-jade-deep" : "text-ink-faint"}`}
                >
                  {d.isToday ? "今" : label}
                </span>
              </div>
            );
          })}
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

function sumSpendingInTripRange(expenses, trip, startId, endId) {
  if (!startId || !endId || startId > endId) return 0;
  const startTrip = trip.startDate;
  const endTrip = trip.endDate;
  let sum = 0;
  let cursor = startId;
  while (cursor <= endId) {
    if (startTrip && cursor < startTrip) {
      cursor = shiftDateId(cursor, 1);
      continue;
    }
    if (endTrip && cursor > endTrip) break;
    sum += sumByDate(expenses, cursor);
    cursor = shiftDateId(cursor, 1);
  }
  return sum;
}

function countCalendarDaysInclusive(startId, endId) {
  if (!startId || !endId || startId > endId) return 0;
  let n = 0;
  let cursor = startId;
  while (cursor <= endId) {
    n += 1;
    if (cursor === endId) break;
    cursor = shiftDateId(cursor, 1);
  }
  return n;
}

export function WeekToDateSameSpanComparePanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const thisWeek = weekBounds(0);
    const lastWeek = weekBounds(1);
    const thisEnd = todayId < thisWeek.end ? todayId : thisWeek.end;

    let dayOffset = 0;
    let cursor = thisWeek.start;
    while (cursor <= thisEnd) {
      dayOffset += 1;
      if (cursor === thisEnd) break;
      cursor = shiftDateId(cursor, 1);
    }

    let lastEnd = shiftDateId(lastWeek.start, dayOffset - 1);
    if (lastEnd > lastWeek.end) lastEnd = lastWeek.end;

    const thisSum = sumSpendingInTripRange(expenses, trip, thisWeek.start, thisEnd);
    const lastSum = sumSpendingInTripRange(expenses, trip, lastWeek.start, lastEnd);
    const delta = thisSum - lastSum;
    const pctChange = lastSum > 0 ? Math.round((delta / lastSum) * 100) : null;
    const spanDays = countCalendarDaysInclusive(thisWeek.start, thisEnd);

    const wdToday = weekdayLabel(todayId);

    return {
      thisWeek,
      lastWeek,
      thisEnd,
      lastEnd,
      thisSum,
      lastSum,
      delta,
      pctChange,
      spanDays,
      wdToday,
    };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("week-to-date-same-span-compare")) return null;
  if (stats.thisSum <= 0 && stats.lastSum <= 0) return null;

  const { thisWeek, lastWeek, thisEnd, lastEnd, thisSum, lastSum, delta, pctChange, spanDays, wdToday } = stats;
  const max = Math.max(thisSum, lastSum, 1);
  const thisBar = Math.max(8, Math.round((thisSum / max) * 100));
  const lastBar = Math.max(8, Math.round((lastSum / max) * 100));

  let insight = `週一至今共 ${spanDays} 日 · 同進度對比上週`;
  let insightClass = "text-ink-soft";
  if (lastSum === 0 && thisSum > 0) {
    insight = "上週同段未有記帳，本週係新起點";
    insightClass = "text-jade-deep";
  } else if (delta > 0) {
    insight =
      pctChange !== null && pctChange >= 25
        ? `比上週同段多 ${formatMoney(delta, trip.targetCurrency)} · 消費升溫`
        : `比上週同段多 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = pctChange !== null && pctChange >= 25 ? "text-[#b45309]" : "text-coral";
  } else if (delta < 0) {
    insight =
      pctChange !== null && pctChange <= -25
        ? `比上週同段慳 ${formatMoney(Math.abs(delta), trip.targetCurrency)} · 收油做得好`
        : `比上週同段慳 ${formatMoney(Math.abs(delta), trip.targetCurrency)}`;
    insightClass = "text-jade-deep";
  } else if (thisSum > 0) {
    insight = "兩段同進度使費持平";
    insightClass = "text-ink-soft";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/85 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">本週至今 vs 上週同段</p>
          <p className="mt-0.5 text-[11px] text-ink-faint">
            本週 {formatWeekRange({ ...thisWeek, end: thisEnd })} · 上週至週{wdToday.replace("週", "")}
          </p>
        </div>
        {delta !== 0 && (thisSum > 0 || lastSum > 0) && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
              delta > 0 ? "bg-coral/15 text-coral" : "bg-jade-soft text-jade-deep"
            }`}
          >
            {delta > 0 ? "↑" : "↓"}{" "}
            {pctChange !== null ? `${Math.abs(pctChange)}%` : formatMoney(Math.abs(delta), trip.targetCurrency)}
          </span>
        )}
      </div>

      <div className="mt-2.5 space-y-2">
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-jade-deep">本週至今</p>
            <p className="font-display text-sm font-bold text-ink">{formatMoney(thisSum, trip.targetCurrency)}</p>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399]" style={{ width: `${thisBar}%` }} />
          </div>
        </div>
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold text-ink-soft">
              上週同段
              <span className="ml-1 text-[10px] font-normal text-ink-faint">
                （{formatShortDate(lastWeek.start)}–{formatShortDate(lastEnd)}）
              </span>
            </p>
            <p className="font-display text-sm font-bold text-ink-faint">{formatMoney(lastSum, trip.targetCurrency)}</p>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-[#94a3b8]" style={{ width: `${lastBar}%` }} />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

function expenseInTripOnDate(trip, dateId) {
  if (trip.startDate && dateId < trip.startDate) return false;
  if (trip.endDate && dateId > trip.endDate) return false;
  return true;
}

export function CategoryWeekMomentumPanel({ trip, expenses, filterCategory, setFilterCategory }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const thisWeek = weekBounds(0);
    const lastWeek = weekBounds(1);
    const thisEnd = todayId < thisWeek.end ? todayId : thisWeek.end;

    let dayOffset = 0;
    let cursor = thisWeek.start;
    while (cursor <= thisEnd) {
      dayOffset += 1;
      if (cursor === thisEnd) break;
      cursor = shiftDateId(cursor, 1);
    }

    let lastEnd = shiftDateId(lastWeek.start, dayOffset - 1);
    if (lastEnd > lastWeek.end) lastEnd = lastWeek.end;

    const thisMap = {};
    const lastMap = {};
    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      const cat = e.categoryId;
      const date = e.date;
      if (!cat || !date || amt <= 0) return;
      if (!expenseInTripOnDate(trip, date)) return;
      if (inRange(date, thisWeek.start, thisEnd)) {
        thisMap[cat] = (thisMap[cat] || 0) + amt;
      }
      if (inRange(date, lastWeek.start, lastEnd)) {
        lastMap[cat] = (lastMap[cat] || 0) + amt;
      }
    });

    const ids = new Set([...Object.keys(thisMap), ...Object.keys(lastMap)]);
    const rows = [...ids]
      .map((id) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const thisSum = thisMap[id] || 0;
        const lastSum = lastMap[id] || 0;
        const delta = thisSum - lastSum;
        const pctChange = lastSum > 0 ? Math.round((delta / lastSum) * 100) : thisSum > 0 ? null : 0;
        return {
          id,
          label: meta?.label || id,
          color: meta?.color || "#64748b",
          thisSum,
          lastSum,
          delta,
          pctChange,
        };
      })
      .filter((r) => r.thisSum > 0 || r.lastSum > 0)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

    const topRiser = rows.filter((r) => r.delta > 0).sort((a, b) => b.delta - a.delta)[0] ?? null;
    const topFaller = rows.filter((r) => r.delta < 0).sort((a, b) => a.delta - b.delta)[0] ?? null;

    return {
      thisWeek,
      lastWeek,
      thisEnd,
      lastEnd,
      rows: rows.slice(0, 5),
      topRiser,
      topFaller,
      wdToday: weekdayLabel(todayId),
      hasLastWeek: rows.some((r) => r.lastSum > 0),
    };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("category-week-momentum")) return null;
  if (!stats.rows.length) return null;

  const { thisWeek, lastWeek, thisEnd, lastEnd, rows, topRiser, topFaller, wdToday, hasLastWeek } = stats;
  const maxBar = Math.max(...rows.flatMap((r) => [r.thisSum, r.lastSum]), 1);
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";

  let insight = "對比本週至今同上週同段 · 掌握分類節奏";
  let insightClass = "text-ink-soft";
  if (!hasLastWeek && rows.some((r) => r.thisSum > 0)) {
    insight = "上週同段未有記帳，本週分類係新起點";
    insightClass = "text-jade-deep";
  } else if (topRiser && topFaller) {
    insight = `升溫：${topRiser.label} · 收油：${topFaller.label}`;
    insightClass = "text-ink-soft";
  } else if (topRiser) {
    insight = `${topRiser.label} 比上週同段多 ${formatMoney(topRiser.delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (topFaller) {
    insight = `${topFaller.label} 比上週同段慳 ${formatMoney(Math.abs(topFaller.delta), trip.targetCurrency)}`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f8faf9]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">分類週環比動能</p>
          <p className="mt-0.5 text-[11px] text-ink-faint">
            本週 {formatWeekRange({ ...thisWeek, end: thisEnd })} · 上週至週{wdToday.replace("週", "")}
          </p>
        </div>
        {(topRiser || topFaller) && hasLastWeek && (
          <div className="flex flex-wrap gap-1">
            {topRiser && (
              <span className="rounded-full bg-coral/12 px-2 py-0.5 text-[10px] font-bold text-coral">
                ↑ {topRiser.label}
              </span>
            )}
            {topFaller && (
              <span className="rounded-full bg-jade-soft px-2 py-0.5 text-[10px] font-bold text-jade-deep">
                ↓ {topFaller.label}
              </span>
            )}
          </div>
        )}
      </div>
      <ul className="space-y-2.5">
        {rows.map((r) => {
          const thisW = Math.max(4, Math.round((r.thisSum / maxBar) * 100));
          const lastW = Math.max(4, Math.round((r.lastSum / maxBar) * 100));
          const isActive = filterCategory === r.id;
          let deltaLabel = "—";
          let deltaClass = "text-ink-faint";
          if (r.delta > 0) {
            deltaLabel =
              r.pctChange !== null && r.pctChange >= 20
                ? `+${r.pctChange}%`
                : `+${formatMoney(r.delta, trip.targetCurrency)}`;
            deltaClass = "text-coral";
          } else if (r.delta < 0) {
            deltaLabel =
              r.pctChange !== null && r.pctChange <= -20
                ? `${r.pctChange}%`
                : formatMoney(r.delta, trip.targetCurrency);
            deltaClass = "text-jade-deep";
          } else if (r.thisSum > 0 && r.lastSum > 0) {
            deltaLabel = "持平";
          } else if (r.thisSum > 0 && r.lastSum === 0) {
            deltaLabel = "本週新";
            deltaClass = "text-jade-deep";
          }

          const RowTag = canFilter ? "button" : "li";
          const rowProps = canFilter
            ? {
                type: "button",
                onClick: () => setFilterCategory(isActive ? "all" : r.id),
                className: `w-full rounded-xl text-left transition-colors ${
                  isActive ? "bg-jade/10 ring-1 ring-jade/30" : "hover:bg-white/80"
                }`,
              }
            : {};

          return (
            <li key={r.id} className="list-none">
              <RowTag {...rowProps}>
                <div className={`${canFilter ? "px-1 py-1" : ""}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-xs font-bold text-ink">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: r.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{r.label}</span>
                      {isActive && (
                        <span className="shrink-0 text-[9px] font-bold text-jade-deep">已篩選</span>
                      )}
                    </span>
                    <span className={`shrink-0 text-[11px] font-bold ${deltaClass}`}>{deltaLabel}</span>
                  </div>
                  <div className="mt-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="w-12 shrink-0 text-[9px] font-semibold text-jade-deep">本週</span>
                      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399]"
                          style={{ width: `${thisW}%` }}
                        />
                      </div>
                      <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-soft">
                        {r.thisSum > 0 ? formatMoney(r.thisSum, trip.targetCurrency) : "—"}
                      </span>
                    </div>
                    {hasLastWeek && (
                      <div className="flex items-center gap-2">
                        <span className="w-12 shrink-0 text-[9px] font-semibold text-ink-faint">上週段</span>
                        <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                          <div className="h-full rounded-full bg-[#cbd5e1]" style={{ width: `${lastW}%` }} />
                        </div>
                        <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-faint">
                          {r.lastSum > 0 ? formatMoney(r.lastSum, trip.targetCurrency) : "—"}
                        </span>
                      </div>
                    )}
                  </div>
                  {canFilter && (
                    <p className="mt-0.5 text-[9px] font-semibold text-ink-faint">撳一下篩選該分類</p>
                  )}
                </div>
              </RowTag>
            </li>
          );
        })}
      </ul>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {hasLastWeek && (
        <p className="mt-0.5 text-center text-[9px] text-ink-faint">
          上週段 {formatShortDate(lastWeek.start)}–{formatShortDate(lastEnd)}
        </p>
      )}
    </div>
  );
}

export function WeekLoggingGoalPanel({ trip, expenses, onPickGapDate }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const week = weekBounds(0);
    let start = week.start;
    let end = todayId < week.end ? todayId : week.end;
    if (trip.startDate && start < trip.startDate) start = trip.startDate;
    if (trip.endDate && end > trip.endDate) end = trip.endDate;
    if (start > end) return { days: [], loggedCount: 0, total: 0, remaining: 0, week };

    const loggedDates = new Set(expenses.map((e) => e.date).filter(Boolean));
    const days = [];
    let cursor = start;
    while (cursor <= end) {
      const logged = loggedDates.has(cursor);
      const inTrip = expenseInTripOnDate(trip, cursor);
      days.push({
        dateId: cursor,
        logged: logged && inTrip,
        isToday: cursor === todayId,
        future: false,
      });
      if (cursor === end) break;
      cursor = shiftDateId(cursor, 1);
    }

    const loggedCount = days.filter((d) => d.logged).length;
    const total = days.length;
    const remaining = total - loggedCount;

    return { days, loggedCount, total, remaining, week };
  }, [expenses, trip, todayId]);

  if (!isFeatureEnabled("week-logging-goal")) return null;
  if (!stats.days.length) return null;

  const { days, loggedCount, total, remaining, week } = stats;
  const pct = total > 0 ? Math.round((loggedCount / total) * 100) : 0;
  const canPick = typeof onPickGapDate === "function";

  let insight = "記一筆就亮起今日";
  let insightClass = "text-ink-soft";
  if (loggedCount >= total && total > 0) {
    insight = "本週至今日日有記帳，帳目完整 🎉";
    insightClass = "text-jade-deep";
  } else if (remaining === 1) {
    insight = "仲差 1 日就滿本週至今，補返就完美";
    insightClass = "text-jade-deep";
  } else if (remaining > 0 && loggedCount > 0) {
    insight = `再有 ${remaining} 日未記 · 撳漏記日子可快速補帳`;
    insightClass = "text-ink-soft";
  } else if (loggedCount === 0) {
    insight = "本週未開始記帳 · 今日記第一筆";
    insightClass = "text-[#b45309]";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f8faf9]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">本週記帳目標</p>
          <p className="mt-0.5 text-[11px] text-ink-faint">
            週一至今 · {formatWeekRange({ ...week, end: days[days.length - 1]?.dateId || week.end })}
          </p>
        </div>
        <span className="rounded-full bg-jade-soft px-2.5 py-0.5 text-[10px] font-bold text-jade-deep">
          {loggedCount}/{total} 日 · {pct}%
        </span>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className="h-full rounded-full bg-gradient-to-r from-jade/70 to-jade transition-all duration-500"
          style={{ width: `${Math.max(pct, loggedCount > 0 ? 6 : 0)}%` }}
        />
      </div>
      <div className="mt-2.5 flex justify-between gap-0.5">
        {days.map((d) => {
          const missed = !d.logged && !d.isToday;
          const Tag = missed && canPick ? "button" : "div";
          return (
            <Tag
              key={d.dateId}
              type={missed && canPick ? "button" : undefined}
              onClick={missed && canPick ? () => onPickGapDate(d.dateId) : undefined}
              className={`flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-lg p-0.5 ${
                missed && canPick ? "active:scale-95" : ""
              }`}
            >
              <span
                className={`flex h-8 w-full max-w-[2.25rem] items-center justify-center rounded-full border-2 text-[10px] font-black transition-all ${
                  d.logged
                    ? d.isToday
                      ? "border-jade bg-jade text-white shadow-[0_2px_6px_rgba(45,125,108,0.35)]"
                      : "border-jade/40 bg-jade-soft text-jade-deep"
                    : d.isToday
                      ? "border-dashed border-jade/50 bg-white text-ink-faint"
                      : missed && canPick
                        ? "border-amber-300/60 bg-amber-50 text-amber-800"
                        : "border-transparent bg-[#efe9e0] text-ink-faint"
                }`}
                title={`${formatShortDate(d.dateId)}${d.logged ? " · 有記" : d.isToday ? " · 今日未記" : " · 未記"}`}
              >
                {d.logged ? "✓" : d.isToday ? "今" : "·"}
              </span>
              <span className={`text-[8px] font-semibold ${d.isToday ? "text-jade-deep" : "text-ink-faint"}`}>
                週{weekdayLabel(d.dateId)}
              </span>
            </Tag>
          );
        })}
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function RemainingBudgetCountdownPanel({
  trip,
  budget = 0,
  remaining = 0,
  remainingDays = 1,
  pace = 0,
  totalSpent = 0,
}) {
  if (!isFeatureEnabled("remaining-budget-countdown") || budget <= 0) return null;

  const remainingPct = Math.max(0, Math.min(100, (remaining / budget) * 100));
  const usedPct = 100 - remainingPct;
  const hasPace = pace > 0 && totalSpent > 0;
  const runwayDays = hasPace && remaining > 0 ? remaining / pace : remaining > 0 ? remainingDays : 0;
  const runwayRatio = remainingDays > 0 && runwayDays > 0 ? runwayDays / remainingDays : 0;
  const segmentCount = Math.min(remainingDays, 14);
  const filledSegments =
    remaining <= 0 ? 0 : hasPace ? Math.min(segmentCount, Math.max(0, Math.ceil(runwayDays))) : segmentCount;

  let tier;
  if (remaining <= 0) {
    tier = {
      badge: "已超預算",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-coral to-[#dc2626]",
      insight: `已超 ${formatMoney(-remaining, trip.targetCurrency)} · 今日起要收油`,
      insightClass: "text-coral",
    };
  } else if (!hasPace) {
    tier = {
      badge: "待記帳",
      badgeClass: "bg-shell text-ink-soft",
      barClass: "bg-gradient-to-r from-jade/60 to-jade",
      insight: `仲有 ${formatMoney(remaining, trip.targetCurrency)} · 記幾筆後會估算可撐幾日`,
      insightClass: "text-ink-soft",
    };
  } else if (runwayRatio < 0.65) {
    tier = {
      badge: "快用盡",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-[#f97316] to-coral",
      insight: `照而家節奏只夠 ${formatRunwayDays(runwayDays)} 日 · 旅程仲剩 ${remainingDays} 日`,
      insightClass: "text-coral",
    };
  } else if (runwayRatio < 0.9) {
    tier = {
      badge: "偏緊",
      badgeClass: "bg-[#fef3c7] text-[#b45309]",
      barClass: "bg-gradient-to-r from-[#f59e0b] to-jade",
      insight: `可撐約 ${formatRunwayDays(runwayDays)} 日 · 略少於剩 ${remainingDays} 日，留意節奏`,
      insightClass: "text-[#b45309]",
    };
  } else if (runwayRatio >= 1.2) {
    tier = {
      badge: "充裕",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-[#34d399] to-jade",
      insight: `可撐約 ${formatRunwayDays(runwayDays)} 日 · 比旅程剩餘日多，節奏健康`,
      insightClass: "text-jade-deep",
    };
  } else {
    tier = {
      badge: "剛剛好",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-jade to-[#34d399]",
      insight: `可撐約 ${formatRunwayDays(runwayDays)} 日 · 同剩 ${remainingDays} 日旅程大致吻合`,
      insightClass: "text-jade",
    };
  }

  return (
    <div className="rounded-2xl border border-jade/12 bg-gradient-to-br from-white to-jade-soft/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">剩餘預算倒數</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tier.badgeClass}`}>{tier.badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold text-ink-faint">仲剩</p>
          <p className={`font-display text-2xl font-black leading-none ${remaining <= 0 ? "text-coral" : "text-jade-deep"}`}>
            {formatMoney(Math.max(0, remaining), trip.targetCurrency)}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">佔總預算 {remainingPct.toFixed(0)}%</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] font-semibold text-ink-faint">依而家節奏</p>
          <p className="font-display text-2xl font-black leading-none text-ink">
            {remaining <= 0 ? "0" : !hasPace ? "—" : formatRunwayDays(runwayDays)}
            <span className="ml-0.5 text-sm font-bold text-ink-faint">日</span>
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">旅程剩 {remainingDays} 日</p>
        </div>
      </div>
      <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
        <div className={`h-full rounded-full transition-all duration-700 ${tier.barClass}`} style={{ width: `${remainingPct}%` }} />
      </div>
      {segmentCount > 0 && (
        <div className="mt-2 flex items-center gap-0.5" aria-hidden="true">
          {Array.from({ length: segmentCount }, (_, i) => {
            const isFilled = i < filledSegments;
            const isCritical = remaining <= 0 || (hasPace && runwayRatio < 0.65);
            return (
              <div
                key={i}
                className={`h-1.5 min-w-0 flex-1 rounded-full ${
                  isFilled
                    ? isCritical
                      ? "bg-coral/75"
                      : runwayRatio < 0.9
                        ? "bg-[#f59e0b]/70"
                        : "bg-jade/65"
                    : "bg-[#efe9e0]"
                }`}
              />
            );
          })}
        </div>
      )}
      <p className="mt-1 text-center text-[9px] font-semibold text-ink-faint">
        每格 ≈ 1 日 · 已用 {usedPct.toFixed(0)}% 預算
      </p>
      <p className={`mt-1.5 text-center text-[11px] font-semibold ${tier.insightClass}`}>{tier.insight}</p>
    </div>
  );
}

export function TodayPaceProjectionPanel({ trip, expenses, budget }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const startDate = trip.startDate;
    const endDate = trip.endDate || todayId;
    if (!startDate || todayId < startDate || todayId > endDate) return null;

    const remainingTripDays = daysInclusive(todayId, endDate);
    const todaySum = sumByDate(expenses, todayId);
    if (todaySum <= 0) return null;

    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const projectedTotal = totalSpent + todaySum * Math.max(0, remainingTripDays - 1);
    const vsBudget = budget - projectedTotal;
    const pctOfBudget = budget > 0 ? (projectedTotal / budget) * 100 : 0;

    return { todaySum, remainingTripDays, projectedTotal, vsBudget, pctOfBudget, totalSpent };
  }, [expenses, trip, todayId, budget]);

  if (!isFeatureEnabled("today-pace-projection")) return null;
  if (budget <= 0 || !stats) return null;

  const { todaySum, remainingTripDays, projectedTotal, vsBudget, pctOfBudget } = stats;

  let insight = "照今日節奏，旅程結束時應該喺預算內";
  let insightClass = "text-jade-deep";
  if (vsBudget < 0) {
    insight =
      remainingTripDays <= 1
        ? `今日已超預算 ${formatMoney(-vsBudget, trip.targetCurrency)}`
        : `若餘下 ${remainingTripDays} 日都跟今日，會超預算 ${formatMoney(-vsBudget, trip.targetCurrency)}`;
    insightClass = "text-coral";
  } else if (pctOfBudget >= 95) {
    insight = `預估會用晒 ${Math.round(pctOfBudget)}% 預算，尾段要收油`;
    insightClass = "text-[#b45309]";
  } else if (vsBudget > 0 && pctOfBudget < 85) {
    insight = `預估仲剩 ${formatMoney(vsBudget, trip.targetCurrency)} 緩衝，節奏健康`;
    insightClass = "text-jade";
  }

  const barPct = Math.min(100, Math.max(0, pctOfBudget));

  return (
    <div className="rounded-2xl border border-amber-200/60 bg-gradient-to-br from-[#fffbeb]/90 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日節奏延續預估</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-amber-800">
          餘 {remainingTripDays} 日 × {formatMoney(todaySum, trip.targetCurrency)}
        </span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">預估旅程總使費</p>
          <p className="font-display text-2xl font-black text-ink">{formatMoney(projectedTotal, trip.targetCurrency)}</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
            預算 {formatMoney(budget, trip.targetCurrency)}
          </p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">{vsBudget >= 0 ? "預估結餘" : "預估超支"}</p>
          <p className={`font-display text-xl font-black ${vsBudget >= 0 ? "text-jade-deep" : "text-coral"}`}>
            {formatMoney(Math.abs(vsBudget), trip.targetCurrency)}
          </p>
        </div>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className={`h-full rounded-full transition-all ${pctOfBudget >= 100 ? "bg-coral" : pctOfBudget >= 90 ? "bg-[#f59e0b]" : "bg-jade"}`}
          style={{ width: `${barPct}%` }}
        />
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function MedianPaceForecastPanel({ trip, expenses, budget }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const startDate = trip.startDate;
    const endDate = trip.endDate || todayId;
    if (!startDate || budget <= 0) return null;
    if (todayId < startDate || todayId > endDate) return null;

    const elapsed = elapsedTripDateIds(trip);
    const pastDays = elapsed.filter((d) => d < todayId);
    const dailyPast = pastDays.map((d) => sumByDate(expenses, d));
    const withSpend = dailyPast.filter((v) => v > 0);

    let medianDaily = 0;
    let basis = "median";
    if (withSpend.length >= 2) {
      medianDaily = median(withSpend);
    } else if (withSpend.length === 1) {
      medianDaily = withSpend[0];
      basis = "single";
    } else if (pastDays.length > 0) {
      const totalPast = dailyPast.reduce((a, b) => a + b, 0);
      medianDaily = totalPast / Math.max(1, pastDays.length);
      basis = "avg";
    } else {
      medianDaily = sumByDate(expenses, todayId);
      basis = "today";
    }

    if (medianDaily <= 0) return null;

    const remainingTripDays = daysInclusive(todayId, endDate);
    const daysAfterToday = Math.max(0, remainingTripDays - 1);
    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const projectedTotal = totalSpent + medianDaily * daysAfterToday;
    const vsBudget = budget - projectedTotal;
    const pctOfBudget = budget > 0 ? (projectedTotal / budget) * 100 : 0;

    const todaySum = sumByDate(expenses, todayId);
    let todayProjected = null;
    let paceDelta = null;
    if (todaySum > 0 && daysAfterToday > 0) {
      todayProjected = totalSpent + todaySum * daysAfterToday;
      paceDelta = todayProjected - projectedTotal;
    }

    return {
      medianDaily,
      daysAfterToday,
      projectedTotal,
      vsBudget,
      pctOfBudget,
      todaySum,
      todayProjected,
      paceDelta,
      sampleDays: withSpend.length >= 2 ? withSpend.length : pastDays.length,
      basis,
      remainingTripDays,
    };
  }, [expenses, trip, todayId, budget]);

  if (!isFeatureEnabled("median-pace-forecast")) return null;
  if (!stats) return null;

  const {
    medianDaily,
    daysAfterToday,
    projectedTotal,
    vsBudget,
    pctOfBudget,
    todaySum,
    paceDelta,
    sampleDays,
    basis,
    remainingTripDays,
  } = stats;

  let insight = `跟典型一日節奏，旅程結束應該喺預算內`;
  let insightClass = "text-jade-deep";
  if (vsBudget < 0) {
    insight =
      daysAfterToday <= 0
        ? `已超預算 ${formatMoney(-vsBudget, trip.targetCurrency)}`
        : `若餘下 ${daysAfterToday} 日都跟中位節奏，仍會超預算 ${formatMoney(-vsBudget, trip.targetCurrency)}`;
    insightClass = "text-coral";
  } else if (pctOfBudget >= 95) {
    insight = `預估會用晒 ${Math.round(pctOfBudget)}% 預算，尾段要收油`;
    insightClass = "text-[#b45309]";
  } else if (vsBudget > 0) {
    insight = `預估仲剩 ${formatMoney(vsBudget, trip.targetCurrency)} 緩衝 · 節奏穩定`;
    insightClass = "text-jade";
  }

  if (paceDelta != null && Math.abs(paceDelta) > medianDaily * 0.35) {
    if (paceDelta > 0) {
      insight = `${insight} · 若跟今日節奏會多使 ${formatMoney(paceDelta, trip.targetCurrency)}`;
      insightClass = paceDelta > medianDaily ? "text-coral" : insightClass;
    } else {
      insight = `${insight} · 今日偏高，中位節奏比跟今日慳 ${formatMoney(-paceDelta, trip.targetCurrency)}`;
    }
  }

  const basisLabel =
    basis === "median"
      ? `${sampleDays} 日中位`
      : basis === "avg"
        ? "已過日均"
        : basis === "single"
          ? "僅 1 日樣本"
          : "今日參考";

  const barPct = Math.min(100, Math.max(0, pctOfBudget));

  return (
    <div className="rounded-2xl border border-sky-200/60 bg-gradient-to-br from-[#f0f9ff]/90 to-white px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">中位節奏預估</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-sky-800">
          餘 {remainingTripDays > 1 ? daysAfterToday : 0} 日 × {formatMoney(medianDaily, trip.targetCurrency)}
        </span>
      </div>
      <p className="mt-0.5 text-center text-[9px] font-semibold text-ink-faint">基準：{basisLabel}典型一日</p>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">預估旅程總使費</p>
          <p className="font-display text-2xl font-black text-ink">{formatMoney(projectedTotal, trip.targetCurrency)}</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">預算 {formatMoney(budget, trip.targetCurrency)}</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">{vsBudget >= 0 ? "預估結餘" : "預估超支"}</p>
          <p className={`font-display text-xl font-black ${vsBudget >= 0 ? "text-jade-deep" : "text-coral"}`}>
            {formatMoney(Math.abs(vsBudget), trip.targetCurrency)}
          </p>
          {todaySum > 0 && daysAfterToday > 0 && (
            <p className="mt-0.5 text-[9px] font-semibold text-ink-faint">
              今日 {formatMoney(todaySum, trip.targetCurrency)}/日
            </p>
          )}
        </div>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className={`h-full rounded-full transition-all ${pctOfBudget >= 100 ? "bg-coral" : pctOfBudget >= 90 ? "bg-[#f59e0b]" : "bg-sky-500"}`}
          style={{ width: `${barPct}%` }}
        />
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayCategoryChips({ trip, expenses, filterCategory, setFilterCategory }) {
  const todayId = toDateId(new Date());

  const chips = useMemo(() => {
    const map = {};
    expenses
      .filter((e) => e.date === todayId)
      .forEach((e) => {
        map[e.categoryId] = (map[e.categoryId] || 0) + (Number(e.amount) || 0);
      });
    return EXPENSE_CATEGORIES.filter((c) => map[c.id] > 0)
      .map((c) => ({ ...c, value: map[c.id] }))
      .sort((a, b) => b.value - a.value);
  }, [expenses, todayId]);

  const todayTotal = useMemo(
    () => expenses.filter((e) => e.date === todayId).reduce((s, e) => s + (Number(e.amount) || 0), 0),
    [expenses, todayId],
  );

  if (!isFeatureEnabled("today-category-chips") || !chips.length) return null;

  const activeIsToday = filterCategory === "all" || chips.some((c) => c.id === filterCategory);

  function handleChipClick(catId) {
    if (!setFilterCategory) return;
    setFilterCategory((prev) => (prev === catId ? "all" : catId));
  }

  return (
    <div className="rounded-2xl bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日分類 · 撳一下篩選</p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(todayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterCategory === "all" || !activeIsToday
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = todayTotal > 0 ? Math.round((c.value / todayTotal) * 100) : 0;
          const isActive = filterCategory === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : "text-jade-deep"}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterCategory !== "all" && activeIsToday && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{EXPENSE_CATEGORIES.find((c) => c.id === filterCategory)?.label || filterCategory}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

const PAYMENT_CHIP_META = {
  cash: { emoji: "💵", accent: "text-jade-deep", dot: "#34d399" },
  card: { emoji: "💳", accent: "text-[#4338ca]", dot: "#6366f1" },
};

const PAYER_CHIP_META = {
  ppg: { dot: "#0d9488" },
  mo: { dot: "#6366f1" },
  shared: { dot: "#f59e0b" },
  "cash-pool": { dot: "#64748b" },
};

const DEFAULT_PAYER_DOT = "#94a3b8";

const EVENING_NUDGE_HOUR = 17;
const MORNING_BRIEF_START_HOUR = 5;
const MORNING_BRIEF_END_HOUR = 12;

export function EveningLoggingNudgePanel({ trip, expenses, onFocusQuickAdd }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const key = `expense-evening-nudge:${todayId}`;
    setDismissed(localStorage.getItem(key) === "1");
  }, [todayId]);

  const inTrip = useMemo(() => {
    const start = trip.startDate;
    const end = trip.endDate || todayId;
    return todayId >= start && todayId <= end;
  }, [trip.startDate, trip.endDate, todayId]);

  const todayCount = useMemo(
    () => expenses.filter((e) => e.date === todayId).length,
    [expenses, todayId],
  );

  const shouldShow = useMemo(() => {
    if (!isFeatureEnabled("evening-logging-nudge") || dismissed || !inTrip) return false;
    if (todayCount > 0) return false;
    if (new Date().getHours() < EVENING_NUDGE_HOUR) return false;
    const streak = loggingStreak(expenses);
    const hadYesterday = expenses.some((e) => e.date === yesterdayId);
    return streak > 0 || hadYesterday;
  }, [dismissed, expenses, inTrip, todayCount, yesterdayId]);

  if (!shouldShow) return null;

  const streak = loggingStreak(expenses);

  function dismiss() {
    localStorage.setItem(`expense-evening-nudge:${todayId}`, "1");
    setDismissed(true);
  }

  function handleLogNow() {
    onFocusQuickAdd?.();
    dismiss();
  }

  return (
    <div className="rounded-2xl border border-amber-200/80 bg-gradient-to-br from-[#fffbeb] to-[#fef9c3] p-3.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-start gap-2">
        <span className="text-xl" aria-hidden="true">
          🌙
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800/90">傍晚記帳提醒</p>
          <p className="mt-1 text-sm font-bold text-ink">今日仲未記帳</p>
          <p className="mt-1 text-xs leading-relaxed text-ink-soft">
            {streak > 0
              ? `你已連續 ${streak} 日有記帳，補一筆就可以保持節奏。`
              : "出街消費後順手記低，明早對帳唔使估。"}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleLogNow}
              className="rounded-xl bg-jade px-3 py-2 text-xs font-bold text-white shadow-sm transition active:scale-95"
            >
              而家記一筆
            </button>
            <button
              type="button"
              onClick={dismiss}
              className="rounded-xl border border-amber-300/60 bg-white/70 px-3 py-2 text-xs font-bold text-ink-soft transition active:scale-95"
            >
              今日唔再提示
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MorningLoggingBriefPanel({
  trip,
  expenses,
  budget = 0,
  dailyAllowance = 0,
  elapsedDays = 1,
  onFocusQuickAdd,
}) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const key = `expense-morning-brief:${todayId}`;
    setDismissed(localStorage.getItem(key) === "1");
  }, [todayId]);

  const inTrip = useMemo(() => {
    const start = trip.startDate;
    const end = trip.endDate || todayId;
    return todayId >= start && todayId <= end;
  }, [trip.startDate, trip.endDate, todayId]);

  const todayCount = useMemo(
    () => expenses.filter((e) => e.date === todayId).length,
    [expenses, todayId],
  );

  const yesterdaySum = useMemo(() => sumByDate(expenses, yesterdayId), [expenses, yesterdayId]);
  const streak = useMemo(() => loggingStreak(expenses), [expenses]);

  const shouldShow = useMemo(() => {
    if (!isFeatureEnabled("morning-logging-brief") || dismissed || !inTrip) return false;
    if (todayCount > 0) return false;
    const hour = new Date().getHours();
    if (hour < MORNING_BRIEF_START_HOUR || hour >= MORNING_BRIEF_END_HOUR) return false;
    return yesterdaySum > 0 || streak > 0 || budget > 0;
  }, [budget, dismissed, inTrip, streak, todayCount, yesterdaySum]);

  if (!shouldShow) return null;

  const showBudget = budget > 0 && dailyAllowance > 0;
  const yesterdayInTrip = yesterdayId >= trip.startDate && yesterdayId <= (trip.endDate || todayId);

  function dismiss() {
    localStorage.setItem(`expense-morning-brief:${todayId}`, "1");
    setDismissed(true);
  }

  function handleLogNow() {
    onFocusQuickAdd?.();
    dismiss();
  }

  let insight = "出門前記低第一筆，今日預算節奏更清晰";
  if (streak > 0) {
    insight = `連續 ${streak} 日有記帳 · 記今日第一筆就可以保持節奏`;
  } else if (yesterdayInTrip && yesterdaySum > 0) {
    insight = `昨日使咗 ${formatMoney(yesterdaySum, trip.targetCurrency)} · 對照今日上限再出發`;
  }

  return (
    <div className="rounded-2xl border border-sky-200/80 bg-gradient-to-br from-[#f0f9ff] to-[#e0f2fe] p-3.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-start gap-2">
        <span className="text-xl" aria-hidden="true">
          ☀️
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-sky-900/80">晨間記帳小卡</p>
          <p className="mt-1 text-sm font-bold text-ink">
            旅程第 {elapsedDays} 日 · 今日仲未記帳
          </p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-white/80 px-2.5 py-2">
              <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">昨日</p>
              <p className="font-display text-base font-black text-ink">
                {yesterdayInTrip && yesterdaySum > 0
                  ? formatMoney(yesterdaySum, trip.targetCurrency)
                  : "—"}
              </p>
            </div>
            <div className="rounded-xl bg-white/80 px-2.5 py-2">
              <p className="text-[9px] font-bold uppercase tracking-wide text-jade-deep">今日建議上限</p>
              <p className="font-display text-base font-black text-jade-deep">
                {showBudget ? formatMoney(dailyAllowance, trip.targetCurrency) : "—"}
              </p>
            </div>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-ink-soft">{insight}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleLogNow}
              className="rounded-xl bg-jade px-3 py-2 text-xs font-bold text-white shadow-sm transition active:scale-95"
            >
              記今日第一筆
            </button>
            <button
              type="button"
              onClick={dismiss}
              className="rounded-xl border border-sky-300/60 bg-white/70 px-3 py-2 text-xs font-bold text-ink-soft transition active:scale-95"
            >
              今日唔再提示
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TodayCategoryShiftPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);

  const rows = useMemo(() => {
    const todayMap = {};
    const yesterdayMap = {};
    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (e.date === todayId) todayMap[e.categoryId] = (todayMap[e.categoryId] || 0) + amt;
      if (e.date === yesterdayId) yesterdayMap[e.categoryId] = (yesterdayMap[e.categoryId] || 0) + amt;
    });
    const ids = new Set([...Object.keys(todayMap), ...Object.keys(yesterdayMap)]);
    return [...ids]
      .map((id) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const today = todayMap[id] || 0;
        const yesterday = yesterdayMap[id] || 0;
        return {
          id,
          label: meta?.label || id,
          color: meta?.color || "#64748b",
          today,
          yesterday,
          delta: today - yesterday,
        };
      })
      .filter((r) => r.today > 0 || r.yesterday > 0)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 5);
  }, [expenses, todayId, yesterdayId]);

  if (!isFeatureEnabled("today-category-shift") || !rows.length) return null;

  const hasYesterday = rows.some((r) => r.yesterday > 0);
  const maxBar = Math.max(...rows.flatMap((r) => [r.today, r.yesterday]), 1);

  return (
    <div className="rounded-2xl bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日分類變化 · vs 昨日</p>
        {!hasYesterday && (
          <span className="text-[10px] font-semibold text-ink-faint">昨日未記帳，顯示今日分類</span>
        )}
      </div>
      <ul className="space-y-2.5">
        {rows.map((r) => {
          const todayW = Math.max(4, Math.round((r.today / maxBar) * 100));
          const yesterdayW = Math.max(4, Math.round((r.yesterday / maxBar) * 100));
          let deltaLabel = "—";
          let deltaClass = "text-ink-faint";
          if (r.delta > 0) {
            deltaLabel = `+${formatMoney(r.delta, trip.targetCurrency)}`;
            deltaClass = "text-coral";
          } else if (r.delta < 0) {
            deltaLabel = formatMoney(r.delta, trip.targetCurrency);
            deltaClass = "text-jade";
          } else if (r.today > 0 && r.yesterday > 0) {
            deltaLabel = "持平";
          }
          return (
            <li key={r.id}>
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-xs font-bold text-ink">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: r.color }} aria-hidden="true" />
                  <span className="truncate">{r.label}</span>
                </span>
                <span className={`shrink-0 text-[11px] font-bold ${deltaClass}`}>{deltaLabel}</span>
              </div>
              <div className="mt-1 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="w-7 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
                  <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-500"
                      style={{ width: `${todayW}%` }}
                    />
                  </div>
                  <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-soft">
                    {r.today > 0 ? formatMoney(r.today, trip.targetCurrency) : "—"}
                  </span>
                </div>
                {hasYesterday && (
                  <div className="flex items-center gap-2">
                    <span className="w-7 shrink-0 text-[9px] font-semibold text-ink-faint">昨日</span>
                    <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                      <div
                        className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500"
                        style={{ width: `${yesterdayW}%` }}
                      />
                    </div>
                    <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-faint">
                      {r.yesterday > 0 ? formatMoney(r.yesterday, trip.targetCurrency) : "—"}
                    </span>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function TodayCategoryMixVsTripPanel({ trip, expenses, filterCategory, setFilterCategory }) {
  const todayId = toDateId(new Date());
  const tripEnd = trip.endDate || todayId;

  const stats = useMemo(() => {
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const todayMap = {};
    const tripMap = {};
    let todayTotal = 0;
    let tripTotal = 0;

    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (amt <= 0) return;
      const d = e.date;
      if (!d || d < trip.startDate || d > tripEnd) return;
      const cid = e.categoryId || "other";
      tripMap[cid] = (tripMap[cid] || 0) + amt;
      tripTotal += amt;
      if (d === todayId) {
        todayMap[cid] = (todayMap[cid] || 0) + amt;
        todayTotal += amt;
      }
    });

    if (todayTotal <= 0 || tripTotal <= todayTotal) return null;

    const rows = Object.keys(todayMap)
      .map((id) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const todayAmt = todayMap[id] || 0;
        const tripAmt = tripMap[id] || 0;
        const todayPct = Math.round((todayAmt / todayTotal) * 100);
        const tripPct = Math.round((tripAmt / tripTotal) * 100);
        return {
          id,
          label: meta?.label || id,
          color: meta?.color || "#64748b",
          todayAmt,
          todayPct,
          tripPct,
          deltaPp: todayPct - tripPct,
        };
      })
      .filter((r) => r.todayAmt > 0)
      .sort((a, b) => b.todayAmt - a.todayAmt)
      .slice(0, 4);

    if (!rows.length) return null;

    const top = rows[0];
    let insight = `今日「${top.label}」佔 ${top.todayPct}%，旅程整體 ${top.tripPct}%`;
    if (top.deltaPp >= 15) {
      insight = `今日結構偏「${top.label}」· 比旅程平均高 ${top.deltaPp} 個百分點`;
    } else if (top.deltaPp <= -12) {
      insight = `今日「${top.label}」佔比明顯低過旅程習慣 · 其他分類為主`;
    } else if (rows.every((r) => Math.abs(r.deltaPp) <= 8)) {
      insight = "今日分類比例同旅程習慣差不多，節奏穩定";
    } else {
      const swing = rows.find((r) => Math.abs(r.deltaPp) >= 10);
      if (swing && swing.id !== top.id) {
        insight = `「${swing.label}」今日佔比比旅程${swing.deltaPp > 0 ? "高" : "低"} ${Math.abs(swing.deltaPp)} 點 · 留意結構變化`;
      }
    }

    return { rows, insight };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-category-mix-vs-trip")) return null;
  if (!stats) return null;

  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";

  return (
    <div className="rounded-2xl border border-[#e8dfd3]/80 bg-gradient-to-br from-white to-shell/30 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日結構 · vs 旅程習慣</p>
        <span className="text-[9px] font-semibold text-ink-faint">% 佔當日／全旅程</span>
      </div>
      <ul className="space-y-2.5">
        {stats.rows.map((r) => {
          const active = canFilter && filterCategory === r.id;
          let deltaLabel = "持平";
          let deltaClass = "text-ink-faint";
          if (r.deltaPp > 0) {
            deltaLabel = `+${r.deltaPp}pt`;
            deltaClass = r.deltaPp >= 12 ? "text-coral" : "text-[#b45309]";
          } else if (r.deltaPp < 0) {
            deltaLabel = `${r.deltaPp}pt`;
            deltaClass = "text-jade";
          }
          const todayW = Math.max(6, Math.min(100, r.todayPct));
          const tripW = Math.max(6, Math.min(100, r.tripPct));
          const rowInner = (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-xs font-bold text-ink">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: r.color }} />
                  <span className="truncate">{r.label}</span>
                </span>
                <span className={`shrink-0 text-[10px] font-bold ${deltaClass}`}>{deltaLabel}</span>
              </div>
              <div className="mt-1.5 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="w-7 shrink-0 text-[9px] font-bold text-jade-deep">今日</span>
                  <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{ width: `${todayW}%`, backgroundColor: r.color }}
                    />
                  </div>
                  <span className="w-9 shrink-0 text-right text-[10px] font-bold text-ink">{r.todayPct}%</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-7 shrink-0 text-[9px] font-semibold text-ink-faint">旅程</span>
                  <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div
                      className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500"
                      style={{ width: `${tripW}%` }}
                    />
                  </div>
                  <span className="w-9 shrink-0 text-right text-[10px] font-semibold text-ink-faint">{r.tripPct}%</span>
                </div>
              </div>
              <p className="mt-0.5 text-right text-[10px] font-semibold text-ink-soft">
                {formatMoney(r.todayAmt, trip.targetCurrency)} 今日
              </p>
            </>
          );
          if (!canFilter) {
            return (
              <li key={r.id} className="rounded-xl bg-white/70 px-2.5 py-2">
                {rowInner}
              </li>
            );
          }
          return (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => setFilterCategory(active ? "all" : r.id)}
                className={`w-full rounded-xl px-2.5 py-2 text-left transition active:scale-[0.99] ${
                  active ? "ring-2 ring-jade/40 bg-jade-soft/40" : "bg-white/70 hover:bg-white"
                }`}
              >
                {rowInner}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs leading-relaxed text-ink-soft">{stats.insight}</p>
      {canFilter && <p className="mt-1 text-[10px] font-semibold text-ink-faint">撳分類可篩選下方明細</p>}
    </div>
  );
}

export function TodaySameClockVsYesterdayPanel({ trip, expenses }) {
  const now = useMemo(() => new Date(), []);
  const todayId = toDateId(now);
  const yesterdayId = shiftDateId(todayId, -1);
  const tripStart = trip.startDate;
  const tripEnd = trip.endDate || todayId;
  const yesterdayInTrip = yesterdayId >= tripStart && yesterdayId <= tripEnd;

  const stats = useMemo(() => {
    if (!yesterdayInTrip) return null;
    const midnight = new Date(`${todayId}T00:00:00`).getTime();
    const elapsedMs = Math.max(0, now.getTime() - midnight);
    if (elapsedMs < 30 * 60 * 1000) return null;

    const todayPartial = sumSameClockWindow(expenses, todayId, elapsedMs);
    const yesterdayPartial = sumSameClockWindow(expenses, yesterdayId, elapsedMs);
    const yesterdayFull = sumByDate(expenses, yesterdayId);
    const todayFull = sumByDate(expenses, todayId);

    if (todayPartial <= 0 && yesterdayPartial <= 0 && todayFull <= 0) return null;

    const delta = todayPartial - yesterdayPartial;
    let pct = null;
    if (yesterdayPartial > 0) {
      pct = Math.round((delta / yesterdayPartial) * 100);
    } else if (todayPartial > 0) {
      pct = 100;
    }

    const clock = formatClockLabel(now);
    let insight = "同鐘點累計與昨日接近，節奏穩定";
    let insightClass = "text-ink-soft";
    if (yesterdayPartial === 0 && todayPartial > 0) {
      insight = `截至 ${clock} 今日已有記帳 · 昨日同段未有支出`;
      insightClass = "text-jade-deep";
    } else if (delta > 0 && pct !== null && pct >= 25) {
      insight = `截至 ${clock} 比昨日同段多 ${formatMoney(delta, trip.targetCurrency)} · 留意節奏`;
      insightClass = "text-coral";
    } else if (delta > 0) {
      insight = `截至 ${clock} 略高過昨日同段 ${formatMoney(delta, trip.targetCurrency)}`;
      insightClass = "text-[#b45309]";
    } else if (delta < 0 && pct !== null && pct <= -20) {
      insight = `截至 ${clock} 慳咗 ${formatMoney(-delta, trip.targetCurrency)} · 比昨日同段收油`;
      insightClass = "text-jade-deep";
    } else if (delta < 0) {
      insight = `截至 ${clock} 低過昨日同段 ${formatMoney(-delta, trip.targetCurrency)}`;
      insightClass = "text-jade";
    }

    const maxBar = Math.max(todayPartial, yesterdayPartial, 1);
    return {
      clock,
      todayPartial,
      yesterdayPartial,
      yesterdayFull,
      delta,
      pct,
      insight,
      insightClass,
      todayBar: Math.round((todayPartial / maxBar) * 100),
      yesterdayBar: Math.round((yesterdayPartial / maxBar) * 100),
    };
  }, [expenses, now, todayId, yesterdayId, yesterdayInTrip, trip.targetCurrency]);

  if (!isFeatureEnabled("today-same-clock-vs-yesterday")) return null;
  if (!stats) return null;

  const { clock, todayPartial, yesterdayPartial, yesterdayFull, delta, pct, insight, insightClass, todayBar, yesterdayBar } =
    stats;

  let deltaLabel = "同昨日同段";
  let deltaClass = "text-ink-faint";
  if (delta > 0) {
    deltaLabel = pct !== null ? `+${formatMoney(delta, trip.targetCurrency)}（+${pct}%）` : `+${formatMoney(delta, trip.targetCurrency)}`;
    deltaClass = "text-coral";
  } else if (delta < 0) {
    deltaLabel =
      pct !== null
        ? `-${formatMoney(-delta, trip.targetCurrency)}（${pct}%）`
        : `-${formatMoney(-delta, trip.targetCurrency)}`;
    deltaClass = "text-jade";
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3]/80 bg-gradient-to-br from-[#fffbeb]/40 via-white to-shell/30 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">同鐘點對比 · 截至 {clock}</p>
        <span className="text-[9px] font-semibold text-ink-faint">依記帳時間</span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-jade/15 bg-white/80 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-jade-deep">今日累計</p>
          <p className="font-display text-xl font-black text-ink">{formatMoney(todayPartial, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-jade transition-all duration-500" style={{ width: `${Math.max(todayBar, todayPartial > 0 ? 8 : 0)}%` }} />
          </div>
        </div>
        <div className="rounded-xl border border-[#e8dfd3] bg-white/60 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-ink-faint">昨日同段</p>
          <p className="font-display text-xl font-black text-ink-soft">{formatMoney(yesterdayPartial, trip.targetCurrency)}</p>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500" style={{ width: `${Math.max(yesterdayBar, yesterdayPartial > 0 ? 8 : 0)}%` }} />
          </div>
          {yesterdayFull > yesterdayPartial && (
            <p className="mt-1 text-[9px] font-semibold text-ink-faint">
              全日 {formatMoney(yesterdayFull, trip.targetCurrency)}
            </p>
          )}
        </div>
      </div>
      <p className={`mt-2 text-center text-xs font-bold ${deltaClass}`}>{deltaLabel}</p>
      <p className={`mt-1 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayElapsedBudgetPacePanel({ trip, todaySpent, dailyAllowance, budget }) {
  const now = useMemo(() => new Date(), []);
  const todayId = toDateId(now);

  const stats = useMemo(() => {
    if (budget <= 0 || dailyAllowance <= 0) return null;

    const midnight = new Date(`${todayId}T00:00:00`).getTime();
    const elapsedMs = Math.max(0, now.getTime() - midnight);
    if (elapsedMs < 30 * 60 * 1000) return null;

    const dayPct = Math.min(100, (elapsedMs / 86400000) * 100);
    const spendPct = Math.min(150, (todaySpent / dailyAllowance) * 100);
    const expectedByNow = dailyAllowance * (dayPct / 100);
    const paceDelta = todaySpent - expectedByNow;
    const ahead = paceDelta > dailyAllowance * 0.05;
    const behind = paceDelta < -dailyAllowance * 0.05;

    const remainingMs = Math.max(0, 86400000 - elapsedMs);
    const restHours = remainingMs / 3600000;
    const todayLeft = dailyAllowance - todaySpent;
    const hourlyCap =
      restHours >= 0.5 && todayLeft > 0 ? todayLeft / restHours : todayLeft > 0 ? todayLeft : null;

    const clock = formatClockLabel(now);
    let badge = "節奏吻合";
    let badgeClass = "bg-jade-soft text-jade-deep";
    let barClass = "bg-gradient-to-r from-jade to-[#34d399]";
    let insight = `截至 ${clock}，使費進度同時間進度接近，節奏穩定`;
    let insightClass = "text-ink-soft";

    if (ahead) {
      badge = "超前節奏";
      badgeClass = "bg-coral/15 text-coral";
      barClass = "bg-gradient-to-r from-[#f59e0b] to-coral";
      insight =
        hourlyCap !== null
          ? `超前約 ${formatMoney(paceDelta, trip.targetCurrency)} · 餘下時間平均每小時唔好超 ${formatMoney(hourlyCap, trip.targetCurrency)}`
          : `超前約 ${formatMoney(paceDelta, trip.targetCurrency)} · 今日要收油`;
      insightClass = "text-coral";
    } else if (behind) {
      badge = "落後節奏";
      badgeClass = "bg-[#dbeafe] text-[#1d4ed8]";
      barClass = "bg-gradient-to-r from-[#60a5fa] to-jade";
      insight =
        todaySpent <= 0
          ? `一日已過 ${Math.round(dayPct)}% · 今日仲未記帳，建議日額 ${formatMoney(dailyAllowance, trip.targetCurrency)}`
          : `慳咗約 ${formatMoney(-paceDelta, trip.targetCurrency)} · 餘下仲有 ${formatMoney(todayLeft, trip.targetCurrency)} 彈性`;
      insightClass = "text-jade-deep";
    } else if (todaySpent <= 0) {
      insight = `一日已過 ${Math.round(dayPct)}% · 仲未使費，按日額慢慢規劃`;
    }

    return {
      clock,
      dayPct,
      spendPct: Math.min(100, spendPct),
      spendPctRaw: spendPct,
      expectedByNow,
      paceDelta,
      todayLeft,
      hourlyCap,
      badge,
      badgeClass,
      barClass,
      insight,
      insightClass,
    };
  }, [budget, dailyAllowance, now, todayId, todaySpent, trip.targetCurrency]);

  if (!isFeatureEnabled("today-elapsed-budget-pace")) return null;
  if (!stats) return null;

  const { clock, dayPct, spendPct, spendPctRaw, expectedByNow, badge, badgeClass, barClass, insight, insightClass } = stats;

  return (
    <div className="rounded-2xl border border-[#e8dfd3]/80 bg-gradient-to-br from-sky-50/50 via-white to-shell/30 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">時間 vs 日額 · 截至 {clock}</p>
        <span className={`rounded-full px-2 py-0.5 text-[9px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-display text-xl font-black text-ink">{formatMoney(todaySpent, trip.targetCurrency)}</p>
        <p className="text-xs font-semibold text-ink-faint">
          建議線性 {formatMoney(expectedByNow, trip.targetCurrency)}
        </p>
      </div>
      <div className="relative mt-2.5 h-3 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className={`h-full rounded-full transition-all duration-700 ${barClass}`}
          style={{ width: `${Math.max(spendPct, todaySpent > 0 ? 6 : 0)}%` }}
        />
        <div
          className="absolute top-0 bottom-0 w-0.5 -translate-x-1/2 bg-ink/35"
          style={{ left: `${Math.min(99, Math.max(1, dayPct))}%` }}
          aria-hidden
        />
      </div>
      <div className="mt-1.5 flex justify-between text-[9px] font-semibold text-ink-faint">
        <span>時間 {Math.round(dayPct)}%</span>
        <span>使費 {Math.round(spendPctRaw)}%</span>
      </div>
      <p className={`mt-2 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayLeaderCategoryVsYesterdayPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    function topCategoryForDate(dateId) {
      const byCat = {};
      expenses.forEach((e) => {
        if (e.date !== dateId) return;
        const amt = Number(e.amount) || 0;
        if (amt <= 0 || !e.categoryId) return;
        byCat[e.categoryId] = (byCat[e.categoryId] || 0) + amt;
      });
      const ranked = Object.entries(byCat)
        .map(([id, value]) => {
          const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
          return { id, label: meta?.label || id, color: meta?.color || "#64748b", value };
        })
        .sort((a, b) => b.value - a.value);
      return ranked[0] || null;
    }

    const leader = topCategoryForDate(todayId);
    if (!leader) return null;

    const yesterdaySame = expenses
      .filter((e) => e.date === yesterdayId && e.categoryId === leader.id)
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);

    const yesterdayLeader = topCategoryForDate(yesterdayId);
    const todayTotal = sumByDate(expenses, todayId);
    const leaderShare = todayTotal > 0 ? leader.value / todayTotal : 0;
    const delta = leader.value - yesterdaySame;
    const pct = yesterdaySame > 0 ? Math.round((delta / yesterdaySame) * 100) : null;

    return {
      leader,
      yesterdaySame,
      delta,
      pct,
      leaderShare,
      sameLeaderAsYesterday: yesterdayLeader?.id === leader.id,
      yesterdayHadLeader: Boolean(yesterdayLeader),
    };
  }, [expenses, todayId, trip, yesterdayId]);

  if (!isFeatureEnabled("today-leader-category-vs-yesterday")) return null;
  if (!stats) return null;

  const { leader, yesterdaySame, delta, pct, leaderShare, sameLeaderAsYesterday, yesterdayHadLeader } = stats;
  const dayPct = Math.round(leaderShare * 100);
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const isFiltered = filterCategory === leader.id;

  const maxBar = Math.max(leader.value, yesterdaySame, 1);
  const todayBar = Math.max(6, Math.round((leader.value / maxBar) * 100));
  const yesterdayBar = Math.max(yesterdaySame > 0 ? 6 : 0, Math.round((yesterdaySame / maxBar) * 100));

  let badge = "對比";
  let badgeClass = "bg-shell text-ink-soft";
  let insight = "";
  let insightClass = "text-ink-soft";

  if (yesterdaySame <= 0 && !yesterdayHadLeader) {
    badge = "新起點";
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = `旅程首日以「${leader.label}」為主 · 今日 ${formatMoney(leader.value, trip.targetCurrency)}`;
  } else if (yesterdaySame <= 0) {
    badge = "今日新集中";
    badgeClass = "bg-[#dbeafe] text-[#1d4ed8]";
    insight = `昨日未喺「${leader.label}」使費 · 今日開始集中`;
  } else if (delta > 0 && pct !== null && pct >= 40) {
    badge = pct > 0 ? `+${pct}%` : "升溫";
    badgeClass = "bg-coral/10 text-coral";
    insight = `同類比昨日多 ${formatMoney(delta, trip.targetCurrency)} · 留意連續偏重`;
    insightClass = "text-coral";
  } else if (delta > 0) {
    badge = pct !== null && pct > 0 ? `+${pct}%` : "略高";
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `同類高過昨日 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (delta < 0) {
    badge = pct !== null ? `${pct}%` : "收油";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `同類慳咗 ${formatMoney(-delta, trip.targetCurrency)} · 節奏健康`;
    insightClass = "text-jade-deep";
  } else {
    badge = "持平";
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = sameLeaderAsYesterday
      ? `連續兩日主打「${leader.label}」· 金額同昨日一樣`
      : `同類金額同昨日一樣 · 節奏穩定`;
    insightClass = "text-jade";
  }

  if (sameLeaderAsYesterday && delta !== 0) {
    insight = `昨日今日都係「${leader.label}」 · ${insight}`;
  }

  function onCardTap() {
    if (!canFilter) return;
    setFilterCategory(isFiltered ? "all" : leader.id);
  }

  const deltaLabel =
    yesterdaySame <= 0
      ? "昨日 —"
      : delta === 0
        ? "同昨日一樣"
        : delta > 0
          ? `+${formatMoney(delta, trip.targetCurrency)}`
          : `-${formatMoney(-delta, trip.targetCurrency)}`;

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#f5f3ff]/25 to-shell/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日主打分類 vs 昨日同類</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <button
        type="button"
        onClick={onCardTap}
        disabled={!canFilter}
        className={`mt-2 w-full rounded-xl px-1 py-0.5 text-left transition active:scale-[0.99] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/35" : ""
        }`}
      >
        <div className="flex items-start gap-3">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-base font-black text-white shadow-sm"
            style={{ backgroundColor: leader.color }}
            aria-hidden
          >
            {leader.label.slice(0, 1)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-display text-lg font-black text-ink">{leader.label}</p>
            <p className="mt-0.5 text-sm font-semibold text-ink-soft">
              今日 {formatMoney(leader.value, trip.targetCurrency)}
              <span className="text-ink-faint"> · 佔 {dayPct}%</span>
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">昨日同類</p>
            <p className="font-display text-lg font-black text-ink-soft">
              {yesterdaySame > 0 ? formatMoney(yesterdaySame, trip.targetCurrency) : "—"}
            </p>
            {canFilter && (
              <p className="text-[9px] font-semibold text-jade-deep">{isFiltered ? "已篩選" : "撳一下篩選"}</p>
            )}
          </div>
        </div>
      </button>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-jade-deep">今日</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full" style={{ width: `${todayBar}%`, backgroundColor: leader.color }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[9px] font-semibold text-ink-faint">昨日</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full bg-ink-faint/45"
              style={{ width: `${yesterdayBar}%` }}
            />
          </div>
        </div>
        <p
          className={`text-center text-[10px] font-bold ${
            delta > 0 ? "text-coral" : delta < 0 ? "text-jade-deep" : "text-ink-faint"
          }`}
        >
          {deltaLabel}
        </p>
      </div>
      <p className={`mt-1.5 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function LeaderCategoryDayStreakPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const leader = topSpendCategoryForDate(expenses, todayId);
    if (!leader) return null;

    const streakDays = [];
    let cursor = todayId;
    let streak = 0;
    let streakTotal = 0;

    while (cursor >= trip.startDate) {
      const top = topSpendCategoryForDate(expenses, cursor);
      if (!top || top.id !== leader.id) break;
      streak += 1;
      streakTotal += top.value;
      streakDays.push({ dateId: cursor, spent: top.value });
      if (cursor === trip.startDate) break;
      cursor = shiftDateId(cursor, -1);
    }

    if (streak < 2) return null;

    streakDays.reverse();
    const windowDays = streakDays.slice(-7);
    const maxSpent = Math.max(...windowDays.map((d) => d.spent), 1);

    return { leader, streak, streakTotal, windowDays, maxSpent };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("leader-category-day-streak")) return null;
  if (!stats) return null;

  const { leader, streak, streakTotal, windowDays, maxSpent } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const isFiltered = filterCategory === leader.id;

  let badge = `${streak} 日`;
  let badgeClass = "bg-[#ede9fe] text-[#5b21b6]";
  let insight = `連續 ${streak} 日「${leader.label}」都係最高使費類別`;
  let insightClass = "text-ink-soft";

  if (streak >= 5) {
    badge = `🔥 ${streak} 日`;
    badgeClass = "bg-coral/10 text-coral";
    insight = `長達 ${streak} 日偏重「${leader.label}」· 建議今晚睇一睇剩餘預算`;
    insightClass = "text-coral";
  } else if (streak >= 3) {
    badge = `${streak} 日連續`;
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `近 ${streak} 日節奏都圍繞「${leader.label}」· 累計 ${formatMoney(streakTotal, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else {
    insight = `連續兩日主打「${leader.label}」· 累計 ${formatMoney(streakTotal, trip.targetCurrency)}`;
  }

  function onCardTap() {
    if (!canFilter) return;
    setFilterCategory(isFiltered ? "all" : leader.id);
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#faf5ff]/40 to-shell/35 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">連續主打分類日</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <button
        type="button"
        onClick={onCardTap}
        disabled={!canFilter}
        className={`mt-2 flex w-full items-center gap-3 rounded-xl px-1 py-0.5 text-left transition active:scale-[0.99] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/35" : ""
        }`}
      >
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-base font-black text-white shadow-sm"
          style={{ backgroundColor: leader.color }}
          aria-hidden
        >
          {leader.label.slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-lg font-black text-ink">{leader.label}</p>
          <p className="mt-0.5 text-sm font-semibold text-ink-soft">
            今日 {formatMoney(leader.value, trip.targetCurrency)}
          </p>
        </div>
        {canFilter && (
          <p className="shrink-0 text-[9px] font-semibold text-jade-deep">{isFiltered ? "已篩選" : "撳一下篩選"}</p>
        )}
      </button>
      <div className="mt-3 flex items-end justify-between gap-1">
        {windowDays.map((day) => {
          const h = Math.max(4, Math.round((day.spent / maxSpent) * 100));
          const isToday = day.dateId === todayId;
          const [, m, d] = day.dateId.split("-");
          return (
            <div key={day.dateId} className="flex min-w-0 flex-1 flex-col items-center gap-0.5">
              <div className="flex h-10 w-full items-end justify-center">
                <div
                  className={`w-full max-w-[1.25rem] rounded-t-md ${isToday ? "opacity-100" : "opacity-70"}`}
                  style={{ height: `${h}%`, backgroundColor: leader.color }}
                  title={formatMoney(day.spent, trip.targetCurrency)}
                />
              </div>
              <span className="text-[8px] font-bold text-ink-faint">
                {isToday ? "今" : `${Number(m)}/${Number(d)}`}
              </span>
            </div>
          );
        })}
      </div>
      <p className={`mt-2 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayLeaderRunnerUpGapPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const topTwo = topTwoSpendCategoriesForDate(expenses, todayId);
    if (topTwo.length < 2) return null;

    const [leader, runnerUp] = topTwo;
    const todayTotal = sumByDate(expenses, todayId);
    const gap = leader.value - runnerUp.value;
    const gapPctOfLeader = leader.value > 0 ? Math.round((gap / leader.value) * 100) : 0;
    const leaderShare = todayTotal > 0 ? Math.round((leader.value / todayTotal) * 100) : 0;
    const runnerShare = todayTotal > 0 ? Math.round((runnerUp.value / todayTotal) * 100) : 0;
    const maxVal = Math.max(leader.value, runnerUp.value, 1);

    return { leader, runnerUp, gap, gapPctOfLeader, leaderShare, runnerShare, todayTotal, maxVal };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-leader-runner-up-gap")) return null;
  if (!stats) return null;

  const { leader, runnerUp, gap, gapPctOfLeader, leaderShare, runnerShare, todayTotal, maxVal } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const tightRace = gapPctOfLeader <= 18 || (todayTotal > 0 && gap / todayTotal <= 0.08);

  let badge = `差 ${formatMoney(gap, trip.targetCurrency)}`;
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `「${runnerUp.label}」再使 ${formatMoney(gap, trip.targetCurrency)} 就會追上主打`;
  let insightClass = "text-ink-soft";

  if (tightRace) {
    badge = "箍頸戰";
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `亞軍只差 ${gapPctOfLeader}% · 下一筆大額可能換咗今日主打分類`;
    insightClass = "text-[#b45309]";
  } else if (gapPctOfLeader >= 50) {
    badge = "差距明顯";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `今日消費集中喺「${leader.label}」· 亞軍落後 ${gapPctOfLeader}%`;
    insightClass = "text-jade-deep";
  }

  function onPickCategory(categoryId) {
    if (!canFilter) return;
    setFilterCategory(filterCategory === categoryId ? "all" : categoryId);
  }

  function rowButton(cat, rankLabel, amountShare) {
    const isFiltered = filterCategory === cat.id;
    const barW = Math.max(8, Math.round((cat.value / maxVal) * 100));
    return (
      <button
        type="button"
        key={cat.id}
        onClick={() => onPickCategory(cat.id)}
        disabled={!canFilter}
        className={`flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left transition active:scale-[0.99] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/35" : "bg-white/60"
        }`}
      >
        <span className="w-6 shrink-0 text-[9px] font-bold text-ink-faint">{rankLabel}</span>
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-xs font-black text-white"
          style={{ backgroundColor: cat.color }}
          aria-hidden
        >
          {cat.label.slice(0, 1)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <p className="truncate text-sm font-bold text-ink">{cat.label}</p>
            <p className="shrink-0 text-sm font-black text-ink">{formatMoney(cat.value, trip.targetCurrency)}</p>
          </div>
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full"
                style={{ width: `${barW}%`, backgroundColor: cat.color }}
              />
            </div>
            <span className="w-8 shrink-0 text-right text-[9px] font-semibold text-ink-faint">{amountShare}%</span>
          </div>
        </div>
      </button>
    );
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#fffbeb]/35 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日主打 vs 亞軍</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 space-y-1.5">
        {rowButton(leader, "主打", leaderShare)}
        {rowButton(runnerUp, "亞軍", runnerShare)}
      </div>
      <p className={`mt-2 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {canFilter && (
        <p className="mt-1 text-center text-[10px] font-semibold text-jade">撳分類列篩選該類今日支出</p>
      )}
    </div>
  );
}

export function TodayTopThreePodiumPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const topThree = rankedSpendCategoriesForDate(expenses, todayId, 3);
    if (topThree.length < 3) return null;

    const todayTotal = sumByDate(expenses, todayId);
    const topThreeSum = topThree.reduce((s, c) => s + c.value, 0);
    const topThreeShare = todayTotal > 0 ? Math.round((topThreeSum / todayTotal) * 100) : 0;
    const othersSum = Math.max(0, todayTotal - topThreeSum);
    const maxVal = Math.max(...topThree.map((c) => c.value), 1);

    const withShare = topThree.map((c) => ({
      ...c,
      share: todayTotal > 0 ? Math.round((c.value / todayTotal) * 100) : 0,
    }));

    return {
      first: withShare[0],
      second: withShare[1],
      third: withShare[2],
      todayTotal,
      topThreeShare,
      othersSum,
      maxVal,
    };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-top-three-podium")) return null;
  if (!stats) return null;

  const { first, second, third, todayTotal, topThreeShare, othersSum, maxVal } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";

  let badge = `前三佔 ${topThreeShare}%`;
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `今日消費分散喺「${first.label}」「${second.label}」「${third.label}」`;
  let insightClass = "text-ink-soft";

  if (topThreeShare >= 92) {
    badge = "高度集中";
    badgeClass = "bg-[#fff7ed] text-[#b45309]";
    insight = `三甲幾乎包晒今日使費 · 其他分類只得 ${formatMoney(othersSum, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (topThreeShare >= 75) {
    badge = "重心明確";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `頭三類合共 ${topThreeShare}% · 今日節奏好清楚`;
    insightClass = "text-jade-deep";
  } else if (othersSum > 0) {
    insight = `三甲 ${topThreeShare}% · 其餘分類仲有 ${formatMoney(othersSum, trip.targetCurrency)}`;
  }

  function onPickCategory(categoryId) {
    if (!canFilter) return;
    setFilterCategory(filterCategory === categoryId ? "all" : categoryId);
  }

  function podiumSlot(cat, rankLabel, medal, pedestalClass, minBarPx) {
    const isFiltered = filterCategory === cat.id;
    const barH = Math.max(minBarPx, Math.round((cat.value / maxVal) * 56));
    return (
      <button
        type="button"
        onClick={() => onPickCategory(cat.id)}
        disabled={!canFilter}
        className={`flex min-w-0 flex-1 flex-col items-center gap-1 rounded-xl px-1 py-2 transition active:scale-[0.98] disabled:cursor-default ${
          isFiltered ? "bg-jade/10 ring-1 ring-jade/35" : "bg-white/50"
        }`}
      >
        <span className="text-base leading-none" aria-hidden>
          {medal}
        </span>
        <span className="text-[8px] font-bold uppercase tracking-wide text-ink-faint">{rankLabel}</span>
        <div className={`flex w-full flex-col items-center justify-end rounded-t-lg px-0.5 pt-1 ${pedestalClass}`}>
          <div
            className="w-full max-w-[2.5rem] rounded-t-md opacity-95"
            style={{ height: `${barH}px`, backgroundColor: cat.color }}
            title={formatMoney(cat.value, trip.targetCurrency)}
          />
        </div>
        <p className="w-full truncate text-center text-[10px] font-bold text-ink">{cat.label}</p>
        <p className="text-[10px] font-black text-ink">{formatMoney(cat.value, trip.targetCurrency)}</p>
        <p className="text-[9px] font-semibold text-ink-faint">{cat.share}%</p>
      </button>
    );
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#f0fdf4]/30 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日分類三甲</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-center gap-1.5">
        {podiumSlot(second, "亞軍", "🥈", "h-[3.25rem] justify-end bg-[#f1f5f9]/80", 18)}
        {podiumSlot(first, "冠軍", "🥇", "h-[4.25rem] justify-end bg-[#fef9c3]/50", 28)}
        {podiumSlot(third, "季軍", "🥉", "h-[2.75rem] justify-end bg-[#ffedd5]/60", 14)}
      </div>
      {todayTotal > 0 && (
        <p className="mt-2 text-center text-[10px] font-semibold text-ink-faint">
          今日合計 {formatMoney(todayTotal, trip.targetCurrency)}
        </p>
      )}
      <p className={`mt-1.5 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {canFilter && (
        <p className="mt-1 text-center text-[10px] font-semibold text-jade">撳頒獎台分類篩選今日明細</p>
      )}
    </div>
  );
}

export function TodayCategoryBreadthRecordPanel({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const todayCount = distinctSpendCategoryCountForDate(expenses, todayId);
    if (todayCount < 1) return null;

    const { max: priorMax, dateId: priorDate } = maxDistinctCategoryCountBeforeDate(
      expenses,
      trip,
      todayId,
    );

    let loggedPriorSum = 0;
    let loggedPriorDays = 0;
    for (let cursor = trip.startDate; cursor < todayId; cursor = shiftDateId(cursor, 1)) {
      const n = distinctSpendCategoryCountForDate(expenses, cursor);
      if (n <= 0) continue;
      loggedPriorSum += n;
      loggedPriorDays += 1;
    }
    const tripAvg = loggedPriorDays > 0 ? Math.round((loggedPriorSum / loggedPriorDays) * 10) / 10 : null;

    const ranked = rankedSpendCategoriesForDate(expenses, todayId);
    const isNewRecord = todayCount > priorMax;
    const tiedRecord = priorMax > 0 && todayCount === priorMax;

    return {
      todayCount,
      priorMax,
      priorDate,
      tripAvg,
      ranked,
      isNewRecord,
      tiedRecord,
      toGo: priorMax > 0 && todayCount < priorMax ? priorMax - todayCount : 0,
    };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-category-breadth-record")) return null;
  if (!stats) return null;

  const { todayCount, priorMax, priorDate, tripAvg, ranked, isNewRecord, tiedRecord, toGo } = stats;
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";

  let badge = `${todayCount} 類`;
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `今日橫跨 ${todayCount} 個分類`;
  let insightClass = "text-ink-soft";

  if (isNewRecord && priorMax > 0) {
    badge = "🏆 新紀錄";
    badgeClass = "bg-[#fef9c3] text-[#a16207]";
    insight = `打破旅程單日紀錄（之前 ${priorMax} 類 · ${priorDate ? formatShortDate(priorDate) : "—"}）`;
    insightClass = "text-[#a16207]";
  } else if (isNewRecord && priorMax === 0 && todayCount >= 2) {
    badge = "起點";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `旅程第一個有多類使費嘅記帳日 · 共 ${todayCount} 類`;
    insightClass = "text-jade-deep";
  } else if (tiedRecord) {
    badge = "平紀錄";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `同旅程最高單日廣度一致（${priorMax} 類）`;
    insightClass = "text-jade-deep";
  } else if (toGo > 0) {
    badge = `差 ${toGo} 類`;
    badgeClass = "bg-mist text-ink-soft";
    insight = `再多記 ${toGo} 類就可以平旅程紀錄 ${priorMax} 類`;
  } else if (tripAvg !== null && todayCount > tripAvg) {
    insight = `高過過往有記帳日平均（約 ${tripAvg} 類）· 分類好齊`;
    insightClass = "text-jade-deep";
  } else if (tripAvg !== null) {
    insight = `過往有記帳日平均約 ${tripAvg} 類`;
  }

  function onPickCategory(categoryId) {
    if (!canFilter) return;
    setFilterCategory(filterCategory === categoryId ? "all" : categoryId);
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#faf5ff]/35 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日分類廣度</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end gap-3">
        <div>
          <p className="font-display text-4xl font-black text-ink">{todayCount}</p>
          <p className="text-[10px] font-semibold text-ink-faint">個分類有使費</p>
        </div>
        {priorMax > 0 && (
          <div className="mb-1 min-w-0 flex-1 rounded-xl bg-white/60 px-2.5 py-1.5">
            <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">旅程單日紀錄</p>
            <p className="text-sm font-black text-ink">{priorMax} 類</p>
            {priorDate && (
              <p className="truncate text-[10px] font-semibold text-ink-faint">{formatShortDate(priorDate)}</p>
            )}
          </div>
        )}
      </div>
      <div className="mt-2 flex gap-1.5 overflow-x-auto pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {ranked.map((cat) => {
          const isFiltered = filterCategory === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => onPickCategory(cat.id)}
              disabled={!canFilter}
              className={`flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[10px] font-bold transition active:scale-[0.98] disabled:cursor-default ${
                isFiltered
                  ? "border-jade/40 bg-jade/15 text-jade-deep"
                  : "border-[#e8dfd3] bg-white/80 text-ink"
              }`}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: cat.color }}
                aria-hidden
              />
              <span className="max-w-[4.5rem] truncate">{cat.label}</span>
            </button>
          );
        })}
      </div>
      <p className={`mt-2 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {canFilter && (
        <p className="mt-1 text-center text-[10px] font-semibold text-jade">撳分類籤篩選今日明細</p>
      )}
    </div>
  );
}

function spanMsForDateRows(rows) {
  if (rows.length < 2) return null;
  const sorted = [...rows].sort((a, b) => a.ts - b.ts);
  const first = sorted[0].ts;
  const last = sorted[sorted.length - 1].ts;
  const span = last - first;
  return span > 0 ? span : null;
}

function formatDurationZh(ms) {
  if (ms == null || ms <= 0) return "—";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} 分鐘`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (rem === 0) return `${hours} 小時`;
  return `${hours} 小時 ${rem} 分`;
}

export function TodaySpendTimeWindowPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const withTs = expenses
      .filter((e) => (Number(e.amount) || 0) > 0)
      .map((e) => ({ entry: e, ts: expenseLogTimestamp(e), amount: Number(e.amount) || 0 }))
      .filter((row) => row.ts != null);

    const todayRows = withTs.filter((row) => row.entry.date === todayId);
    const yesterdayRows = withTs.filter((row) => row.entry.date === yesterdayId);

    const todayTotal = sumByDate(expenses, todayId);
    if (todayTotal <= 0) return null;

    if (todayRows.length < 2) {
      return {
        mode: "need-more",
        todayCount: expenses.filter((e) => e.date === todayId).length,
        todayWithTs: todayRows.length,
      };
    }

    const sorted = [...todayRows].sort((a, b) => a.ts - b.ts);
    const firstTs = sorted[0].ts;
    const lastTs = sorted[sorted.length - 1].ts;
    let spanMs = lastTs - firstTs;
    const extendToNow = now - lastTs < 90 * 60_000;
    if (extendToNow && now > lastTs) {
      spanMs = now - firstTs;
    }
    spanMs = Math.max(spanMs, 30 * 60_000);

    const ratePerHour = todayTotal / (spanMs / 3_600_000);

    const ySpan = spanMsForDateRows(yesterdayRows);
    const yTotal = sumByDate(expenses, yesterdayId);
    const yRate = ySpan && yTotal > 0 ? yTotal / (ySpan / 3_600_000) : null;

    let tripRates = [];
    for (let cursor = trip.startDate; cursor < todayId; cursor = shiftDateId(cursor, 1)) {
      const dayRows = withTs.filter((row) => row.entry.date === cursor);
      const span = spanMsForDateRows(dayRows);
      const total = sumByDate(expenses, cursor);
      if (span && total > 0) tripRates.push(total / (span / 3_600_000));
    }
    const tripAvgRate =
      tripRates.length > 0 ? tripRates.reduce((a, b) => a + b, 0) / tripRates.length : null;

    return {
      mode: "ok",
      firstTs,
      lastTs,
      spanMs,
      extendToNow,
      todayCount: todayRows.length,
      todayTotal,
      ratePerHour,
      ySpan,
      yRate,
      tripAvgRate,
    };
  }, [expenses, now, todayId, trip, yesterdayId]);

  if (!isFeatureEnabled("today-spend-time-window")) return null;
  if (!stats) return null;

  if (stats.mode === "need-more") {
    return (
      <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white to-shell/40 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日消費時間窗</p>
        <p className="mt-1 font-display text-lg font-black text-ink">再記多一筆就睇到節奏</p>
        <p className="mt-1 text-center text-[11px] font-semibold text-ink-soft">
          已有 {stats.todayWithTs} 筆帶時間戳（共 {stats.todayCount} 筆）· 至少 2 筆先可以計消費橫跨幾耐
        </p>
      </div>
    );
  }

  const {
    firstTs,
    lastTs,
    spanMs,
    extendToNow,
    todayCount,
    todayTotal,
    ratePerHour,
    ySpan,
    yRate,
    tripAvgRate,
  } = stats;

  let badge = formatDurationZh(spanMs);
  let badgeClass = "bg-shell text-ink-soft";
  let insight = `今日 ${todayCount} 筆橫跨約 ${formatDurationZh(spanMs)}`;
  let insightClass = "text-ink-soft";

  if (yRate != null && ratePerHour > yRate * 1.35) {
    badge = "較密";
    badgeClass = "bg-coral/12 text-coral";
    insight = `每小時節奏比昨日快約 ${Math.round(((ratePerHour - yRate) / yRate) * 100)}% · 留意爆買時段`;
    insightClass = "text-coral";
  } else if (yRate != null && ratePerHour < yRate * 0.7) {
    badge = "較疏";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `消費比昨日分散 · 節奏收慢${ySpan ? `（昨日橫跨 ${formatDurationZh(ySpan)}）` : ""}`;
    insightClass = "text-jade-deep";
  } else if (tripAvgRate != null && ratePerHour > tripAvgRate * 1.4) {
    badge = "快節奏";
    badgeClass = "bg-[#ffedd5] text-[#c2410c]";
    insight = `高過旅程有時間戳日平均節奏 · 短時間集中使費`;
    insightClass = "text-[#c2410c]";
  } else if (tripAvgRate != null && ratePerHour < tripAvgRate * 0.65) {
    insight = `低過旅程平均 · 今日消費拉得更長`;
    insightClass = "text-jade-deep";
  } else if (yRate == null && tripAvgRate == null) {
    insight = "首日有時間戳參考 · 之後會同昨日同旅程對比";
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#ecfdf5]/25 to-shell/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日消費時間窗</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="font-display text-2xl font-black tabular-nums text-ink">
            {formatShortClock(firstTs)}
            <span className="mx-1 text-base font-bold text-ink-faint">→</span>
            {formatShortClock(lastTs)}
            {extendToNow && <span className="ml-1 text-[10px] font-semibold text-ink-faint">至今</span>}
          </p>
          <p className="text-[10px] font-semibold text-ink-faint">{todayCount} 筆 · 合計 {formatMoney(todayTotal, trip.targetCurrency)}</p>
        </div>
        <div className="shrink-0 rounded-xl bg-white/70 px-2.5 py-1.5 text-right">
          <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">節奏</p>
          <p className="text-sm font-black text-jade-deep">{formatMoney(ratePerHour, trip.targetCurrency)}</p>
          <p className="text-[10px] font-semibold text-ink-faint">/ 小時</p>
        </div>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
        <div
          className="h-full rounded-full bg-gradient-to-r from-jade/40 to-jade"
          style={{ width: `${Math.min(100, Math.max(12, Math.round((spanMs / (14 * 3_600_000)) * 100)))}%` }}
        />
      </div>
      <p className={`mt-2 text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function YesterdayQuickAddBar({ trip, expenses, entryDate, onSetEntryDate }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const tripEnd = trip.endDate || todayId;

  const yesterdayInTrip = yesterdayId >= trip.startDate && yesterdayId <= tripEnd;

  const yesterdayStats = useMemo(() => {
    const items = expenses.filter((e) => e.date === yesterdayId);
    const sum = items.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    return { count: items.length, sum };
  }, [expenses, yesterdayId]);

  if (!isFeatureEnabled("yesterday-quick-add") || !yesterdayInTrip || !onSetEntryDate) return null;

  const isYesterday = entryDate === yesterdayId;
  const isToday = entryDate === todayId;

  function pickYesterday() {
    onSetEntryDate(yesterdayId);
  }

  function pickToday() {
    onSetEntryDate(todayId);
  }

  if (isYesterday) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-jade/25 bg-jade-soft/50 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">昨日快記</p>
          <p className="mt-0.5 truncate text-xs font-bold text-ink">
            正在記 {formatShortDate(yesterdayId)}
            {yesterdayStats.count > 0 && (
              <span className="font-semibold text-ink-soft">
                {" "}
                · 已有 {yesterdayStats.count} 筆（{formatMoney(yesterdayStats.sum, trip.targetCurrency)}）
              </span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={pickToday}
          className="shrink-0 rounded-xl border border-jade/20 bg-white px-3 py-2 text-xs font-bold text-ink-soft transition active:scale-95"
        >
          改回今日
        </button>
      </div>
    );
  }

  if (!isToday) return null;

  const { count, sum } = yesterdayStats;
  let hint = "一鍵揀昨日日期，專心入金額";
  if (count === 0) {
    hint = "昨日仲未記帳 · 撳一下補記";
  } else if (count === 1) {
    hint = `昨日 1 筆 ${formatMoney(sum, trip.targetCurrency)} · 可再加`;
  } else {
    hint = `昨日 ${count} 筆共 ${formatMoney(sum, trip.targetCurrency)} · 可再加`;
  }

  return (
    <div className="flex items-center justify-between gap-2 rounded-2xl bg-white/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="min-w-0">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">昨日快記 · {formatShortDate(yesterdayId)}</p>
        <p className="mt-0.5 text-xs font-semibold text-ink-soft">{hint}</p>
      </div>
      <button
        type="button"
        onClick={pickYesterday}
        className="shrink-0 rounded-xl bg-jade px-3 py-2 text-xs font-bold text-white shadow-sm transition active:scale-95"
      >
        記昨日
      </button>
    </div>
  );
}

export function TodayPaymentChips({ trip, expenses, filterPaymentMethod, setFilterPaymentMethod }) {
  const todayId = toDateId(new Date());

  const chips = useMemo(() => {
    const map = {};
    expenses
      .filter((e) => e.date === todayId)
      .forEach((e) => {
        const key = normalizePaymentMethod(e.paymentMethod);
        map[key] = (map[key] || 0) + (Number(e.amount) || 0);
      });
    return ["cash", "card"]
      .filter((id) => map[id] > 0)
      .map((id) => ({
        id,
        label: paymentMethodLabel(id),
        value: map[id],
        ...PAYMENT_CHIP_META[id],
      }))
      .sort((a, b) => b.value - a.value);
  }, [expenses, todayId]);

  const todayTotal = useMemo(
    () => expenses.filter((e) => e.date === todayId).reduce((s, e) => s + (Number(e.amount) || 0), 0),
    [expenses, todayId],
  );

  if (!isFeatureEnabled("today-payment-chips") || !chips.length) return null;

  const activeIsToday =
    filterPaymentMethod === "all" || chips.some((c) => c.id === filterPaymentMethod);

  function handleChipClick(methodId) {
    if (!setFilterPaymentMethod) return;
    setFilterPaymentMethod((prev) => (prev === methodId ? "all" : methodId));
  }

  return (
    <div className="rounded-2xl bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日付款 · 撳一下篩選</p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(todayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterPaymentMethod === "all" || !activeIsToday
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = todayTotal > 0 ? Math.round((c.value / todayTotal) * 100) : 0;
          const isActive = filterPaymentMethod === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true">{c.emoji}</span>
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : c.accent}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterPaymentMethod !== "all" && activeIsToday && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{paymentMethodLabel(filterPaymentMethod)}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

function paymentMixAmounts(expenses, dateId = null) {
  const map = { cash: 0, card: 0 };
  for (const e of expenses) {
    if (dateId && e.date !== dateId) continue;
    const key = normalizePaymentMethod(e.paymentMethod);
    if (key !== "cash" && key !== "card") continue;
    map[key] += Number(e.amount) || 0;
  }
  const total = map.cash + map.card;
  return {
    ...map,
    total,
    cashPct: total > 0 ? map.cash / total : 0,
    cardPct: total > 0 ? map.card / total : 0,
  };
}

export function TodayPaymentMixPanel({ trip, expenses, filterPaymentMethod, setFilterPaymentMethod }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const today = paymentMixAmounts(expenses, todayId);
    const tripMix = paymentMixAmounts(expenses);
    if (today.total <= 0 || tripMix.total <= 0) return null;
    const cashDeltaPp = Math.round((today.cashPct - tripMix.cashPct) * 100);
    const cardDeltaPp = Math.round((today.cardPct - tripMix.cardPct) * 100);
    return { today, tripMix, cashDeltaPp, cardDeltaPp };
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-payment-mix")) return null;
  if (!stats) return null;

  const { today, tripMix, cashDeltaPp, cardDeltaPp } = stats;
  const methods = [
    { id: "cash", label: paymentMethodLabel("cash"), ...PAYMENT_CHIP_META.cash },
    { id: "card", label: paymentMethodLabel("card"), ...PAYMENT_CHIP_META.card },
  ];

  let insight = "今日付款方式同旅程整體接近";
  let insightClass = "text-ink-soft";
  if (Math.abs(cashDeltaPp) >= 20) {
    if (cashDeltaPp > 0) {
      insight = `今日現金佔比高過全程 ${cashDeltaPp} 點 · 留意找換／提款`;
      insightClass = "text-[#b45309]";
    } else {
      insight = `今日刷卡為主，比全程多 ${Math.abs(cashDeltaPp)} 點現金佔比 · 現金可能仲有剩`;
      insightClass = "text-jade-deep";
    }
  } else if (Math.abs(cardDeltaPp) >= 20) {
    if (cardDeltaPp > 0) {
      insight = `今日信用卡佔比高過習慣 ${cardDeltaPp} 點 · 留意外卡手續／匯率`;
      insightClass = "text-[#4338ca]";
    } else {
      insight = "今日現金比率高過平常，適合市集或小舖";
      insightClass = "text-jade-deep";
    }
  }

  function handleFilter(methodId) {
    if (!setFilterPaymentMethod) return;
    setFilterPaymentMethod((prev) => (prev === methodId ? "all" : methodId));
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-[#f5f3ff]/60 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日付款結構 · vs 全程</p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(today.total, trip.targetCurrency)}</p>
      </div>
      <div className="mt-2.5 space-y-2.5">
        {methods.map((m) => {
          const todayAmt = today[m.id];
          const tripAmt = tripMix[m.id];
          const todayPct = Math.round(today[`${m.id}Pct`] * 100);
          const tripPct = Math.round(tripMix[`${m.id}Pct`] * 100);
          const deltaPp = m.id === "cash" ? cashDeltaPp : cardDeltaPp;
          const isActive = filterPaymentMethod === m.id;
          if (todayAmt <= 0 && tripAmt <= 0) return null;

          return (
            <button
              key={m.id}
              type="button"
              onClick={() => handleFilter(m.id)}
              disabled={!setFilterPaymentMethod || todayAmt <= 0}
              className={`w-full rounded-xl border px-2.5 py-2 text-left transition active:scale-[0.99] ${
                isActive ? "border-jade/35 bg-jade-soft/50" : "border-jade/10 bg-white/90"
              } ${!setFilterPaymentMethod || todayAmt <= 0 ? "cursor-default" : ""}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-ink">
                  <span aria-hidden="true">{m.emoji}</span>
                  {m.label}
                </span>
                <span className={`text-[10px] font-bold ${deltaPp > 0 ? "text-[#b45309]" : deltaPp < 0 ? "text-jade-deep" : "text-ink-faint"}`}>
                  {deltaPp > 0 ? `+${deltaPp}%` : deltaPp < 0 ? `${deltaPp}%` : "≈平均"}
                </span>
              </div>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                <div>
                  <p className="text-[9px] font-semibold text-ink-faint">今日 {todayPct}%</p>
                  <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{ width: `${Math.max(todayPct, todayAmt > 0 ? 6 : 0)}%`, backgroundColor: m.dot }}
                    />
                  </div>
                  <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
                    {todayAmt > 0 ? formatMoney(todayAmt, trip.targetCurrency) : "—"}
                  </p>
                </div>
                <div>
                  <p className="text-[9px] font-semibold text-ink-faint">全程 {tripPct}%</p>
                  <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
                    <div
                      className="h-full rounded-full opacity-45 transition-all duration-500"
                      style={{ width: `${Math.max(tripPct, tripAmt > 0 ? 6 : 0)}%`, backgroundColor: m.dot }}
                    />
                  </div>
                  <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
                    {tripAmt > 0 ? formatMoney(tripAmt, trip.targetCurrency) : "—"}
                  </p>
                </div>
              </div>
            </button>
          );
        })}
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
      {setFilterPaymentMethod && (today.cash > 0 || today.card > 0) && (
        <p className="mt-1 text-center text-[10px] font-semibold text-ink-faint">撳列可篩選該付款方式</p>
      )}
    </div>
  );
}

export function LoggingStreakMilestonePanel({ expenses, onFocusQuickAdd }) {
  const todayId = toDateId(new Date());
  const streak = useMemo(() => loggingStreak(expenses), [expenses]);
  const todayLogged = useMemo(() => expenses.some((e) => e.date === todayId), [expenses, todayId]);
  const meta = useMemo(() => loggingStreakMilestone(streak), [streak]);

  if (!isFeatureEnabled("logging-streak-milestone")) return null;

  const milestones = LOGGING_STREAK_MILESTONES;
  let headline = "記一筆就開始 streak";
  let insight = "連續記帳 3 日就達第一個小目標";
  let insightClass = "text-ink-soft";
  let barClass = "bg-gradient-to-r from-jade to-[#34d399]";

  if (meta.master) {
    headline = `${streak} 日連續 · 記帳達人`;
    insight = "已超越 30 日里程碑，旅行帳目好完整";
    insightClass = "text-jade-deep";
    barClass = "bg-gradient-to-r from-[#f59e0b] to-[#fbbf24]";
  } else if (streak > 0 && meta.target != null) {
    headline = `連續 ${streak} 日 · 下一關 ${meta.target} 日`;
    if (LOGGING_STREAK_MILESTONES.includes(streak)) {
      insight = `啱啱達成 ${streak} 日連續記帳 · 繼續衝 ${meta.target} 日`;
      insightClass = "text-jade-deep";
    } else if (meta.remaining === 1) {
      insight = "再記多 1 日就達標，唔好斷咗";
      insightClass = "text-[#b45309]";
    } else {
      insight = `仲差 ${meta.remaining} 日就到 ${meta.target} 日連續記帳`;
      insightClass = "text-ink-soft";
    }
  }

  const needsTodayLog = streak > 0 && !todayLogged;

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        needsTodayLog ? "border-amber-300/60 bg-gradient-to-br from-[#fffbeb] to-white" : "border-jade/10 bg-gradient-to-br from-white to-jade-soft/30"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">記帳里程碑</p>
          <p className="mt-0.5 font-display text-base font-black leading-tight text-jade-deep">{headline}</p>
        </div>
        {!meta.master && meta.target != null && (
          <span className="shrink-0 rounded-full bg-jade-soft px-2 py-0.5 text-[10px] font-bold text-jade-deep">
            {meta.progressPct}%
          </span>
        )}
      </div>

      {!meta.master && meta.target != null && (
        <div className="mt-2.5">
          <div className="flex justify-between text-[9px] font-semibold text-ink-faint">
            <span>{meta.prev > 0 ? `${meta.prev} 日` : "起點"}</span>
            <span>{meta.target} 日</span>
          </div>
          <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className={`h-full rounded-full transition-all duration-500 ${barClass}`} style={{ width: `${Math.max(meta.progressPct, streak > 0 ? 8 : 0)}%` }} />
          </div>
        </div>
      )}

      <div className="mt-2 flex flex-wrap gap-1">
        {milestones.map((m) => {
          const hit = streak >= m;
          return (
            <span
              key={m}
              className={`rounded-full px-2 py-0.5 text-[9px] font-bold ${
                hit ? "bg-jade text-white" : streak > 0 && meta.target === m ? "border border-jade/40 bg-white text-jade-deep" : "bg-[#efe9e0] text-ink-faint"
              }`}
            >
              {m}日{hit ? " ✓" : ""}
            </span>
          );
        })}
      </div>

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>

      {needsTodayLog && (
        <div className="mt-2 flex flex-col items-center gap-1.5">
          <p className="text-center text-[11px] font-semibold text-[#b45309]">今日仲未記帳 · 記一筆先可以延續 streak</p>
          {onFocusQuickAdd && (
            <button
              type="button"
              onClick={onFocusQuickAdd}
              className="rounded-xl bg-jade px-3 py-1.5 text-xs font-bold text-white shadow-sm active:scale-[0.98]"
            >
              即刻記一筆
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function TodayPayerChips({ trip, expenses, filterPayer, setFilterPayer }) {
  const todayId = toDateId(new Date());

  const chips = useMemo(() => {
    const map = {};
    expenses
      .filter((e) => e.date === todayId)
      .forEach((e) => {
        const normalized = normalizeExpensePayer(e);
        const key = normalized.payer || DEFAULT_PAYER_ID;
        map[key] = (map[key] || 0) + (Number(e.amount) || 0);
      });
    return Object.entries(map)
      .map(([id, value]) => ({
        id,
        label: payerLabel(id),
        value,
        dot: PAYER_CHIP_META[id]?.dot ?? DEFAULT_PAYER_DOT,
      }))
      .sort((a, b) => b.value - a.value);
  }, [expenses, todayId]);

  const todayTotal = useMemo(
    () => expenses.filter((e) => e.date === todayId).reduce((s, e) => s + (Number(e.amount) || 0), 0),
    [expenses, todayId],
  );

  if (!isFeatureEnabled("today-payer-chips") || chips.length < 2) return null;

  const activeIsToday = filterPayer === "all" || chips.some((c) => c.id === filterPayer);

  function handleChipClick(payerKey) {
    if (!setFilterPayer) return;
    if (payerKey === "all") {
      setFilterPayer("all");
      return;
    }
    setFilterPayer((prev) => (prev === payerKey ? "all" : payerKey));
  }

  return (
    <div className="rounded-2xl bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日付款人 · 撳一下篩選</p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(todayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterPayer === "all" || !activeIsToday
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = todayTotal > 0 ? Math.round((c.value / todayTotal) * 100) : 0;
          const isActive = filterPayer === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: c.dot }} aria-hidden="true" />
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : "text-jade-deep"}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterPayer !== "all" && activeIsToday && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{payerLabel(filterPayer)}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

export function PayerSplitBalancePanel({ trip, expenses, onJumpToPayer }) {
  const rows = useMemo(() => {
    const payers = aggregateByPayer(expenses).filter((row) => row.amount > 0);
    if (payers.length < 2) return null;
    const total = payers.reduce((s, row) => s + row.amount, 0);
    const fairShare = total / payers.length;
    const maxAmount = Math.max(...payers.map((row) => row.amount), fairShare, 1);
    return payers.map((row) => {
      const delta = row.amount - fairShare;
      const sharePct = total > 0 ? Math.round((row.amount / total) * 100) : 0;
      const barPct = Math.max(6, Math.round((row.amount / maxAmount) * 100));
      const fairBarPct = Math.max(4, Math.round((fairShare / maxAmount) * 100));
      return {
        ...row,
        delta,
        sharePct,
        barPct,
        fairBarPct,
        dot: PAYER_CHIP_META[row.key]?.dot ?? DEFAULT_PAYER_DOT,
      };
    });
  }, [expenses]);

  if (!isFeatureEnabled("payer-split-balance") || !rows) return null;

  const total = rows.reduce((s, row) => s + row.amount, 0);
  const fairShare = total / rows.length;
  const sortedByDelta = [...rows].sort((a, b) => b.delta - a.delta);
  const ahead = sortedByDelta.find((row) => row.delta > fairShare * 0.05);
  const behind = [...sortedByDelta].reverse().find((row) => row.delta < -fairShare * 0.05);

  let insight = "各付款人接近平均應付，分帳大致平衡";
  let insightClass = "text-jade-deep";
  if (ahead && behind) {
    insight = `${ahead.label} 多付 ${formatMoney(ahead.delta, trip.targetCurrency)} · ${behind.label} 欠 ${formatMoney(-behind.delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (ahead) {
    insight = `${ahead.label} 暫時多付 ${formatMoney(ahead.delta, trip.targetCurrency)}`;
    insightClass = "text-ink-soft";
  } else if (behind) {
    insight = `${behind.label} 暫時少付 ${formatMoney(-behind.delta, trip.targetCurrency)}`;
    insightClass = "text-ink-soft";
  }

  const maxImbalance = Math.max(...rows.map((row) => Math.abs(row.delta)), 0);
  let balanceLabel = "平衡";
  let balanceClass = "bg-jade-soft text-jade-deep";
  if (fairShare > 0 && maxImbalance / fairShare > 0.35) {
    balanceLabel = "明顯傾斜";
    balanceClass = "bg-coral/15 text-coral";
  } else if (fairShare > 0 && maxImbalance / fairShare > 0.15) {
    balanceLabel = "略為不均";
    balanceClass = "bg-[#fef3c7] text-[#b45309]";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">分帳平衡度 · 平均應付</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${balanceClass}`}>{balanceLabel}</span>
      </div>
      <p className="mt-1 text-[11px] font-semibold text-ink-soft">
        每人應約 {formatMoney(fairShare, trip.targetCurrency)}（共 {rows.length} 人 · {formatMoney(total, trip.targetCurrency)}）
      </p>
      <ul className="mt-2.5 space-y-2">
        {rows.map((row) => {
          const deltaTone =
            row.delta > fairShare * 0.05 ? "text-coral" : row.delta < -fairShare * 0.05 ? "text-jade-deep" : "text-ink-faint";
          const deltaPrefix = row.delta > 0 ? "+" : row.delta < 0 ? "−" : "";
          const inner = (
            <>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-bold text-ink">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: row.dot }} aria-hidden="true" />
                  <span className="truncate">{row.label}</span>
                </span>
                <span className="shrink-0 font-display font-black text-jade-deep">
                  {formatMoney(row.amount, trip.targetCurrency)}
                  <span className="ml-1 text-[10px] font-semibold text-ink-faint">({row.sharePct}%)</span>
                </span>
              </div>
              <div className="relative mt-1 h-2 overflow-hidden rounded-full bg-jade/10">
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-jade to-jade-deep transition-all"
                  style={{ width: `${row.barPct}%` }}
                />
                <div
                  className="absolute inset-y-0 w-0.5 bg-ink/25"
                  style={{ left: `${row.fairBarPct}%` }}
                  title="平均應付"
                  aria-hidden="true"
                />
              </div>
              <p className={`text-[10px] font-semibold ${deltaTone}`}>
                {row.delta === 0
                  ? "剛好係平均"
                  : `${deltaPrefix}${formatMoney(Math.abs(row.delta), trip.targetCurrency)} vs 平均`}
              </p>
            </>
          );
          return (
            <li key={row.key}>
              {onJumpToPayer ? (
                <button
                  type="button"
                  onClick={() => onJumpToPayer(row.key)}
                  className="w-full rounded-xl px-1 py-0.5 text-left transition active:bg-jade-soft/40"
                >
                  {inner}
                </button>
              ) : (
                <div>{inner}</div>
              )}
            </li>
          );
        })}
      </ul>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayTripBudgetSharePanel({ trip, budget = 0, todaySpent = 0, tripDaysCount = 1 }) {
  if (!isFeatureEnabled("today-trip-budget-share") || budget <= 0) return null;

  const days = Math.max(1, tripDaysCount);
  const sharePct = todaySpent > 0 ? (todaySpent / budget) * 100 : 0;
  const fairDailyPct = 100 / days;
  const ratio = fairDailyPct > 0 && todaySpent > 0 ? sharePct / fairDailyPct : 0;
  const barPct = Math.min(100, Math.max(todaySpent > 0 ? 4 : 0, sharePct));
  const fairMarkerPct = Math.min(98, Math.max(2, fairDailyPct));

  let badge = "待記帳";
  let badgeClass = "bg-shell text-ink-soft";
  let barClass = "bg-gradient-to-r from-jade/40 to-jade/60";
  let insight = `平均一日約佔 ${fairDailyPct.toFixed(1)}% 總預算 · 記一筆就睇到今日比重`;
  let insightClass = "text-ink-soft";

  if (todaySpent > 0) {
    if (ratio >= 2) {
      badge = "偏高";
      badgeClass = "bg-coral/15 text-coral";
      barClass = "bg-gradient-to-r from-[#f97316] to-coral";
      insight = `今日已用 ${sharePct.toFixed(1)}% 總預算，約係平均一日嘅 ${ratio.toFixed(1)} 倍 · 大額消費前要諗清楚`;
      insightClass = "text-coral";
    } else if (ratio >= 1.25) {
      badge = "略高";
      badgeClass = "bg-[#fef3c7] text-[#b45309]";
      barClass = "bg-gradient-to-r from-[#f59e0b] to-jade";
      insight = `高過平均一日應佔（${fairDailyPct.toFixed(1)}%）· 仲有時間可以收油`;
      insightClass = "text-[#b45309]";
    } else if (ratio <= 0.5) {
      badge = "慳住使";
      badgeClass = "bg-jade-soft text-jade-deep";
      barClass = "bg-gradient-to-r from-[#34d399] to-jade";
      insight = `今日只佔 ${sharePct.toFixed(1)}% 總預算 · 低於典型一日，節奏健康`;
      insightClass = "text-jade-deep";
    } else {
      badge = "正常";
      badgeClass = "bg-jade-soft text-jade-deep";
      barClass = "bg-gradient-to-r from-jade to-jade-deep";
      insight = `接近平均一日應佔 ${fairDailyPct.toFixed(1)}% · 總預算節奏 OK`;
      insightClass = "text-jade";
    }
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日佔旅程預算</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="font-display text-3xl font-black leading-none text-jade-deep">
            {todaySpent > 0 ? `${sharePct.toFixed(1)}%` : "—"}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            {todaySpent > 0
              ? `今日 ${formatMoney(todaySpent, trip.targetCurrency)} · 總預算 ${formatMoney(budget, trip.targetCurrency)}`
              : `總預算 ${formatMoney(budget, trip.targetCurrency)} · ${days} 日行程`}
          </p>
        </div>
        {todaySpent > 0 && (
          <p className="text-right text-[11px] font-bold text-ink-soft">
            平均一日
            <br />
            <span className="font-display text-lg text-jade-deep">{fairDailyPct.toFixed(1)}%</span>
          </p>
        )}
      </div>
      <div className="relative mt-2.5 h-2.5 overflow-hidden rounded-full bg-jade/10">
        <div className={`absolute inset-y-0 left-0 rounded-full transition-all ${barClass}`} style={{ width: `${barPct}%` }} />
        <div
          className="absolute inset-y-0 w-0.5 bg-ink/20"
          style={{ left: `${fairMarkerPct}%` }}
          title={`平均一日應佔約 ${fairDailyPct.toFixed(1)}%`}
          aria-hidden="true"
        />
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TomorrowDailyCapPanel({
  trip,
  budget = 0,
  remaining = 0,
  remainingDays = 1,
  todaySpent = 0,
  dailyAllowance = 0,
}) {
  if (!isFeatureEnabled("tomorrow-daily-cap") || budget <= 0) return null;

  const todayId = toDateId(new Date());
  const endDate = trip.endDate || todayId;
  if (!trip.startDate || todayId < trip.startDate || todayId > endDate) return null;

  const daysAfterToday = Math.max(0, remainingDays - 1);

  if (daysAfterToday === 0) {
    const todayLeft = dailyAllowance > 0 ? dailyAllowance - todaySpent : remaining;
    return (
      <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">聽日建議上限</p>
        <p className="mt-1 font-display text-lg font-black text-jade-deep">旅程最後一日</p>
        <p className="mt-1.5 text-center text-[11px] font-semibold text-ink-soft">
          {remaining > 0
            ? `專注今日 · 仲可用 ${formatMoney(Math.max(0, todayLeft), trip.targetCurrency)}`
            : `已超預算 ${formatMoney(-remaining, trip.targetCurrency)} · 今日要收油`}
        </p>
      </div>
    );
  }

  const tomorrowCap = Math.max(0, remaining / daysAfterToday);
  const capVsAllowance = dailyAllowance > 0 ? tomorrowCap / dailyAllowance : 1;
  const todayOver = dailyAllowance > 0 && todaySpent > dailyAllowance ? todaySpent - dailyAllowance : 0;
  const barPct = dailyAllowance > 0 ? Math.min(100, Math.max(tomorrowCap > 0 ? 6 : 0, (tomorrowCap / dailyAllowance) * 100)) : 50;

  let badge = "正常";
  let badgeClass = "bg-jade-soft text-jade-deep";
  let barClass = "bg-gradient-to-r from-jade to-jade-deep";
  let insight = `餘下 ${daysAfterToday} 日 · 聽日同平均剩餘日預算接近`;
  let insightClass = "text-jade";

  if (remaining <= 0) {
    badge = "已超支";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-coral to-[#dc2626]";
    insight = `總預算已超 ${formatMoney(-remaining, trip.targetCurrency)} · 聽日起要大幅收油`;
    insightClass = "text-coral";
  } else if (capVsAllowance < 0.75 && todayOver > 0) {
    badge = "收緊";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-[#f97316] to-coral";
    insight = `今日超支 ${formatMoney(todayOver, trip.targetCurrency)} · 聽日建議低過平均 ${formatMoney(dailyAllowance - tomorrowCap, trip.targetCurrency)}`;
    insightClass = "text-coral";
  } else if (capVsAllowance < 0.9) {
    badge = "略緊";
    badgeClass = "bg-[#fef3c7] text-[#b45309]";
    barClass = "bg-gradient-to-r from-[#f59e0b] to-jade";
    insight = `聽日上限略低於平均剩餘日 ${formatMoney(dailyAllowance, trip.targetCurrency)} · 預留緩衝`;
    insightClass = "text-[#b45309]";
  } else if (capVsAllowance > 1.15) {
    badge = "有餘力";
    badgeClass = "bg-jade-soft text-jade-deep";
    barClass = "bg-gradient-to-r from-[#34d399] to-jade";
    insight = `比平均剩餘日多 ${formatMoney(tomorrowCap - dailyAllowance, trip.targetCurrency)} · 聽日可以稍為鬆動`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">聽日建議上限</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="font-display text-3xl font-black leading-none text-jade-deep">
            {formatMoney(tomorrowCap, trip.targetCurrency)}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            仲剩 {formatMoney(Math.max(0, remaining), trip.targetCurrency)} · 分 {daysAfterToday} 日
          </p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">平均剩餘日</p>
          <p className="font-display text-lg font-bold text-ink-soft">
            {dailyAllowance > 0 ? formatMoney(dailyAllowance, trip.targetCurrency) : "—"}
          </p>
        </div>
      </div>
      {dailyAllowance > 0 && (
        <div className="relative mt-2.5 h-2.5 overflow-hidden rounded-full bg-jade/10">
          <div className={`absolute inset-y-0 left-0 rounded-full transition-all ${barClass}`} style={{ width: `${barPct}%` }} />
          <div
            className="absolute inset-y-0 w-0.5 bg-ink/25"
            style={{ left: "100%", transform: "translateX(-100%)" }}
            title={`平均剩餘日 ${formatMoney(dailyAllowance, trip.targetCurrency)}`}
            aria-hidden="true"
          />
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function DiscretionaryHeadroomPanel({
  trip,
  budget = 0,
  remaining = 0,
  remainingDays = 1,
  days = 1,
  todaySpent = 0,
}) {
  if (!isFeatureEnabled("discretionary-headroom") || budget <= 0 || days <= 0) return null;

  const todayId = toDateId(new Date());
  const endDate = trip.endDate || todayId;
  if (!trip.startDate || todayId < trip.startDate || todayId > endDate) return null;

  const idealDaily = budget / days;
  const futureDays = Math.max(0, remainingDays - 1);
  const reserveFuture = idealDaily * futureDays;
  const spendableNow = remaining - reserveFuture;
  const todayPlan = idealDaily;
  const todayOverPlan = todaySpent - todayPlan;

  let badge = "有緩衝";
  let badgeClass = "bg-jade-soft text-jade-deep";
  let barClass = "bg-gradient-to-r from-jade to-jade-deep";
  let insight = "維持理想日均節奏，尾段仍有餘力";
  let insightClass = "text-jade-deep";
  let headlineClass = "text-jade-deep";

  const displayHeadroom = Math.max(0, spendableNow);
  const barDen = Math.max(idealDaily, todaySpent, displayHeadroom, 1);
  const todayBarPct = Math.min(100, Math.max(todaySpent > 0 ? 4 : 0, (todaySpent / barDen) * 100));
  const planMarkerPct = Math.min(100, (todayPlan / barDen) * 100);
  const headroomBarPct =
    spendableNow > 0 ? Math.min(100, Math.max(6, (displayHeadroom / barDen) * 100)) : 0;

  if (remaining <= 0) {
    badge = "已超支";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-coral to-[#dc2626]";
    headlineClass = "text-coral";
    insight = `總預算已超 ${formatMoney(-remaining, trip.targetCurrency)} · 避免再加購物`;
    insightClass = "text-coral";
  } else if (spendableNow < 0) {
    badge = "透支尾段";
    badgeClass = "bg-coral/15 text-coral";
    barClass = "bg-gradient-to-r from-[#f97316] to-coral";
    headlineClass = "text-coral";
    insight = `為餘下 ${futureDays} 日預留理想日均後，已透支 ${formatMoney(-spendableNow, trip.targetCurrency)} · 今日宜收油`;
    insightClass = "text-coral";
  } else if (spendableNow < idealDaily * 0.35) {
    badge = "緊";
    badgeClass = "bg-[#fef3c7] text-[#b45309]";
    barClass = "bg-gradient-to-r from-[#f59e0b] to-jade";
    headlineClass = "text-[#b45309]";
    insight =
      todayOverPlan > 0
        ? `今日已超理想日均 ${formatMoney(todayOverPlan, trip.targetCurrency)} · 加單空間好少`
        : `仍可再使 ${formatMoney(displayHeadroom, trip.targetCurrency)} · 大額購物要慎重`;
    insightClass = "text-[#b45309]";
  } else if (spendableNow >= idealDaily * 1.5) {
    badge = "充裕";
    badgeClass = "bg-jade-soft text-jade-deep";
    insight = `比理想日均多約 ${formatMoney(spendableNow - idealDaily, trip.targetCurrency)} 緩衝 · 適合安排中大額消費`;
    insightClass = "text-jade";
  } else if (todayOverPlan > 0) {
    insight = `今日超理想日均 ${formatMoney(todayOverPlan, trip.targetCurrency)}，但尾段預留後仲可再使 ${formatMoney(displayHeadroom, trip.targetCurrency)}`;
    insightClass = "text-ink-soft";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-[#f0fdf4]/50 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">購物緩衝參考</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className={`font-display text-3xl font-black leading-none ${headlineClass}`}>
            {spendableNow < 0 ? formatMoney(0, trip.targetCurrency) : formatMoney(displayHeadroom, trip.targetCurrency)}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">今刻尚可再使（已為尾段預留）</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">理想日均</p>
          <p className="font-display text-lg font-bold text-ink-soft">{formatMoney(idealDaily, trip.targetCurrency)}</p>
          {futureDays > 0 && (
            <p className="text-[9px] font-semibold text-ink-faint">
              預留 {futureDays} 日 × {formatMoney(idealDaily, trip.targetCurrency)}
            </p>
          )}
        </div>
      </div>
      <div className="relative mt-2.5 h-2.5 overflow-hidden rounded-full bg-jade/10">
        <div className={`absolute inset-y-0 left-0 rounded-full transition-all ${barClass}`} style={{ width: `${headroomBarPct}%` }} />
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-jade/35"
          style={{ width: `${todayBarPct}%` }}
          title={`今日已使 ${formatMoney(todaySpent, trip.targetCurrency)}`}
          aria-hidden="true"
        />
        <div
          className="absolute inset-y-0 w-0.5 bg-ink/30"
          style={{ left: `${planMarkerPct}%` }}
          title={`理想日均 ${formatMoney(idealDaily, trip.targetCurrency)}`}
          aria-hidden="true"
        />
      </div>
      <p className="mt-1 text-center text-[9px] font-semibold text-ink-faint">
        虛線 = 理想日均 · 淺綠 = 今日已使 · 深綠 = 緩衝空間
      </p>
      <p className={`mt-1.5 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

function computeBudgetWinTally(expenses, trip, budget, days) {
  if (budget <= 0 || !trip.startDate) return null;
  const idealDaily = budget / Math.max(1, days);
  const elapsed = elapsedTripDateIds(trip);
  let winDays = 0;
  let totalSaved = 0;
  let bestDay = null;
  const recentWins = [];

  for (const dateId of elapsed) {
    const status = underBudgetDayStatus(expenses, trip, budget, dateId);
    if (!status || !status.under || status.spent <= 0) continue;
    winDays += 1;
    totalSaved += Math.max(0, status.delta);
    if (status.delta > (bestDay?.delta ?? 0)) {
      bestDay = { dateId, delta: status.delta, spent: status.spent };
    }
    recentWins.push({ dateId, delta: status.delta, spent: status.spent });
  }

  if (winDays === 0) return { winDays, totalSaved, idealDaily, extraDays: 0, nextDayProgress: 0, bestDay, recentWins: [] };

  const extraDays = idealDaily > 0 ? totalSaved / idealDaily : 0;
  const wholeDays = Math.floor(extraDays);
  const remainder = idealDaily > 0 ? totalSaved - wholeDays * idealDaily : 0;
  const nextDayProgress = idealDaily > 0 ? Math.min(100, Math.round((remainder / idealDaily) * 100)) : 0;

  return {
    winDays,
    totalSaved,
    idealDaily,
    extraDays,
    wholeDays,
    nextDayProgress,
    bestDay,
    recentWins: recentWins.slice(-5).reverse(),
  };
}

export function BudgetWinTallyPanel({ trip, expenses, budget, days }) {
  const stats = useMemo(() => computeBudgetWinTally(expenses, trip, budget, days), [expenses, trip, budget, days]);

  if (!isFeatureEnabled("budget-win-tally") || budget <= 0) return null;
  if (!stats || stats.winDays === 0) {
    const todayId = toDateId(new Date());
    const inTrip = trip.startDate && todayId >= trip.startDate && todayId <= (trip.endDate || todayId);
    if (!inTrip) return null;
    return (
      <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-jade-soft/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">慳預算累積</p>
        <p className="mt-2 text-center text-[11px] font-semibold text-ink-soft">未有守預算達標日 · 今日使費喺可用額內就開始累積緩衝</p>
      </div>
    );
  }

  const { winDays, totalSaved, idealDaily, wholeDays, nextDayProgress, bestDay, recentWins } = stats;

  let badge = "累積中";
  let badgeClass = "bg-jade-soft text-jade-deep";
  let insight = `累積 ${formatMoney(totalSaved, trip.targetCurrency)} 緩衝 · 等於約 ${wholeDays} 日理想日均`;
  let insightClass = "text-jade-deep";

  if (wholeDays >= 2) {
    badge = "收油達人";
    insight = `已慳到約 ${wholeDays} 個「多一日」購物空間 · 繼續守預算就愈滾愈大`;
  } else if (winDays >= 4) {
    badge = `${winDays} 日達標`;
    insight = `連續守預算氛圍好好 · 再差少少就換到完整 1 日緩衝`;
  } else if (nextDayProgress >= 70) {
    badge = "快解鎖";
    insight = `距換到下一個完整「多一日」仲差約 ${formatMoney(idealDaily - (totalSaved % idealDaily || idealDaily), trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
    badgeClass = "bg-[#fef3c7] text-[#b45309]";
  }

  if (bestDay) {
    insight = `${insight} · 單日最多慳咗 ${formatMoney(bestDay.delta, trip.targetCurrency)}（${formatShortDate(bestDay.dateId)}）`;
  }

  return (
    <div className="rounded-2xl border border-jade/20 bg-gradient-to-br from-white via-[#f0fdf4]/50 to-shell/20 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">慳預算累積</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>

      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="font-display text-3xl font-black leading-none text-jade-deep">
            {formatMoney(totalSaved, trip.targetCurrency)}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">守預算日子累積緩衝</p>
        </div>
        <div className="text-right">
          <p className="font-display text-2xl font-black text-ink">{winDays}</p>
          <p className="text-[10px] font-semibold text-ink-faint">達標日數</p>
          {wholeDays > 0 && (
            <p className="text-[9px] font-bold text-jade-deep">≈ {wholeDays} 日理想日均</p>
          )}
        </div>
      </div>

      <div className="mt-2.5">
        <div className="flex items-center justify-between text-[9px] font-semibold text-ink-faint">
          <span>換「多一日」進度</span>
          <span>{nextDayProgress}%</span>
        </div>
        <div className="mt-1 h-2 overflow-hidden rounded-full bg-jade/10">
          <div
            className="h-full rounded-full bg-gradient-to-r from-jade to-jade-deep transition-all duration-500"
            style={{ width: `${Math.max(nextDayProgress > 0 ? 6 : 0, nextDayProgress)}%` }}
          />
        </div>
        <p className="mt-0.5 text-center text-[9px] font-semibold text-ink-faint">
          基準理想日均 {formatMoney(idealDaily, trip.targetCurrency)}
        </p>
      </div>

      {recentWins.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {recentWins.map((w) => (
            <span
              key={w.dateId}
              className="rounded-lg border border-jade/20 bg-white/80 px-2 py-0.5 text-[9px] font-semibold text-jade-deep"
            >
              {formatShortDate(w.dateId)} +{formatMoney(w.delta, trip.targetCurrency)}
            </span>
          ))}
        </div>
      )}

      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

const EXPENSE_TIME_BUCKETS = [
  { id: "dawn", label: "清晨", emoji: "🌙", start: 0, end: 6 },
  { id: "morning", label: "上午", emoji: "☀️", start: 6, end: 11 },
  { id: "afternoon", label: "午後", emoji: "🌤", start: 11, end: 17 },
  { id: "evening", label: "晚上", emoji: "🌆", start: 17, end: 22 },
  { id: "late", label: "深夜", emoji: "🌃", start: 22, end: 24 },
];

function expenseLogHour(entry) {
  if (entry?.createdAt) return new Date(entry.createdAt).getHours();
  return 12;
}

function expenseLogMsOnDate(entry, dateId) {
  const t = expenseLogTimestamp(entry);
  if (t != null) return t;
  return new Date(`${dateId}T12:00:00`).getTime();
}

function sumSameClockWindow(expenses, dateId, elapsedMsFromMidnight) {
  const midnight = new Date(`${dateId}T00:00:00`).getTime();
  const cutoff = midnight + elapsedMsFromMidnight;
  return expenses
    .filter((e) => e.date === dateId)
    .filter((e) => expenseLogMsOnDate(e, dateId) <= cutoff)
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
}

function formatClockLabel(now = new Date()) {
  const h = now.getHours();
  const m = now.getMinutes();
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function bucketForHour(hour) {
  return EXPENSE_TIME_BUCKETS.find((b) => hour >= b.start && hour < b.end) ?? EXPENSE_TIME_BUCKETS[2];
}

export function TripLogCoveragePanel({ trip, expenses, onPickGapDate }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const elapsed = elapsedTripDateIds(trip);
    if (elapsed.length === 0) return null;
    const loggedDates = new Set(expenses.map((e) => e.date).filter(Boolean));
    const loggedDays = elapsed.filter((d) => loggedDates.has(d)).length;
    const gaps = elapsed.filter((d) => !loggedDates.has(d));
    const coveragePct = Math.round((loggedDays / elapsed.length) * 100);
    const entryCount = expenses.length;
    const nextGap = gaps.find((d) => d !== todayId) ?? gaps[0] ?? null;
    return {
      elapsedCount: elapsed.length,
      loggedDays,
      gaps,
      coveragePct,
      entryCount,
      nextGap,
    };
  }, [trip, expenses]);

  if (!isFeatureEnabled("trip-log-coverage")) return null;
  if (!stats || stats.elapsedCount < 1) return null;

  const { elapsedCount, loggedDays, gaps, coveragePct, entryCount, nextGap } = stats;
  const ringPct = Math.min(100, coveragePct);
  const r = 26;
  const c = 2 * Math.PI * r;
  const dash = (ringPct / 100) * c;

  let statusLabel = "進行中";
  let statusClass = "bg-jade-soft text-jade-deep";
  let insight = `已記 ${loggedDays}/${elapsedCount} 日 · 補齊漏記，回程對帳更輕鬆`;
  let insightClass = "text-ink-soft";

  if (coveragePct >= 100) {
    statusLabel = "全覆蓋";
    statusClass = "bg-jade/15 text-jade-deep";
    insight = `🎉 已過日子全部有記帳 · 共 ${entryCount} 筆，帳目完整`;
    insightClass = "text-jade";
  } else if (coveragePct >= 85) {
    statusLabel = "幾乎齊";
    insight = `差 ${gaps.length} 日就 100% · 撳下方可補最近漏記`;
    insightClass = "text-jade-deep";
  } else if (gaps.length === 1 && gaps[0] === todayId) {
    statusLabel = "差今日";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = "今日仲未記帳，記一筆就維持覆蓋率";
    insightClass = "text-[#b45309]";
  } else if (coveragePct < 50) {
    statusLabel = "待補記";
    statusClass = "bg-[#fef3c7] text-[#b45309]";
    insight = `${gaps.length} 日零記帳 · 逐日補返，總帳先唔會估`;
    insightClass = "text-[#b45309]";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-jade-soft/30 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center gap-3">
        <div className="relative shrink-0">
          <svg width="64" height="64" viewBox="0 0 64 64" className="-rotate-90" aria-hidden="true">
            <circle cx="32" cy="32" r={r} fill="none" stroke="#efe9e0" strokeWidth="6" />
            <circle
              cx="32"
              cy="32"
              r={r}
              fill="none"
              className={coveragePct >= 100 ? "stroke-jade" : coveragePct >= 70 ? "stroke-jade/80" : "stroke-[#f59e0b]/75"}
              strokeWidth="6"
              strokeLinecap="round"
              strokeDasharray={`${dash} ${c}`}
            />
          </svg>
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            <span className="font-display text-lg font-black leading-none text-jade-deep">{coveragePct}%</span>
            <span className="text-[8px] font-bold uppercase tracking-wide text-ink-faint">覆蓋</span>
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">旅程記帳覆蓋率</p>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${statusClass}`}>{statusLabel}</span>
          </div>
          <p className="mt-1 font-display text-xl font-black text-ink">
            {loggedDays}
            <span className="text-sm font-bold text-ink-faint"> / {elapsedCount} 日</span>
          </p>
          <p className="mt-0.5 text-[11px] font-semibold text-ink-soft">累計 {entryCount} 筆記帳</p>
        </div>
      </div>
      {nextGap && onPickGapDate && coveragePct < 100 && (
        <button
          type="button"
          onClick={() => onPickGapDate(nextGap)}
          className="mt-2.5 w-full rounded-xl border border-jade/20 bg-white/80 py-2 text-center text-[11px] font-bold text-jade-deep transition active:scale-[0.98]"
        >
          補記 {nextGap === todayId ? "今日" : formatShortDate(nextGap)}
          {nextGap !== todayId && (
            <span className="ml-1 font-semibold text-ink-faint">（週{weekdayLabel(nextGap)}）</span>
          )}
        </button>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TripDayQuickFilterPanel({ trip, expenses, filterDate, setFilterDate, onPickEntryDate }) {
  const todayId = toDateId(new Date());

  const days = useMemo(() => {
    const ids = elapsedTripDateIds(trip);
    if (ids.length === 0) return [];
    const counts = {};
    expenses.forEach((e) => {
      if (!e.date) return;
      counts[e.date] = (counts[e.date] || 0) + 1;
    });
    const rows = ids.map((dateId) => ({
      dateId,
      spent: sumByDate(expenses, dateId),
      count: counts[dateId] || 0,
      dayNum: tripDayNumber(trip.startDate, dateId),
    }));
    const maxSpent = Math.max(...rows.map((r) => r.spent), 1);
    return rows.map((r) => ({ ...r, maxSpent }));
  }, [trip, expenses]);

  if (!isFeatureEnabled("ledger-day-quick-filter")) return null;
  if (days.length < 2) return null;

  const activeDate = filterDate !== "all" ? filterDate : null;
  const activeRow = activeDate ? days.find((d) => d.dateId === activeDate) : null;

  function handleDayClick(dateId) {
    if (!setFilterDate) return;
    setFilterDate((prev) => (prev === dateId ? "all" : dateId));
  }

  function labelForDay(dateId) {
    if (dateId === todayId) return "今日";
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    const [, m, d] = dateId.split("-");
    return `${Number(m)}/${Number(d)}`;
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">日子快篩 · 撳一下篩選</p>
        {activeRow ? (
          <p className="text-[11px] font-bold text-jade-deep">
            {labelForDay(activeRow.dateId)} · {formatMoney(activeRow.spent, trip.targetCurrency)}
          </p>
        ) : (
          <p className="text-[10px] font-semibold text-ink-faint">共 {days.length} 日</p>
        )}
      </div>
      <div className="flex gap-1 overflow-x-auto pb-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <button
          type="button"
          onClick={() => setFilterDate?.("all")}
          className={`flex shrink-0 flex-col items-center justify-end rounded-xl border px-2 py-1.5 transition active:scale-95 ${
            filterDate === "all" ? "badge-active border-transparent" : "border-jade/15 bg-white/90"
          }`}
          aria-pressed={filterDate === "all"}
        >
          <span className="text-[10px] font-bold">全部</span>
          <span className="mt-1 h-6 w-7" aria-hidden="true" />
        </button>
        {days.map((row) => {
          const barH = row.spent > 0 ? Math.max(8, Math.round((row.spent / row.maxSpent) * 28)) : 3;
          const isActive = filterDate === row.dateId;
          const isToday = row.dateId === todayId;
          const hasLog = row.count > 0;
          return (
            <button
              key={row.dateId}
              type="button"
              onClick={() => handleDayClick(row.dateId)}
              className={`flex shrink-0 flex-col items-center justify-end rounded-xl border px-1.5 py-1.5 transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-white/90"
              }`}
              aria-pressed={isActive}
              title={
                hasLog
                  ? `${row.dateId} · ${formatMoney(row.spent, trip.targetCurrency)} · ${row.count} 筆`
                  : `${row.dateId} · 未記帳`
              }
            >
              <span className={`text-[9px] font-bold leading-none ${isToday && !isActive ? "text-jade-deep" : ""}`}>
                {labelForDay(row.dateId)}
              </span>
              <div className="mt-1 flex h-7 w-7 items-end justify-center" aria-hidden="true">
                <div
                  className={`w-2.5 rounded-t-sm transition-all ${
                    row.spent <= 0
                      ? "bg-jade/15"
                      : isActive
                        ? "bg-white/90"
                        : isToday
                          ? "bg-jade"
                          : "bg-jade/55"
                  }`}
                  style={{ height: `${barH}px` }}
                />
              </div>
              {hasLog && (
                <span className={`mt-0.5 text-[8px] font-bold ${isActive ? "opacity-90" : "text-ink-faint"}`}>
                  {row.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {activeRow && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <p className="text-center text-[10px] font-semibold text-jade-deep">
            已篩選 {labelForDay(activeRow.dateId)}
            {activeRow.count > 0 ? ` · ${activeRow.count} 筆` : " · 零記帳"}
            · 再撳一次取消
          </p>
          {onPickEntryDate && (
            <button
              type="button"
              onClick={() => onPickEntryDate(activeRow.dateId)}
              className="rounded-lg border border-jade/25 bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep"
            >
              以呢日記帳
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function FilteredDayStepNavPanel({ trip, expenses, filterDate, setFilterDate }) {
  const todayId = toDateId(new Date());

  const nav = useMemo(() => {
    const dayId = filterDate !== "all" && filterDate ? filterDate : null;
    if (!dayId) return null;

    const ids = elapsedTripDateIds(trip);
    const idx = ids.indexOf(dayId);
    if (idx < 0) return null;

    const prevId = idx > 0 ? ids[idx - 1] : null;
    const nextId = idx < ids.length - 1 ? ids[idx + 1] : null;
    const spent = sumByDate(expenses, dayId);
    const count = expenses.filter((e) => e.date === dayId).length;

    return { dayId, prevId, nextId, idx, total: ids.length, spent, count };
  }, [trip, expenses, filterDate]);

  if (!isFeatureEnabled("filtered-day-step-nav")) return null;
  if (!nav || !setFilterDate) return null;

  function labelForDay(dateId) {
    if (dateId === todayId) return "今日";
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  function shortNavLabel(dateId) {
    if (dateId === todayId) return "今日";
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    const [, m, d] = dateId.split("-");
    return `${Number(m)}/${Number(d)}`;
  }

  const stepBtnClass =
    "flex min-h-11 min-w-[4.5rem] flex-col items-center justify-center rounded-xl border border-jade/15 bg-mist/80 px-2 py-1.5 text-xs font-bold transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-35";

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-r from-white via-mist/40 to-white px-2 py-2 shadow-[var(--shadow-soft)]">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={!nav.prevId}
          onClick={() => nav.prevId && setFilterDate(nav.prevId)}
          className={stepBtnClass}
          aria-label={nav.prevId ? `前一日 ${shortNavLabel(nav.prevId)}` : "已是旅程第一日"}
        >
          <span className="text-[10px] text-ink-faint">←</span>
          <span className="text-jade-deep">{nav.prevId ? shortNavLabel(nav.prevId) : "—"}</span>
        </button>
        <div className="min-w-0 flex-1 px-1 text-center">
          <p className="text-[9px] font-bold uppercase tracking-wider text-ink-faint">
            逐日翻帳 · 第 {nav.idx + 1}/{nav.total} 日
          </p>
          <p className="truncate text-sm font-extrabold text-ink">{labelForDay(nav.dayId)}</p>
          <p className="text-[10px] font-semibold text-jade-deep">
            {formatMoney(nav.spent, trip.targetCurrency)}
            {nav.count > 0 ? ` · ${nav.count} 筆` : " · 未記帳"}
          </p>
        </div>
        <button
          type="button"
          disabled={!nav.nextId}
          onClick={() => nav.nextId && setFilterDate(nav.nextId)}
          className={stepBtnClass}
          aria-label={nav.nextId ? `後一日 ${shortNavLabel(nav.nextId)}` : "已是最近一日"}
        >
          <span className="text-[10px] text-ink-faint">→</span>
          <span className="text-jade-deep">{nav.nextId ? shortNavLabel(nav.nextId) : "—"}</span>
        </button>
      </div>
    </div>
  );
}

export function FilteredDayBenchmarkPanel({ trip, expenses, filterDate, budget = 0 }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    if (filterDate === "all" || !filterDate) return null;
    const daySpent = sumByDate(expenses, filterDate);
    const dailyTotals = dailySpendTotalsInTrip(expenses, trip);
    const loggedDayCount = dailyTotals.length;
    const totalSpent = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const tripAvgLogged = loggedDayCount > 0 ? totalSpent / loggedDayCount : 0;
    const medianDay = median(dailyTotals);
    const allowance =
      budget > 0 ? dailyAllowanceForDate(expenses, trip, budget, filterDate) : null;
    const count = expenses.filter((e) => e.date === filterDate).length;
    return {
      dateId: filterDate,
      daySpent,
      tripAvgLogged,
      medianDay,
      allowance,
      loggedDayCount,
      count,
      vsAvg: daySpent - tripAvgLogged,
      vsMedian: daySpent - medianDay,
      vsAllowance: allowance != null ? daySpent - allowance : null,
    };
  }, [budget, expenses, filterDate, trip]);

  if (!isFeatureEnabled("filtered-day-benchmark")) return null;
  if (!stats || stats.loggedDayCount < 2) return null;

  const { dateId, daySpent, tripAvgLogged, medianDay, allowance, count, vsAvg, vsMedian, vsAllowance } =
    stats;

  function dayLabel(dateId) {
    if (dateId === todayId) return "今日";
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  const maxBar = Math.max(daySpent, tripAvgLogged, medianDay, allowance ?? 0, 1);
  const barPct = (v) => Math.max(6, Math.round((v / maxBar) * 100));

  let insight = `${dayLabel(dateId)}使費接近旅程典型節奏`;
  let insightClass = "text-ink-soft";
  if (daySpent === 0 && count === 0) {
    insight = `${dayLabel(dateId)}未有記帳，對照基於其他有記帳日`;
    insightClass = "text-ink-faint";
  } else if (medianDay > 0 && daySpent >= medianDay * 1.45) {
    insight = `比中位日多 ${formatMoney(vsMedian, trip.targetCurrency)}，屬偏高消費日`;
    insightClass = "text-coral";
  } else if (tripAvgLogged > 0 && daySpent >= tripAvgLogged * 1.35) {
    insight = `高過有記帳日平均 ${formatMoney(vsAvg, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (allowance != null && vsAllowance > 0) {
    insight = `超過當日建議上限 ${formatMoney(vsAllowance, trip.targetCurrency)}`;
    insightClass = "text-coral";
  } else if (medianDay > 0 && daySpent <= medianDay * 0.7 && daySpent > 0) {
    insight = `慳咗 ${formatMoney(-vsMedian, trip.targetCurrency)}，低過典型一日`;
    insightClass = "text-jade-deep";
  } else if (allowance != null && daySpent > 0 && vsAllowance <= 0) {
    insight = `喺當日建議上限內，仲剩 ${formatMoney(-vsAllowance, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f1f5f4]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日 vs 基準</p>
        <p className="text-[11px] font-bold text-jade-deep">
          {dayLabel(dateId)}
          {count > 0 ? ` · ${count} 筆` : ""}
        </p>
      </div>
      <p className="font-display text-xl font-black text-ink">{formatMoney(daySpent, trip.targetCurrency)}</p>
      <div className="mt-2.5 space-y-2">
        <div>
          <div className="flex items-center justify-between text-[10px] font-semibold text-ink-faint">
            <span>有記帳日平均（{stats.loggedDayCount} 日）</span>
            <span>{formatMoney(tripAvgLogged, trip.targetCurrency)}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${barPct(tripAvgLogged)}%` }} />
          </div>
        </div>
        <div>
          <div className="flex items-center justify-between text-[10px] font-semibold text-ink-faint">
            <span>旅程中位日</span>
            <span>{formatMoney(medianDay, trip.targetCurrency)}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-jade/40" style={{ width: `${barPct(medianDay)}%` }} />
          </div>
        </div>
        {allowance != null && (
          <div>
            <div className="flex items-center justify-between text-[10px] font-semibold text-ink-faint">
              <span>當日建議上限</span>
              <span>{formatMoney(allowance, trip.targetCurrency)}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className="h-full rounded-full border border-dashed border-jade/50 bg-jade/15"
                style={{ width: `${barPct(allowance)}%` }}
              />
            </div>
          </div>
        )}
        <div>
          <div className="flex items-center justify-between text-[10px] font-semibold text-jade-deep">
            <span>{dayLabel(dateId)}實際</span>
            <span>{formatMoney(daySpent, trip.targetCurrency)}</span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${
                vsMedian > 0 && daySpent > medianDay * 1.15
                  ? "bg-coral"
                  : daySpent > 0 && vsMedian < 0
                    ? "bg-jade"
                    : "bg-jade/75"
              }`}
              style={{ width: `${barPct(daySpent)}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayCategoryChips({ trip, expenses, filterDate, filterCategory, setFilterCategory }) {
  const todayId = toDateId(new Date());

  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const chips = useMemo(() => {
    if (!dayId) return [];
    const map = {};
    expenses
      .filter((e) => e.date === dayId)
      .forEach((e) => {
        map[e.categoryId] = (map[e.categoryId] || 0) + (Number(e.amount) || 0);
      });
    return EXPENSE_CATEGORIES.filter((c) => map[c.id] > 0)
      .map((c) => ({ ...c, value: map[c.id] }))
      .sort((a, b) => b.value - a.value);
  }, [dayId, expenses]);

  const dayTotal = useMemo(() => {
    if (!dayId) return 0;
    return expenses.filter((e) => e.date === dayId).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-category-chips")) return null;
  if (!dayId || dayId === todayId) return null;
  if (!chips.length) return null;

  const activeOnDay = filterCategory === "all" || chips.some((c) => c.id === filterCategory);

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  function handleChipClick(catId) {
    if (!setFilterCategory) return;
    setFilterCategory((prev) => (prev === catId ? "all" : catId));
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          {dayHeading(dayId)}分類 · 撳一下篩選
        </p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(dayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterCategory === "all" || !activeOnDay
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = dayTotal > 0 ? Math.round((c.value / dayTotal) * 100) : 0;
          const isActive = filterCategory === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : "text-jade-deep"}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterCategory !== "all" && activeOnDay && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{EXPENSE_CATEGORIES.find((c) => c.id === filterCategory)?.label || filterCategory}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

export function FilteredDayPrevComparePanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;
  const tripStart = trip.startDate;
  const tripEnd = trip.endDate || todayId;

  const stats = useMemo(() => {
    if (!dayId || dayId === todayId) return null;
    if (dayId < tripStart || dayId > tripEnd) return null;
    const prevId = shiftDateId(dayId, -1);
    if (prevId < tripStart) return null;

    const daySpent = sumByDate(expenses, dayId);
    const prevSpent = sumByDate(expenses, prevId);
    const delta = daySpent - prevSpent;
    const prevCount = expenses.filter((e) => e.date === prevId).length;
    const dayCount = expenses.filter((e) => e.date === dayId).length;

    let pctChange = null;
    if (prevSpent > 0) {
      pctChange = Math.round((delta / prevSpent) * 100);
    } else if (daySpent > 0) {
      pctChange = null;
    }

    const topShift = (() => {
      const mapDay = {};
      const mapPrev = {};
      expenses
        .filter((e) => e.date === dayId)
        .forEach((e) => {
          mapDay[e.categoryId] = (mapDay[e.categoryId] || 0) + (Number(e.amount) || 0);
        });
      expenses
        .filter((e) => e.date === prevId)
        .forEach((e) => {
          mapPrev[e.categoryId] = (mapPrev[e.categoryId] || 0) + (Number(e.amount) || 0);
        });
      let best = null;
      for (const cat of EXPENSE_CATEGORIES) {
        const d = (mapDay[cat.id] || 0) - (mapPrev[cat.id] || 0);
        if (!best || Math.abs(d) > Math.abs(best.delta)) {
          best = { cat, delta: d, dayVal: mapDay[cat.id] || 0, prevVal: mapPrev[cat.id] || 0 };
        }
      }
      return best && best.delta !== 0 ? best : null;
    })();

    return { dayId, prevId, daySpent, prevSpent, delta, pctChange, prevCount, dayCount, topShift };
  }, [dayId, todayId, tripStart, tripEnd, expenses]);

  if (!isFeatureEnabled("filtered-day-prev-compare")) return null;
  if (!stats) return null;

  const { dayId: dId, prevId, daySpent, prevSpent, delta, pctChange, prevCount, dayCount, topShift } = stats;

  function dayLabel(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  const maxBar = Math.max(daySpent, prevSpent, 1);
  const barPct = (v) => Math.max(6, Math.round((v / maxBar) * 100));

  let insight = "兩日使費相近";
  let insightClass = "text-ink-soft";
  if (prevSpent === 0 && daySpent === 0) {
    insight = "兩日都未有記帳";
    insightClass = "text-ink-faint";
  } else if (prevSpent === 0 && daySpent > 0) {
    insight = `${dayLabel(dId)}先開始有支出，前一日無記帳`;
    insightClass = "text-ink-soft";
  } else if (delta > 0 && pctChange != null && pctChange >= 35) {
    insight = `比前一日多 ${formatMoney(delta, trip.targetCurrency)}（+${pctChange}%），消費升溫`;
    insightClass = "text-coral";
  } else if (delta > 0) {
    insight = `比前一日多 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (delta < 0 && pctChange != null && pctChange <= -25) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}（${pctChange}%），收油成功`;
    insightClass = "text-jade-deep";
  } else if (delta < 0) {
    insight = `比前一日少 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#f0f9ff]/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日 vs 前一日</p>
        <p className="text-[11px] font-bold text-jade-deep">
          {dayLabel(dId)}
          {dayCount > 0 ? ` · ${dayCount} 筆` : ""}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">{dayLabel(prevId)}</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(prevSpent, trip.targetCurrency)}</p>
          {prevCount > 0 && <p className="text-[10px] text-ink-faint">{prevCount} 筆</p>}
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">{dayLabel(dId)}</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(daySpent, trip.targetCurrency)}</p>
          <p
            className={`text-[11px] font-bold ${
              delta > 0 ? "text-coral" : delta < 0 ? "text-jade" : "text-ink-faint"
            }`}
          >
            {delta === 0
              ? "持平"
              : delta > 0
                ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
                : `↓ ${formatMoney(-delta, trip.targetCurrency)}`}
            {pctChange != null && delta !== 0 ? ` · ${pctChange > 0 ? "+" : ""}${pctChange}%` : ""}
          </p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-14 shrink-0 truncate text-[9px] font-semibold text-ink-faint">{formatShortDate(prevId)}</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${barPct(prevSpent)}%` }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-14 shrink-0 truncate text-[9px] font-semibold text-jade-deep">{formatShortDate(dId)}</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > 0 ? "bg-coral/85" : delta < 0 ? "bg-jade" : "bg-jade/75"}`}
              style={{ width: `${barPct(daySpent)}%` }}
            />
          </div>
        </div>
      </div>
      {topShift && (
        <p className="mt-2 text-center text-[10px] font-semibold text-ink-soft">
          最大變化：
          <span className="text-ink">{topShift.cat.label}</span>
          {topShift.delta > 0 ? " +" : " "}
          {formatMoney(topShift.delta, trip.targetCurrency)}
        </p>
      )}
      <p className={`mt-1.5 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayCategoryShiftPanel({
  trip,
  expenses,
  filterDate,
  filterCategory,
  setFilterCategory,
}) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;
  const tripStart = trip.startDate;
  const tripEnd = trip.endDate || todayId;

  const ctx = useMemo(() => {
    if (!dayId || dayId === todayId) return null;
    if (dayId < tripStart || dayId > tripEnd) return null;
    const prevId = shiftDateId(dayId, -1);
    if (prevId < tripStart) return null;

    const dayMap = {};
    const prevMap = {};
    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (e.date === dayId) dayMap[e.categoryId] = (dayMap[e.categoryId] || 0) + amt;
      if (e.date === prevId) prevMap[e.categoryId] = (prevMap[e.categoryId] || 0) + amt;
    });
    const ids = new Set([...Object.keys(dayMap), ...Object.keys(prevMap)]);
    const rows = [...ids]
      .map((id) => {
        const meta = EXPENSE_CATEGORIES.find((c) => c.id === id);
        const dayVal = dayMap[id] || 0;
        const prevVal = prevMap[id] || 0;
        return {
          id,
          label: meta?.label || id,
          color: meta?.color || "#64748b",
          dayVal,
          prevVal,
          delta: dayVal - prevVal,
        };
      })
      .filter((r) => r.dayVal > 0 || r.prevVal > 0)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 5);

    return { dayId, prevId, rows };
  }, [dayId, todayId, tripStart, tripEnd, expenses]);

  if (!isFeatureEnabled("filtered-day-category-shift")) return null;
  if (!ctx || !ctx.rows.length) return null;

  const { dayId: dId, prevId, rows } = ctx;
  const hasPrev = rows.some((r) => r.prevVal > 0);
  const maxBar = Math.max(...rows.flatMap((r) => [r.dayVal, r.prevVal]), 1);
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";

  function dayLabel(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return formatShortDate(dateId);
  }

  function handleRowClick(catId) {
    if (!canFilter) return;
    setFilterCategory(filterCategory === catId ? "all" : catId);
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          篩選日分類變化 · vs 前一日
        </p>
        <p className="text-[11px] font-bold text-jade-deep">
          {dayLabel(dId)}
          {!hasPrev && <span className="ml-1 font-semibold text-ink-faint">· 前日無記帳</span>}
        </p>
      </div>
      <ul className="space-y-2.5">
        {rows.map((r) => {
          const dayW = Math.max(4, Math.round((r.dayVal / maxBar) * 100));
          const prevW = Math.max(4, Math.round((r.prevVal / maxBar) * 100));
          let deltaLabel = "—";
          let deltaClass = "text-ink-faint";
          if (r.delta > 0) {
            deltaLabel = `+${formatMoney(r.delta, trip.targetCurrency)}`;
            deltaClass = "text-coral";
          } else if (r.delta < 0) {
            deltaLabel = formatMoney(r.delta, trip.targetCurrency);
            deltaClass = "text-jade";
          } else if (r.dayVal > 0 && r.prevVal > 0) {
            deltaLabel = "持平";
          }
          const isActive = canFilter && filterCategory === r.id;
          return (
            <li key={r.id}>
              <button
                type="button"
                disabled={!canFilter}
                onClick={() => handleRowClick(r.id)}
                className={`w-full text-left transition active:scale-[0.99] ${canFilter ? "cursor-pointer" : "cursor-default"}`}
                aria-pressed={isActive}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-bold text-ink">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: r.color }} aria-hidden="true" />
                    <span className={`truncate ${isActive ? "text-jade-deep" : ""}`}>{r.label}</span>
                  </span>
                  <span className={`shrink-0 text-[11px] font-bold ${deltaClass}`}>{deltaLabel}</span>
                </div>
                <div className="mt-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="w-10 shrink-0 truncate text-[9px] font-semibold text-jade-deep">{dayLabel(dId)}</span>
                    <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-jade to-[#34d399] transition-all duration-500"
                        style={{ width: `${dayW}%` }}
                      />
                    </div>
                    <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-soft">
                      {r.dayVal > 0 ? formatMoney(r.dayVal, trip.targetCurrency) : "—"}
                    </span>
                  </div>
                  {hasPrev && (
                    <div className="flex items-center gap-2">
                      <span className="w-10 shrink-0 truncate text-[9px] font-semibold text-ink-faint">{dayLabel(prevId)}</span>
                      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
                        <div
                          className="h-full rounded-full bg-[#cbd5e1] transition-all duration-500"
                          style={{ width: `${prevW}%` }}
                        />
                      </div>
                      <span className="w-14 shrink-0 text-right text-[10px] font-semibold text-ink-faint">
                        {r.prevVal > 0 ? formatMoney(r.prevVal, trip.targetCurrency) : "—"}
                      </span>
                    </div>
                  )}
                </div>
              </button>
            </li>
          );
        })}
      </ul>
      {canFilter && filterCategory !== "all" && rows.some((r) => r.id === filterCategory) && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">撳分類列可篩選清單 · 再撳取消</p>
      )}
    </div>
  );
}

export function FilteredDayTripBudgetSharePanel({
  trip,
  expenses,
  budget = 0,
  filterDate,
  tripDaysCount = 1,
}) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const daySpent = useMemo(() => {
    if (!dayId) return 0;
    return sumByDate(expenses, dayId);
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-trip-budget-share") || budget <= 0) return null;
  if (!dayId || dayId === todayId) return null;

  const days = Math.max(1, tripDaysCount);
  const sharePct = daySpent > 0 ? (daySpent / budget) * 100 : 0;
  const fairDailyPct = 100 / days;
  const ratio = fairDailyPct > 0 && daySpent > 0 ? sharePct / fairDailyPct : 0;
  const barPct = Math.min(100, Math.max(daySpent > 0 ? 4 : 0, sharePct));
  const fairMarkerPct = Math.min(98, Math.max(2, fairDailyPct));

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  let badge = "未有記帳";
  let badgeClass = "bg-shell text-ink-soft";
  let barClass = "bg-gradient-to-r from-jade/40 to-jade/60";
  let insight = `平均一日約佔 ${fairDailyPct.toFixed(1)}% 總預算 · 補記後就睇到該日比重`;
  let insightClass = "text-ink-soft";

  if (daySpent > 0) {
    if (ratio >= 2) {
      badge = "偏高";
      badgeClass = "bg-coral/15 text-coral";
      barClass = "bg-gradient-to-r from-[#f97316] to-coral";
      insight = `${dayHeading(dayId)}已用 ${sharePct.toFixed(1)}% 總預算，約係平均一日嘅 ${ratio.toFixed(1)} 倍 · 回顧大額消費`;
      insightClass = "text-coral";
    } else if (ratio >= 1.25) {
      badge = "略高";
      badgeClass = "bg-[#fef3c7] text-[#b45309]";
      barClass = "bg-gradient-to-r from-[#f59e0b] to-jade";
      insight = `高過平均一日應佔（${fairDailyPct.toFixed(1)}%）· 呢日使費較集中`;
      insightClass = "text-[#b45309]";
    } else if (ratio <= 0.5) {
      badge = "慳住使";
      badgeClass = "bg-jade-soft text-jade-deep";
      barClass = "bg-gradient-to-r from-[#34d399] to-jade";
      insight = `只佔 ${sharePct.toFixed(1)}% 總預算 · 低於典型一日`;
      insightClass = "text-jade-deep";
    } else {
      badge = "正常";
      badgeClass = "bg-jade-soft text-jade-deep";
      barClass = "bg-gradient-to-r from-jade to-jade-deep";
      insight = `接近平均一日應佔 ${fairDailyPct.toFixed(1)}% · 節奏健康`;
      insightClass = "text-jade";
    }
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-mist/80 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          {dayHeading(dayId)}佔旅程預算
        </p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div>
          <p className="font-display text-3xl font-black leading-none text-jade-deep">
            {daySpent > 0 ? `${sharePct.toFixed(1)}%` : "—"}
          </p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">
            {daySpent > 0
              ? `${formatMoney(daySpent, trip.targetCurrency)} · 總預算 ${formatMoney(budget, trip.targetCurrency)}`
              : `總預算 ${formatMoney(budget, trip.targetCurrency)} · ${days} 日行程`}
          </p>
        </div>
        {daySpent > 0 && (
          <p className="text-right text-[11px] font-bold text-ink-soft">
            平均一日
            <br />
            <span className="font-display text-lg text-jade-deep">{fairDailyPct.toFixed(1)}%</span>
          </p>
        )}
      </div>
      <div className="relative mt-2.5 h-2.5 overflow-hidden rounded-full bg-jade/10">
        <div className={`absolute inset-y-0 left-0 rounded-full transition-all ${barClass}`} style={{ width: `${barPct}%` }} />
        <div
          className="absolute inset-y-0 w-0.5 bg-ink/20"
          style={{ left: `${fairMarkerPct}%` }}
          title={`平均一日應佔約 ${fairDailyPct.toFixed(1)}%`}
          aria-hidden="true"
        />
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayBiggestEntryPanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const stats = useMemo(() => {
    if (!dayId) return null;
    const dayEntries = expenses.filter((e) => e.date === dayId);
    if (!dayEntries.length) return null;

    const top = dayEntries.reduce((best, e) => {
      const amt = Number(e.amount) || 0;
      if (!best || amt > Number(best.amount)) return e;
      return best;
    }, null);
    if (!top) return null;

    const dayTotal = sumByDate(expenses, dayId);
    const topAmount = Number(top.amount) || 0;
    const share = dayTotal > 0 ? (topAmount / dayTotal) * 100 : 0;
    const cat = EXPENSE_CATEGORIES.find((c) => c.id === top.categoryId);
    const entryCount = dayEntries.length;

    return { top, dayTotal, topAmount, share, cat, entryCount, dayId };
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-biggest-entry")) return null;
  if (!stats || !dayId || dayId === todayId) return null;

  const { top, dayTotal, topAmount, share, cat, entryCount } = stats;
  const meta = expenseMetaLine(top);
  const isDominant = share >= 55 && entryCount >= 2;

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  let insight =
    entryCount === 1 ? `${dayHeading(dayId)}只得一筆，就係呢個數` : `佔該日使費 ${Math.round(share)}%`;
  let insightClass = "text-ink-soft";
  if (isDominant) {
    insight = `${dayHeading(dayId)} ${Math.round(share)}% 使費集中喺呢一筆 · 回顧大額`;
    insightClass = "text-[#b45309]";
  } else if (share >= 40 && entryCount >= 3) {
    insight = "當日有幾筆細項，呢筆係最大頭";
    insightClass = "text-jade-deep";
  }

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isDominant
          ? "border-coral/25 bg-gradient-to-br from-[#fff5f3]/95 to-white"
          : "border-jade/15 bg-gradient-to-br from-white to-jade-soft/25"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日最大單筆</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-ink-soft">
          {dayHeading(dayId)} · {entryCount} 筆 · {formatMoney(dayTotal, trip.targetCurrency)}
        </span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-lg font-black text-white shadow-sm"
          style={{ backgroundColor: cat?.color || "#0d9488" }}
          aria-hidden
        >
          {(cat?.label || "?").slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-2xl font-black leading-none text-ink">
            {formatMoney(topAmount, trip.targetCurrency)}
          </p>
          <p className="mt-1 truncate text-sm font-semibold text-ink">
            {cat?.label || "其他"}
            {top.note ? ` · ${top.note}` : ""}
          </p>
          {meta && <p className="mt-0.5 truncate text-[10px] font-semibold text-ink-faint">{meta}</p>}
        </div>
        {entryCount >= 2 && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] font-semibold text-ink-faint">佔當日</p>
            <p className={`font-display text-xl font-black ${isDominant ? "text-coral" : "text-jade-deep"}`}>
              {Math.round(share)}%
            </p>
          </div>
        )}
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayAvgPerEntryPanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const stats = useMemo(() => {
    if (!dayId) return null;
    const dayEntries = expenses.filter((e) => e.date === dayId);
    const dayCount = dayEntries.length;
    const daySpent = dayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const dayAvgPerEntry = dayCount > 0 ? daySpent / dayCount : 0;

    const allWithAmount = expenses.filter((e) => (Number(e.amount) || 0) > 0);
    const totalCount = allWithAmount.length;
    const totalSpent = allWithAmount.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const tripAvgPerEntry = totalCount > 0 ? totalSpent / totalCount : 0;

    const loggedDates = new Set(expenses.map((e) => e.date).filter(Boolean));
    const avgEntriesOnLoggedDays =
      loggedDates.size > 0
        ? expenses.filter((e) => loggedDates.has(e.date)).length / loggedDates.size
        : 0;

    return {
      dayCount,
      daySpent,
      dayAvgPerEntry,
      tripAvgPerEntry,
      totalCount,
      avgEntriesOnLoggedDays,
    };
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-avg-per-entry")) return null;
  if (!stats || !dayId || dayId === todayId || stats.dayCount === 0) return null;
  if (stats.totalCount < 2) return null;

  const { dayCount, daySpent, dayAvgPerEntry, tripAvgPerEntry, avgEntriesOnLoggedDays } = stats;
  const entryDelta = dayCount - avgEntriesOnLoggedDays;
  const avgDelta = dayAvgPerEntry - tripAvgPerEntry;
  const avgRatio = tripAvgPerEntry > 0 ? dayAvgPerEntry / tripAvgPerEntry : 0;

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  let insight = `${dayHeading(dayId)}每筆使費接近旅程平均`;
  let insightClass = "text-ink-soft";
  if (entryDelta >= 2 && avgRatio <= 1.15) {
    insight = `筆數多過典型 ${Math.round(entryDelta)} 筆，偏向細碎消費日`;
    insightClass = "text-[#b45309]";
  } else if (dayCount <= 2 && daySpent > 0 && avgRatio >= 1.4) {
    insight = `少筆但每筆大，平均每筆高 ${formatMoney(avgDelta, trip.targetCurrency)}`;
    insightClass = "text-coral";
  } else if (avgRatio >= 1.35 && tripAvgPerEntry > 0) {
    insight = `每筆比旅程平均大 ${Math.round((avgRatio - 1) * 100)}%，留意大額`;
    insightClass = "text-[#b45309]";
  } else if (avgRatio <= 0.75 && dayCount >= 3) {
    insight = "多筆細項為主，平均每筆低過旅程慣常";
    insightClass = "text-jade-deep";
  } else if (entryDelta <= -1.5 && dayCount > 0) {
    insight = "筆數少於有記帳日平均，可能係大單集中日";
    insightClass = "text-jade-deep";
  }

  const maxBar = Math.max(dayAvgPerEntry, tripAvgPerEntry, 1);
  const barPct = (v) => Math.max(8, Math.round((v / maxBar) * 100));

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-[#eef6f4]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日每筆平均</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          {dayHeading(dayId)} · {dayCount} 筆
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <div className="rounded-xl bg-white/90 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-ink-faint">該日平均每筆</p>
          <p className="font-display text-2xl font-black text-ink">{formatMoney(dayAvgPerEntry, trip.targetCurrency)}</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
            當日共 {formatMoney(daySpent, trip.targetCurrency)}
          </p>
        </div>
        <div className="rounded-xl bg-white/90 px-2.5 py-2">
          <p className="text-[10px] font-semibold text-ink-faint">旅程平均每筆</p>
          <p className="font-display text-2xl font-black text-jade-deep">{formatMoney(tripAvgPerEntry, trip.targetCurrency)}</p>
          <p className="mt-0.5 text-[10px] font-semibold text-ink-soft">
            有記帳日約 {avgEntriesOnLoggedDays.toFixed(1)} 筆／日
          </p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div>
          <div className="flex items-center justify-between text-[10px] font-semibold text-ink-faint">
            <span>旅程平均</span>
            <span>{formatMoney(tripAvgPerEntry, trip.targetCurrency)}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${barPct(tripAvgPerEntry)}%` }} />
          </div>
        </div>
        <div>
          <div className="flex items-center justify-between text-[10px] font-semibold text-jade-deep">
            <span>{dayHeading(dayId)}</span>
            <span>{formatMoney(dayAvgPerEntry, trip.targetCurrency)}</span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${
                avgRatio >= 1.35 ? "bg-coral" : avgRatio <= 0.8 ? "bg-jade" : "bg-jade/75"
              }`}
              style={{ width: `${barPct(dayAvgPerEntry)}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayCategoryLeaderPanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const stats = useMemo(() => {
    if (!dayId) return null;
    const dayEntries = expenses.filter((e) => e.date === dayId);
    const dayTotal = dayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    if (dayTotal <= 0) return null;

    const dayMap = {};
    dayEntries.forEach((e) => {
      dayMap[e.categoryId] = (dayMap[e.categoryId] || 0) + (Number(e.amount) || 0);
    });
    const ranked = EXPENSE_CATEGORIES.filter((c) => (dayMap[c.id] || 0) > 0)
      .map((c) => ({ ...c, value: dayMap[c.id] }))
      .sort((a, b) => b.value - a.value);
    if (!ranked.length) return null;

    const leader = ranked[0];
    const runnerUp = ranked[1] ?? null;
    const tripTotal = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const tripCatTotal = expenses
      .filter((e) => e.categoryId === leader.id)
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const dayShare = dayTotal > 0 ? leader.value / dayTotal : 0;
    const tripShare = tripTotal > 0 ? tripCatTotal / tripTotal : 0;
    const entryCount = dayEntries.length;

    return {
      leader,
      runnerUp,
      dayTotal,
      dayShare,
      tripShare,
      tripCatTotal,
      entryCount,
      categoryCount: ranked.length,
    };
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-category-leader")) return null;
  if (!stats || !dayId || dayId === todayId) return null;

  const { leader, runnerUp, dayTotal, dayShare, tripShare, entryCount, categoryCount } = stats;
  const dayPct = Math.round(dayShare * 100);
  const tripPct = Math.round(tripShare * 100);
  const isThemeDay = dayPct >= 50 && dayShare >= tripShare * 1.35;
  const runnerPct =
    runnerUp && dayTotal > 0 ? Math.round((runnerUp.value / dayTotal) * 100) : 0;

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  let insight = `${dayHeading(dayId)}以「${leader.label}」為主（${dayPct}%）`;
  let insightClass = "text-ink-soft";
  if (isThemeDay && tripPct > 0) {
    const lift = Math.round(((dayShare - tripShare) / tripShare) * 100);
    insight = `典型「${leader.label}日」· 佔比高過全程 ${lift > 0 ? lift : 0}%`;
    insightClass = "text-[#b45309]";
  } else if (categoryCount >= 3 && dayPct <= 45) {
    insight = `分類較分散 · 次位「${runnerUp?.label}」${runnerPct}%`;
    insightClass = "text-jade-deep";
  } else if (tripPct > 0 && dayShare < tripShare * 0.75) {
    insight = `當日「${leader.label}」低過旅程慣常佔比，其他類別較活躍`;
    insightClass = "text-jade";
  } else if (runnerUp && dayPct - runnerPct <= 12) {
    insight = `「${leader.label}」同「${runnerUp.label}」接近，混合消費日`;
    insightClass = "text-ink-soft";
  }

  const barPct = Math.max(8, Math.min(100, dayPct));

  return (
    <div
      className={`rounded-2xl border px-3 py-2.5 shadow-[var(--shadow-soft)] ${
        isThemeDay
          ? "border-amber-300/40 bg-gradient-to-br from-[#fffbeb]/95 to-white"
          : "border-jade/15 bg-gradient-to-br from-white to-[#f0f7f5]/90"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日主導分類</p>
        <span className="rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          {dayHeading(dayId)} · {entryCount} 筆
        </span>
      </div>
      <div className="mt-2 flex items-start gap-3">
        <div
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-lg font-black text-white shadow-sm"
          style={{ backgroundColor: leader.color }}
          aria-hidden
        >
          {leader.label.slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-display text-xl font-black text-ink">{leader.label}</p>
          <p className="mt-0.5 text-sm font-semibold text-ink-soft">
            {formatMoney(leader.value, trip.targetCurrency)}
            <span className="text-ink-faint"> · 佔當日 {dayPct}%</span>
          </p>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${barPct}%`, backgroundColor: leader.color }}
            />
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] font-semibold text-ink-faint">全程佔比</p>
          <p className="font-display text-lg font-black text-jade-deep">{tripPct}%</p>
        </div>
      </div>
      {runnerUp && (
        <p className="mt-2 text-[10px] font-semibold text-ink-faint">
          次位 {runnerUp.label} · {formatMoney(runnerUp.value, trip.targetCurrency)}（{runnerPct}%）
        </p>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayPaymentChips({
  trip,
  expenses,
  filterDate,
  filterPaymentMethod,
  setFilterPaymentMethod,
}) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const chips = useMemo(() => {
    if (!dayId) return [];
    const map = {};
    expenses
      .filter((e) => e.date === dayId)
      .forEach((e) => {
        const key = normalizePaymentMethod(e.paymentMethod);
        map[key] = (map[key] || 0) + (Number(e.amount) || 0);
      });
    return ["cash", "card"]
      .filter((id) => map[id] > 0)
      .map((id) => ({
        id,
        label: paymentMethodLabel(id),
        value: map[id],
        ...PAYMENT_CHIP_META[id],
      }))
      .sort((a, b) => b.value - a.value);
  }, [dayId, expenses]);

  const dayTotal = useMemo(() => {
    if (!dayId) return 0;
    return expenses.filter((e) => e.date === dayId).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-payment-chips")) return null;
  if (!dayId || dayId === todayId || !chips.length) return null;

  const activeOnDay =
    filterPaymentMethod === "all" || chips.some((c) => c.id === filterPaymentMethod);

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  function handleChipClick(methodId) {
    if (!setFilterPaymentMethod) return;
    setFilterPaymentMethod((prev) => (prev === methodId ? "all" : methodId));
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          {dayHeading(dayId)}付款 · 撳一下篩選
        </p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(dayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterPaymentMethod === "all" || !activeOnDay
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = dayTotal > 0 ? Math.round((c.value / dayTotal) * 100) : 0;
          const isActive = filterPaymentMethod === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true">{c.emoji}</span>
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : c.accent}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterPaymentMethod !== "all" && activeOnDay && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{paymentMethodLabel(filterPaymentMethod)}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

export function FilteredDayPayerChips({ trip, expenses, filterDate, filterPayer, setFilterPayer }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const chips = useMemo(() => {
    if (!dayId) return [];
    const map = {};
    expenses
      .filter((e) => e.date === dayId)
      .forEach((e) => {
        const normalized = normalizeExpensePayer(e);
        const key = normalized.payer || DEFAULT_PAYER_ID;
        map[key] = (map[key] || 0) + (Number(e.amount) || 0);
      });
    return Object.entries(map)
      .map(([id, value]) => ({
        id,
        label: payerLabel(id),
        value,
        dot: PAYER_CHIP_META[id]?.dot ?? DEFAULT_PAYER_DOT,
      }))
      .sort((a, b) => b.value - a.value);
  }, [dayId, expenses]);

  const dayTotal = useMemo(() => {
    if (!dayId) return 0;
    return expenses.filter((e) => e.date === dayId).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  }, [dayId, expenses]);

  if (!isFeatureEnabled("filtered-day-payer-chips")) return null;
  if (!dayId || dayId === todayId || chips.length < 2) return null;

  const activeOnDay = filterPayer === "all" || chips.some((c) => c.id === filterPayer);

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  function handleChipClick(payerKey) {
    if (!setFilterPayer) return;
    if (payerKey === "all") {
      setFilterPayer("all");
      return;
    }
    setFilterPayer((prev) => (prev === payerKey ? "all" : payerKey));
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-white/90 p-3 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">
          {dayHeading(dayId)}付款人 · 撳一下篩選
        </p>
        <p className="text-[11px] font-bold text-jade-deep">{formatMoney(dayTotal, trip.targetCurrency)}</p>
      </div>
      <div className="expense-chip-row">
        <button
          type="button"
          onClick={() => handleChipClick("all")}
          className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
            filterPayer === "all" || !activeOnDay
              ? "badge-active border-transparent"
              : "border-jade/15 bg-mist text-ink-soft"
          }`}
        >
          全部
        </button>
        {chips.map((c) => {
          const share = dayTotal > 0 ? Math.round((c.value / dayTotal) * 100) : 0;
          const isActive = filterPayer === c.id;
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => handleChipClick(c.id)}
              className={`shrink-0 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: c.dot }} aria-hidden="true" />
                <span>{c.label}</span>
                <span className={isActive ? "opacity-90" : "text-jade-deep"}>{formatMoney(c.value, trip.targetCurrency)}</span>
                <span className={`text-[10px] ${isActive ? "opacity-75" : "text-ink-faint"}`}>{share}%</span>
              </span>
            </button>
          );
        })}
      </div>
      {filterPayer !== "all" && activeOnDay && (
        <p className="mt-2 text-center text-[10px] font-semibold text-jade-deep">
          已篩選「{payerLabel(filterPayer)}」· 再撳一次取消
        </p>
      )}
    </div>
  );
}

export function FilteredDayBudgetResultPanel({ trip, expenses, filterDate, budget = 0 }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const stats = useMemo(() => {
    if (budget <= 0 || !dayId || dayId === todayId) return null;
    const tripStart = trip.startDate;
    const tripEnd = trip.endDate || todayId;
    if (dayId < tripStart || dayId > tripEnd) return null;

    const status = underBudgetDayStatus(expenses, trip, budget, dayId);
    if (!status) return null;

    const streakThrough = underBudgetStreakThrough(expenses, trip, budget, dayId);
    const usedPct =
      status.allowance > 0 ? Math.min(100, Math.round((status.spent / status.allowance) * 100)) : null;
    const count = expenses.filter((e) => e.date === dayId).length;

    return { ...status, streakThrough, usedPct, count };
  }, [budget, dayId, todayId, trip, expenses]);

  if (!isFeatureEnabled("filtered-day-budget-result")) return null;
  if (!stats) return null;

  const { dateId, spent, allowance, under, delta, streakThrough, usedPct, count } = stats;

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  const badgeLabel = under ? "預算內" : "超支日";
  const badgeClass = under
    ? "border-jade/25 bg-jade/10 text-jade-deep"
    : "border-coral/30 bg-coral/10 text-coral";

  let insight = under
    ? `喺當日建議上限內，仲剩 ${formatMoney(delta, trip.targetCurrency)}`
    : `超過當日建議上限 ${formatMoney(-delta, trip.targetCurrency)}`;
  let insightClass = under ? "text-jade-deep" : "text-coral";
  if (spent === 0 && count === 0) {
    insight = "該日未有記帳，建議上限僅供對照";
    insightClass = "text-ink-faint";
  } else if (under && streakThrough >= 3) {
    insight = `截至${dayHeading(dateId)}，連續 ${streakThrough} 日喺建議上限內 🎉`;
    insightClass = "text-jade-deep";
  } else if (under && streakThrough >= 2) {
    insight = `連續第 ${streakThrough} 日守預算，保持節奏`;
    insightClass = "text-jade";
  } else if (!under && allowance > 0 && spent / allowance >= 1.35) {
    insight = `使咗建議上限 ${usedPct}%，屬明顯超支日`;
    insightClass = "text-coral";
  }

  const barPct = allowance > 0 ? Math.min(100, Math.max(6, usedPct ?? 0)) : 0;
  const capPct =
    allowance > 0 && spent > allowance
      ? Math.min(100, Math.round((allowance / spent) * 100))
      : barPct;

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#ecfdf5]/70 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日預算達標</p>
          <p className="text-[11px] font-bold text-jade-deep">
            {dayHeading(dateId)}
            {count > 0 ? ` · ${count} 筆` : ""}
          </p>
        </div>
        <span
          className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide ${badgeClass}`}
        >
          {badgeLabel}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">當日建議上限</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(allowance, trip.targetCurrency)}</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-ink-faint">實際使費</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(spent, trip.targetCurrency)}</p>
          {usedPct != null && spent > 0 && (
            <p className={`text-[11px] font-bold ${under ? "text-jade" : "text-coral"}`}>
              {under ? "仲剩" : "超出"} {formatMoney(Math.abs(delta), trip.targetCurrency)}
              {usedPct != null ? ` · ${usedPct}%` : ""}
            </p>
          )}
        </div>
      </div>
      {allowance > 0 && spent > 0 && (
        <div className="mt-2.5">
          <div className="flex items-center justify-between text-[9px] font-semibold text-ink-faint">
            <span>已用 vs 建議上限</span>
            <span>{usedPct}%</span>
          </div>
          <div className="relative mt-1 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${under ? "bg-jade" : "bg-coral/90"}`}
              style={{ width: `${under ? barPct : 100}%` }}
            />
            {!under && capPct < 100 && (
              <div
                className="absolute inset-y-0 left-0 rounded-full border-r-2 border-dashed border-jade/60 bg-jade/20"
                style={{ width: `${capPct}%` }}
                title="建議上限"
              />
            )}
          </div>
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDayWeekdayBenchmarkPanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const stats = useMemo(() => {
    if (!dayId || dayId === todayId) return null;
    const tripStart = trip.startDate;
    const tripEnd = trip.endDate || todayId;
    if (dayId < tripStart || dayId > tripEnd) return null;

    const targetWd = weekdayIndex(dayId);
    const peerDates = elapsedTripDateIds(trip).filter((d) => d !== dayId && weekdayIndex(d) === targetWd);
    if (peerDates.length === 0) return null;

    const daySpent = sumByDate(expenses, dayId);
    const peerTotals = peerDates.map((d) => sumByDate(expenses, d));
    const peerSum = peerTotals.reduce((s, v) => s + v, 0);
    const peerAvg = peerSum / peerDates.length;
    const delta = daySpent - peerAvg;
    let pctChange = null;
    if (peerAvg > 0) {
      pctChange = Math.round((delta / peerAvg) * 100);
    } else if (daySpent > 0) {
      pctChange = null;
    }

    const loggedPeerCount = peerTotals.filter((v) => v > 0).length;
    const dayCount = expenses.filter((e) => e.date === dayId).length;

    return {
      dayId,
      daySpent,
      peerAvg,
      delta,
      pctChange,
      peerDates,
      peerCount: peerDates.length,
      loggedPeerCount,
      dayCount,
      weekday: weekdayLabel(dayId),
    };
  }, [dayId, todayId, trip, expenses]);

  if (!isFeatureEnabled("filtered-day-weekday-benchmark")) return null;
  if (!stats) return null;

  const { dayId: dId, daySpent, peerAvg, delta, pctChange, peerCount, loggedPeerCount, dayCount, weekday } =
    stats;

  function dayHeading(dateId) {
    const y = shiftDateId(todayId, -1);
    if (dateId === y) return "昨日";
    return `${formatShortDate(dateId)}（週${weekdayLabel(dateId)}）`;
  }

  const maxBar = Math.max(daySpent, peerAvg, 1);
  const barPct = (v) => Math.max(6, Math.round((v / maxBar) * 100));

  let insight = `週${weekday}使費接近旅程其他週${weekday}平均`;
  let insightClass = "text-ink-soft";
  if (daySpent === 0 && peerAvg === 0) {
    insight = `週${weekday}都未有記帳，對照其他 ${peerCount} 個週${weekday}`;
    insightClass = "text-ink-faint";
  } else if (peerAvg === 0 && daySpent > 0) {
    insight = `其他 ${peerCount} 個週${weekday}未記帳，${dayHeading(dId)}先有支出`;
    insightClass = "text-ink-soft";
  } else if (delta > 0 && pctChange != null && pctChange >= 35) {
    insight = `高過其他週${weekday}平均 ${formatMoney(delta, trip.targetCurrency)}（+${pctChange}%），屬偏高`;
    insightClass = "text-coral";
  } else if (delta > 0) {
    insight = `多過其他週${weekday}平均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (delta < 0 && pctChange != null && pctChange <= -25) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}（${pctChange}%），低過典型週${weekday}`;
    insightClass = "text-jade-deep";
  } else if (delta < 0) {
    insight = `少過其他週${weekday}平均 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  return (
    <div className="rounded-2xl border border-[#dbeafe]/80 bg-gradient-to-br from-white to-[#eff6ff]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日 vs 同週{weekday}平均</p>
        <p className="text-[11px] font-bold text-jade-deep">
          {dayHeading(dId)}
          {dayCount > 0 ? ` · ${dayCount} 筆` : ""}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">
            其他 {peerCount} 個週{weekday}日均
            {loggedPeerCount > 0 && loggedPeerCount < peerCount
              ? `（${loggedPeerCount} 日有記帳）`
              : ""}
          </p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(peerAvg, trip.targetCurrency)}</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">{dayHeading(dId)}</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(daySpent, trip.targetCurrency)}</p>
          <p
            className={`text-[11px] font-bold ${
              delta > 0 ? "text-coral" : delta < 0 ? "text-jade" : "text-ink-faint"
            }`}
          >
            {delta === 0
              ? "持平"
              : delta > 0
                ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
                : `↓ ${formatMoney(-delta, trip.targetCurrency)}`}
            {pctChange != null && delta !== 0 ? ` · ${pctChange > 0 ? "+" : ""}${pctChange}%` : ""}
          </p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0 truncate text-[9px] font-semibold text-ink-faint">週{weekday}平均</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${barPct(peerAvg)}%` }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0 truncate text-[9px] font-semibold text-jade-deep">{formatShortDate(dId)}</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > 0 ? "bg-coral/85" : delta < 0 ? "bg-jade" : "bg-jade/75"}`}
              style={{ width: `${barPct(daySpent)}%` }}
            />
          </div>
        </div>
      </div>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function TodayWeekdayTripBenchmarkPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripStart = trip.startDate;
    const tripEnd = trip.endDate || todayId;
    if (!tripStart || todayId < tripStart || todayId > tripEnd) return null;

    const targetWd = weekdayIndex(todayId);
    const peerDates = elapsedTripDateIds(trip).filter((d) => d !== todayId && weekdayIndex(d) === targetWd);
    if (peerDates.length === 0) return null;

    const todaySpent = sumByDate(expenses, todayId);
    const peerTotals = peerDates.map((d) => sumByDate(expenses, d));
    const peerSum = peerTotals.reduce((s, v) => s + v, 0);
    const peerAvg = peerSum / peerDates.length;
    const delta = todaySpent - peerAvg;
    let pctChange = null;
    if (peerAvg > 0) {
      pctChange = Math.round((delta / peerAvg) * 100);
    }

    const loggedPeerCount = peerTotals.filter((v) => v > 0).length;
    const todayCount = expenses.filter((e) => e.date === todayId).length;
    const peerSamples = peerDates
      .map((dateId, i) => ({ dateId, value: peerTotals[i] ?? 0 }))
      .sort((a, b) => a.dateId.localeCompare(b.dateId));

    return {
      todaySpent,
      peerAvg,
      delta,
      pctChange,
      peerCount: peerDates.length,
      loggedPeerCount,
      todayCount,
      weekday: weekdayLabel(todayId),
      peerSamples,
    };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-weekday-trip-benchmark")) return null;
  if (!stats) return null;

  const { todaySpent, peerAvg, delta, pctChange, peerCount, loggedPeerCount, todayCount, weekday, peerSamples } =
    stats;

  const maxBar = Math.max(todaySpent, peerAvg, 1);
  const barPct = (v) => Math.max(6, Math.round((v / maxBar) * 100));

  let insight = `週${weekday}使費接近旅程其他週${weekday}平均`;
  let insightClass = "text-ink-soft";
  if (todaySpent === 0 && peerAvg === 0) {
    insight = `其他 ${peerCount} 個週${weekday}都未有記帳，今日可開始對照`;
    insightClass = "text-ink-faint";
  } else if (peerAvg === 0 && todaySpent > 0) {
    insight = `其他 ${peerCount} 個週${weekday}未記帳，今日係第一個有支出嘅同週幾`;
    insightClass = "text-ink-soft";
  } else if (delta > 0 && pctChange != null && pctChange >= 35) {
    insight = `高過其他週${weekday}平均 ${formatMoney(delta, trip.targetCurrency)}（+${pctChange}%），今日偏高`;
    insightClass = "text-coral";
  } else if (delta > 0) {
    insight = `多過其他週${weekday}平均 ${formatMoney(delta, trip.targetCurrency)}`;
    insightClass = "text-[#b45309]";
  } else if (delta < 0 && pctChange != null && pctChange <= -25) {
    insight = `慳咗 ${formatMoney(-delta, trip.targetCurrency)}（${pctChange}%），低過典型週${weekday}`;
    insightClass = "text-jade-deep";
  } else if (delta < 0) {
    insight = `少過其他週${weekday}平均 ${formatMoney(-delta, trip.targetCurrency)}`;
    insightClass = "text-jade";
  }

  return (
    <div className="rounded-2xl border border-[#dbeafe]/80 bg-gradient-to-br from-white to-[#eff6ff]/90 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日 vs 同週{weekday}平均</p>
        <p className="text-[11px] font-bold text-jade-deep">
          今日
          {todayCount > 0 ? ` · ${todayCount} 筆` : ""}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">
            其他 {peerCount} 個週{weekday}日均
            {loggedPeerCount > 0 && loggedPeerCount < peerCount
              ? `（${loggedPeerCount} 日有記帳）`
              : ""}
          </p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(peerAvg, trip.targetCurrency)}</p>
        </div>
        <div className="text-right">
          <p className="text-[10px] font-semibold text-jade-deep">今日</p>
          <p className="font-display text-lg font-black text-ink">{formatMoney(todaySpent, trip.targetCurrency)}</p>
          <p
            className={`text-[11px] font-bold ${
              delta > 0 ? "text-coral" : delta < 0 ? "text-jade" : "text-ink-faint"
            }`}
          >
            {delta === 0
              ? "持平"
              : delta > 0
                ? `↑ ${formatMoney(delta, trip.targetCurrency)}`
                : `↓ ${formatMoney(-delta, trip.targetCurrency)}`}
            {pctChange != null && delta !== 0 ? ` · ${pctChange > 0 ? "+" : ""}${pctChange}%` : ""}
          </p>
        </div>
      </div>
      <div className="mt-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0 truncate text-[9px] font-semibold text-ink-faint">週{weekday}平均</span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div className="h-full rounded-full bg-ink-faint/35" style={{ width: `${barPct(peerAvg)}%` }} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0 truncate text-[9px] font-semibold text-jade-deep">今日</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full ${delta > 0 ? "bg-coral/85" : delta < 0 ? "bg-jade" : "bg-jade/75"}`}
              style={{ width: `${barPct(todaySpent)}%` }}
            />
          </div>
        </div>
      </div>
      {peerSamples.length > 0 && loggedPeerCount > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1">
          {peerSamples.map((sample) => (
            <span
              key={sample.dateId}
              className={`rounded-lg px-1.5 py-0.5 text-[9px] font-semibold ${
                sample.value > 0 ? "bg-white/90 text-ink-soft" : "bg-shell/70 text-ink-faint"
              }`}
              title={`${formatShortDate(sample.dateId)} · ${formatMoney(sample.value, trip.targetCurrency)}`}
            >
              {formatShortDate(sample.dateId)}
              {sample.value > 0 ? ` ${formatMoney(sample.value, trip.targetCurrency)}` : " ·"}
            </span>
          ))}
        </div>
      )}
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function FilteredDaySevenDayWindowPanel({ trip, expenses, filterDate }) {
  const todayId = toDateId(new Date());
  const dayId = filterDate !== "all" && filterDate ? filterDate : null;

  const windowStats = useMemo(() => {
    if (!dayId || dayId === todayId) return null;
    const tripStart = trip.startDate;
    const tripEnd = trip.endDate || todayId;
    if (dayId < tripStart || dayId > tripEnd) return null;

    const sparkDays = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const dateId = shiftDateId(dayId, -offset);
      if (dateId < tripStart) continue;
      sparkDays.push({ dateId, value: sumByDate(expenses, dateId) });
    }
    if (!sparkDays.length) return null;

    const values = sparkDays.map((d) => d.value);
    const dateIds = sparkDays.map((d) => d.dateId);
    const endVal = values[values.length - 1] ?? 0;
    const avg = values.reduce((s, v) => s + v, 0) / values.length;
    const peak = Math.max(...values, 0);
    const peakIdx = values.indexOf(peak);
    const hasAny = values.some((v) => v > 0);

    return { sparkDays, values, dateIds, endVal, avg, peak, peakIdx, hasAny, dayId };
  }, [dayId, todayId, trip, expenses]);

  if (!isFeatureEnabled("filtered-day-seven-day-window")) return null;
  if (!windowStats) return null;

  const { values, dateIds, endVal, avg, peak, peakIdx, hasAny, dayId: dId } = windowStats;
  if (!hasAny) return null;

  const endLabel = `${formatShortDate(dId)}（週${weekdayLabel(dId)}）`;
  const endAxis = formatShortDate(dId);

  let caption = "窗口內使費平穩";
  if (peak > 0 && peakIdx === values.length - 1) {
    caption = `篩選日係窗口最高，使咗 ${formatMoney(peak, trip.targetCurrency)}`;
  } else if (peak > 0) {
    caption = `窗口最高係 ${formatShortDate(dateIds[peakIdx])}（${formatMoney(peak, trip.targetCurrency)}），篩選日 ${formatMoney(endVal, trip.targetCurrency)}`;
  }

  const windowLen = values.length;
  const avgLabel = windowLen >= 7 ? "7 日" : `${windowLen} 日`;

  return (
    <div className="rounded-2xl border border-jade/15 bg-gradient-to-br from-white to-[#ecfdf5]/70 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">篩選日前後走勢</p>
        <p className="text-[11px] font-bold text-jade-deep">{endLabel}</p>
      </div>
      <p className="mb-2 text-[11px] font-semibold leading-snug text-ink-soft">{caption}</p>
      <Sparkline
        values={values}
        dateIds={dateIds}
        formatValue={(v) => formatMoney(v, trip.targetCurrency)}
        lastPointLabel={endLabel}
        lastAxisLabel={endAxis.length > 5 ? formatShortDate(dId).split("/").slice(-2).join("/") : endAxis}
        avgLabel={avgLabel}
      />
      {endVal !== avg && (
        <p className="mt-1 text-center text-[10px] font-semibold text-ink-faint">
          篩選日
          {endVal > avg
            ? ` 高過窗口平均 ${formatMoney(endVal - avg, trip.targetCurrency)}`
            : ` 低過窗口平均 ${formatMoney(avg - endVal, trip.targetCurrency)}`}
        </p>
      )}
    </div>
  );
}

export function ExpenseTimeOfDayPanel({ trip, expenses }) {
  const stats = useMemo(() => {
    const totals = EXPENSE_TIME_BUCKETS.map((b) => ({ ...b, amount: 0, count: 0 }));
    let grand = 0;
    for (const e of expenses) {
      const amt = Number(e.amount) || 0;
      if (amt <= 0) continue;
      const bucket = bucketForHour(expenseLogHour(e));
      const row = totals.find((t) => t.id === bucket.id);
      if (row) {
        row.amount += amt;
        row.count += 1;
      }
      grand += amt;
    }
    const ranked = [...totals].sort((a, b) => b.amount - a.amount);
    const top = ranked[0]?.amount > 0 ? ranked[0] : null;
    return { totals, grand, top };
  }, [expenses]);

  if (!isFeatureEnabled("expense-time-of-day")) return null;
  if (!expenses.length || stats.grand <= 0) return null;

  const { totals, grand, top } = stats;
  const maxAmt = Math.max(...totals.map((t) => t.amount), 1);

  let insight = "各時段支出較平均";
  let insightClass = "text-ink-soft";
  if (top && top.amount / grand >= 0.45) {
    insight = `${top.emoji} ${top.label}佔 ${Math.round((top.amount / grand) * 100)}%，係主要使費時段`;
    insightClass = "text-[#b45309]";
  } else if (top && top.amount / grand >= 0.32) {
    insight = `${top.emoji} ${top.label}使費最多，約 ${Math.round((top.amount / grand) * 100)}%`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-jade/10 bg-gradient-to-br from-white to-[#faf5ff]/50 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">消費時段分布</p>
        <span className="text-[10px] font-semibold text-ink-faint">依記帳時間</span>
      </div>
      <ul className="mt-2.5 space-y-2">
        {totals.map((row) => {
          const pct = grand > 0 ? (row.amount / grand) * 100 : 0;
          const barW = Math.max(row.amount > 0 ? 6 : 0, Math.round((row.amount / maxAmt) * 100));
          const isTop = top?.id === row.id && row.amount > 0;
          return (
            <li key={row.id}>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className={`font-bold ${isTop ? "text-jade-deep" : "text-ink-soft"}`}>
                  {row.emoji} {row.label}
                  {row.count > 0 && <span className="ml-1 font-semibold text-ink-faint">({row.count})</span>}
                </span>
                <span className="shrink-0 font-display font-black text-ink">
                  {row.amount > 0 ? formatMoney(row.amount, trip.targetCurrency) : "—"}
                  {pct >= 1 && (
                    <span className="ml-1 text-[10px] font-bold text-ink-faint">{Math.round(pct)}%</span>
                  )}
                </span>
              </div>
              <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className={`h-full rounded-full transition-all ${isTop ? "bg-coral/85" : "bg-jade/55"}`}
                  style={{ width: `${barW}%` }}
                />
              </div>
            </li>
          );
        })}
      </ul>
      <p className={`mt-2.5 text-center text-[11px] font-semibold ${insightClass}`}>{insight}</p>
    </div>
  );
}

function bucketAmountsFromList(list) {
  const map = Object.fromEntries(EXPENSE_TIME_BUCKETS.map((b) => [b.id, 0]));
  let grand = 0;
  for (const e of list) {
    const amt = Number(e.amount) || 0;
    if (amt <= 0) continue;
    const bucket = bucketForHour(expenseLogHour(e));
    map[bucket.id] = (map[bucket.id] || 0) + amt;
    grand += amt;
  }
  return { map, grand };
}

/** 今日各時段佔比 vs 全趟平均，旅人可分辨「夜買日」或早餐密集日。 */
export function TodayDaypartVsTripPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());

  const stats = useMemo(() => {
    const tripEnd = trip.endDate || todayId;
    if (!trip.startDate || todayId < trip.startDate || todayId > tripEnd) return null;

    const todayEntries = expenses.filter((e) => e.date === todayId && (Number(e.amount) || 0) > 0);
    const todayTotal = todayEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    if (todayTotal <= 0) return null;

    const { map: todayMap } = bucketAmountsFromList(todayEntries);
    const tripPositive = expenses.filter((e) => (Number(e.amount) || 0) > 0);
    const { map: tripMap, grand: tripGrand } = bucketAmountsFromList(tripPositive);
    if (tripGrand <= 0) return null;

    const rows = EXPENSE_TIME_BUCKETS.map((b) => {
      const todayAmt = todayMap[b.id] || 0;
      const tripAmt = tripMap[b.id] || 0;
      const todayPct = (todayAmt / todayTotal) * 100;
      const tripPct = (tripAmt / tripGrand) * 100;
      return { ...b, todayAmt, todayPct, tripPct, deltaPp: todayPct - tripPct };
    });

    const activeToday = rows.filter((r) => r.todayAmt > 0);
    if (activeToday.length === 0) return null;

    const hottest = [...rows].sort((a, b) => b.deltaPp - a.deltaPp)[0];
    const coldest = [...rows].sort((a, b) => a.deltaPp - b.deltaPp)[0];
    const topSpend = [...rows].sort((a, b) => b.todayAmt - a.todayAmt)[0];

    return { rows, todayTotal, tripGrand, hottest, coldest, topSpend, activeCount: activeToday.length };
  }, [expenses, todayId, trip]);

  if (!isFeatureEnabled("today-daypart-vs-trip")) return null;
  if (!stats) return null;

  const { rows, hottest, coldest, topSpend, activeCount } = stats;
  const maxTodayPct = Math.max(...rows.map((r) => r.todayPct), 1);

  let badge = `${activeCount} 段`;
  let badgeClass = "bg-shell text-ink-soft";
  let insight = "今日時段分佈同旅程平均相近";
  let insightClass = "text-ink-soft";

  if (hottest.deltaPp >= 18 && hottest.todayAmt > 0) {
    badge = "偏離";
    badgeClass = "bg-coral/12 text-coral";
    insight = `${hottest.emoji} ${hottest.label}佔今日 ${Math.round(hottest.todayPct)}%，高過旅程平均 ${Math.round(hottest.deltaPp)} 個百分點 · 留意該時段節奏`;
    insightClass = "text-coral";
  } else if (hottest.deltaPp >= 10 && hottest.todayAmt > 0) {
    badge = "升溫";
    badgeClass = "bg-[#ffedd5] text-[#c2410c]";
    insight = `今日 ${hottest.label}使費偏多（+${Math.round(hottest.deltaPp)}pp vs 旅程），${topSpend.label}仍係今日大頭`;
    insightClass = "text-[#c2410c]";
  } else if (coldest.deltaPp <= -12 && coldest.todayAmt === 0) {
    badge = "較疏";
    badgeClass = "bg-jade/15 text-jade-deep";
    insight = `今日未喺「${coldest.label}」使費，旅程平均約 ${Math.round(coldest.tripPct)}% · 節奏比平時集中`;
    insightClass = "text-jade-deep";
  } else if (topSpend.todayPct >= 50) {
    insight = `${topSpend.emoji} 今日幾乎集中喺${topSpend.label}（${Math.round(topSpend.todayPct)}%）`;
    insightClass = "text-jade-deep";
  }

  return (
    <div className="rounded-2xl border border-[#e8dfd3] bg-gradient-to-br from-white via-[#fff7ed]/30 to-shell/25 px-3 py-2.5 shadow-[var(--shadow-soft)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">今日時段 vs 旅程</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>{badge}</span>
      </div>
      <p className="mt-0.5 text-[10px] font-semibold text-ink-faint">實線＝今日佔比 · 虛線刻度＝全趟平均</p>
      <ul className="mt-2 space-y-1.5">
        {rows.map((row) => {
          const barW = Math.max(row.todayAmt > 0 ? 5 : 0, Math.round((row.todayPct / maxTodayPct) * 100));
          const tripTick = Math.min(100, Math.round(row.tripPct));
          const isHot = hottest.todayAmt > 0 && row.id === hottest.id && hottest.deltaPp >= 8;
          return (
            <li key={row.id} className={row.todayAmt <= 0 ? "opacity-45" : undefined}>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className={`font-bold ${isHot ? "text-coral" : "text-ink-soft"}`}>
                  {row.emoji} {row.label}
                </span>
                <span className="shrink-0 font-display text-sm font-black text-ink">
                  {row.todayAmt > 0 ? formatMoney(row.todayAmt, trip.targetCurrency) : "—"}
                  {row.todayAmt > 0 && (
                    <span className="ml-1 text-[10px] font-bold text-ink-faint">{Math.round(row.todayPct)}%</span>
                  )}
                </span>
              </div>
              <div className="relative mt-0.5 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className={`absolute inset-y-0 left-0 rounded-full ${isHot ? "bg-coral/80" : "bg-jade/60"}`}
                  style={{ width: `${barW}%` }}
                />
                {row.tripPct >= 2 && (
                  <div
                    className="absolute top-0 h-full w-0.5 bg-ink/35"
                    style={{ left: `${tripTick}%` }}
                    title={`旅程平均 ${Math.round(row.tripPct)}%`}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <p className={`mt-2 text-center text-[11px] font-semibold leading-snug ${insightClass}`}>{insight}</p>
    </div>
  );
}

export function LedgerJumpTodayBar({
  trip,
  listTodayOnly,
  todayId,
  todaySpent = 0,
  todayEntryCount = 0,
  showWhenExpanded = false,
}) {
  const [todayVisible, setTodayVisible] = useState(true);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    if (!isFeatureEnabled("ledger-jump-today") || listTodayOnly || !showWhenExpanded) {
      setTodayVisible(true);
      return undefined;
    }
    const el = document.getElementById(`expense-day-${todayId}`);
    if (!el || typeof IntersectionObserver === "undefined") {
      setTodayVisible(false);
      return undefined;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        setTodayVisible(Boolean(entry?.isIntersecting));
      },
      { root: null, rootMargin: "-12% 0px -55% 0px", threshold: 0.05 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [listTodayOnly, showWhenExpanded, todayId]);

  if (!isFeatureEnabled("ledger-jump-today") || listTodayOnly || !showWhenExpanded) return null;
  if (todayVisible) return null;

  function jumpToToday() {
    const el = document.getElementById(`expense-day-${todayId}`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    setFlash(true);
    window.setTimeout(() => setFlash(false), 1200);
  }

  const summary =
    todayEntryCount > 0
      ? `今日 ${todayEntryCount} 筆 · ${formatMoney(todaySpent, trip.targetCurrency)}`
      : "今日尚未記帳 · 跳去記一筆";

  return (
    <div className="sticky bottom-2 z-20 px-0.5">
      <button
        type="button"
        onClick={jumpToToday}
        className={`flex w-full items-center justify-between gap-2 rounded-2xl border border-jade/25 bg-gradient-to-r from-white to-jade-soft/80 px-3 py-2.5 text-left shadow-[var(--shadow-soft)] transition active:scale-[0.99] ${flash ? "ring-2 ring-jade/50" : ""}`}
        aria-label="跳至今日支出記錄"
      >
        <span className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">📍 跳至今日</p>
          <p className="mt-0.5 truncate text-xs font-semibold text-ink-soft">{summary}</p>
        </span>
        <span className="shrink-0 rounded-xl bg-jade px-2.5 py-1.5 text-[11px] font-extrabold text-white">捲動</span>
      </button>
    </div>
  );
}

export function LedgerSummaryBar({
  trip,
  expenses,
  visibleCount,
  todaySpent,
  totalSpent,
  totalHkd,
  rate,
  fxLabel,
  fxMeta,
  onRefreshRate,
  fxStatus,
  remaining = null,
  remainingDays = null,
  dailyAllowance = null,
  todayLeft = null,
}) {
  const refreshing = fxStatus === "loading";
  const budget = Number(trip.budget) || 0;
  const showPace = budget > 0 && remaining != null && remainingDays != null && dailyAllowance != null;
  const overToday = showPace && todayLeft != null && todayLeft < 0;

  return (
    <div className="space-y-1.5 rounded-lg bg-jade-soft/40 px-2.5 py-1.5">
      {showPace && (
        <div className="flex items-stretch gap-1.5">
          <div className="min-w-0 flex-1 rounded-md bg-white/80 px-2 py-1.5">
            <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">餘下日子</p>
            <p className="font-display text-sm font-black leading-tight text-ink">{remainingDays} 日</p>
          </div>
          <div className="min-w-0 flex-[1.4] rounded-md bg-white/80 px-2 py-1.5">
            <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">日均仲可用</p>
            <p className="font-display text-sm font-black leading-tight text-jade-deep">
              {formatMoney(dailyAllowance, trip.targetCurrency)}
            </p>
          </div>
          <div className="min-w-0 flex-[1.4] rounded-md bg-white/80 px-2 py-1.5">
            <p className="text-[9px] font-bold uppercase tracking-wide text-ink-faint">今日仲剩</p>
            <p
              className={`font-display text-sm font-black leading-tight ${
                overToday ? "text-coral" : "text-ink"
              }`}
            >
              {todayLeft == null
                ? "—"
                : formatMoney(todayLeft, trip.targetCurrency)}
            </p>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-semibold text-ink-soft">
        <span>
          今日 <strong className="text-jade-deep">{formatMoney(todaySpent, trip.targetCurrency)}</strong>
        </span>
        <span className="text-ink-faint">·</span>
        <span>
          總計 <strong className="text-ink">{formatMoney(totalSpent, trip.targetCurrency)}</strong>
          <span className="ml-1 text-ink-faint">({formatHkd(totalHkd)})</span>
        </span>
        {showPace && (
          <>
            <span className="text-ink-faint">·</span>
            <span>
              預算剩 <strong className="text-ink">{formatMoney(Math.max(0, remaining), trip.targetCurrency)}</strong>
            </span>
          </>
        )}
        <span className="text-ink-faint">·</span>
        <span>
          {visibleCount === expenses.length ? `${expenses.length} 筆` : `${visibleCount}/${expenses.length} 筆`}
        </span>
        {rate > 0 && (
          <>
            <span className="text-ink-faint">·</span>
            <span className="text-ink-faint">
              1 {trip.targetCurrency} ≈ {rate.toFixed(4)} HKD{fxLabel ? ` · ${fxLabel}` : ""}
            </span>
          </>
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        {fxMeta ? <p className="min-w-0 flex-1 text-[10px] font-medium leading-relaxed text-ink-faint">{fxMeta}</p> : <span />}
        <button
          type="button"
          onClick={onRefreshRate}
          disabled={refreshing}
          className="shrink-0 rounded-full border border-jade/20 bg-white px-3 py-1.5 text-[11px] font-bold text-jade-deep transition active:scale-95 disabled:opacity-60"
        >
          {refreshing ? "更新中…" : "更新匯率"}
        </button>
      </div>
    </div>
  );
}

export function AnalysisSectionTitle({ eyebrow, title, hint }) {
  return (
    <div>
      <p className="text-[11px] font-bold uppercase tracking-wider text-jade">{eyebrow}</p>
      <h3 className="mt-0.5 font-display text-lg font-bold text-ink">{title}</h3>
      {hint && <p className="mt-1 text-xs leading-relaxed text-ink-soft">{hint}</p>}
    </div>
  );
}

export function ExpenseInsightCards({ trip, expenses, days, totalSpent, budget, elapsedDays = 1, remainingDays, showTrend = true }) {
  const todayId = toDateId(new Date());
  const yesterdayId = shiftDateId(todayId, -1);
  const todaySum = sumByDate(expenses, todayId);
  const yesterdaySum = sumByDate(expenses, yesterdayId);
  const delta = todaySum - yesterdaySum;

  const streak = loggingStreak(expenses);
  const biggest = useMemo(
    () => expenses.reduce((best, e) => (!best || Number(e.amount) > Number(best.amount) ? e : best), null),
    [expenses],
  );

  const sparkDays = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const dateId = shiftDateId(todayId, i - 6);
      return { dateId, value: sumByDate(expenses, dateId) };
    });
  }, [expenses, todayId]);
  const sparkValues = useMemo(() => sparkDays.map((d) => d.value), [sparkDays]);
  const sparkDateIds = useMemo(() => sparkDays.map((d) => d.dateId), [sparkDays]);

  const cards = [];

  if (isFeatureEnabled("today-vs-yesterday")) {
    cards.push(
      <div key="ty" className="expense-section-card">
        <p className="expense-stat-label">今日使咗幾多</p>
        <p className="expense-stat-value mt-1">{formatMoney(todaySum, trip.targetCurrency)}</p>
        <p className={`mt-1.5 text-sm font-semibold ${delta > 0 ? "text-coral" : delta < 0 ? "text-jade" : "text-ink-faint"}`}>
          {delta === 0 ? "同昨日一樣多" : delta > 0 ? `比昨日多 ${formatMoney(delta, trip.targetCurrency)}` : `比昨日少 ${formatMoney(-delta, trip.targetCurrency)}`}
        </p>
      </div>,
    );
  }

  if (isFeatureEnabled("logging-streak")) {
    cards.push(
      <div key="streak" className="expense-section-card">
        <p className="expense-stat-label">連續有記帳</p>
        <p className="expense-stat-value mt-1">{streak} 日</p>
        <p className="mt-1.5 text-sm text-ink-soft">{streak > 0 ? "習慣緊，繼續保持" : "今日記一筆就開始"}</p>
      </div>,
    );
  }

  if (isFeatureEnabled("biggest-expense") && biggest) {
    cards.push(
      <div key="big" className="expense-section-card">
        <p className="expense-stat-label">最大一筆使費</p>
        <p className="expense-stat-value mt-1">{formatMoney(biggest.amount, trip.targetCurrency)}</p>
        <p className="mt-1.5 truncate text-sm text-ink-soft">{biggest.note} · {formatShortDate(biggest.date)}</p>
      </div>,
    );
  }

  return (
    <>
      {cards.length > 0 && <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{cards}</div>}

      <PaceVsIdealPanel
        trip={trip}
        totalSpent={totalSpent}
        budget={budget}
        days={days}
        elapsedDays={elapsedDays}
        remainingDays={remainingDays}
      />

      <TopSpenderDayPanel trip={trip} expenses={expenses} />

      {isFeatureEnabled("week-over-week") && (
        <WeekOverWeekCompare trip={trip} expenses={expenses} />
      )}

      <Recent3DayPacePanel trip={trip} expenses={expenses} elapsedDays={elapsedDays} />

      <TripHalfPaceComparePanel trip={trip} expenses={expenses} />

      <WeekendWeekdayComparePanel trip={trip} expenses={expenses} />

      <UnderBudgetStreakPanel trip={trip} expenses={expenses} budget={budget} />

      <OverBudgetDayStreakPanel trip={trip} expenses={expenses} budget={budget} />

      <BudgetRecoveryRoutePanel
        trip={trip}
        expenses={expenses}
        budget={budget}
        totalSpent={totalSpent}
        remaining={budget - totalSpent}
        remainingDays={remainingDays}
        days={days}
        elapsedDays={elapsedDays}
        pace={elapsedDays > 0 ? totalSpent / elapsedDays : 0}
      />

      {showTrend && isFeatureEnabled("seven-day-sparkline") && (
        <div className="rounded-3xl bg-white/85 p-4 shadow-[var(--shadow-soft)]">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">近一星期每日使幾多</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">點日期可睇當日金額</p>
            </div>
            {sparkValues.every((v) => v === 0) && (
              <span className="text-[10px] font-semibold text-ink-faint">記一筆就會顯示走勢</span>
            )}
          </div>
          <Sparkline
            values={sparkValues}
            dateIds={sparkDateIds}
            formatValue={(v) => formatMoney(v, trip.targetCurrency)}
          />
        </div>
      )}
    </>
  );
}

export function SevenDayTrendPanel({ trip, expenses }) {
  const todayId = toDateId(new Date());
  const sparkDays = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const dateId = shiftDateId(todayId, i - 6);
      return { dateId, value: sumByDate(expenses, dateId) };
    });
  }, [expenses, todayId]);
  const sparkValues = useMemo(() => sparkDays.map((d) => d.value), [sparkDays]);
  const sparkDateIds = useMemo(() => sparkDays.map((d) => d.dateId), [sparkDays]);

  if (!isFeatureEnabled("seven-day-sparkline")) return null;

  const peak = Math.max(...sparkValues, 0);
  const peakIdx = sparkValues.indexOf(peak);
  const caption =
    peak > 0
      ? `近 7 日最高係 ${formatShortDate(sparkDateIds[peakIdx])}，使咗 ${formatMoney(peak, trip.targetCurrency)}。`
      : "未有近 7 日支出紀錄。";

  return (
    <div className="expense-section-card">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <p className="expense-stat-label">近一星期每日使幾多</p>
          <p className="mt-1 text-sm leading-relaxed text-ink-soft">{caption}</p>
        </div>
      </div>
      <Sparkline
        values={sparkValues}
        dateIds={sparkDateIds}
        formatValue={(v) => formatMoney(v, trip.targetCurrency)}
      />
    </div>
  );
}

export function CategoryRanking({ catTotals, expenses, showPct, filterCategory, setFilterCategory, onJumpToLedger }) {
  const [focusId, setFocusId] = useState(null);

  const countByCat = useMemo(() => {
    const map = {};
    (expenses || []).forEach((e) => {
      map[e.categoryId] = (map[e.categoryId] || 0) + 1;
    });
    return map;
  }, [expenses]);

  if (!isFeatureEnabled("category-ranking")) return null;

  const ranked = [...catTotals].filter((c) => c.value > 0).sort((a, b) => b.value - a.value).slice(0, 5);
  if (!ranked.length) return null;

  const grandTotal = catTotals.reduce((s, c) => s + c.value, 0) || 1;
  const maxValue = ranked[0]?.value || 1;
  const medals = ["🥇", "🥈", "🥉"];
  const canFilter = isFeatureEnabled("category-filter") && typeof setFilterCategory === "function";
  const topShare = Math.round((ranked[0].value / grandTotal) * 100);

  function handleRowClick(catId) {
    setFocusId((prev) => (prev === catId ? null : catId));
    if (canFilter) {
      setFilterCategory((prev) => (prev === catId ? "all" : catId));
    }
    if (typeof onJumpToLedger === "function") {
      onJumpToLedger(catId);
    }
  }

  return (
    <div className="expense-section-card">
      <div className="mb-4 flex items-start justify-between gap-2">
        <div>
          <p className="expense-stat-label">邊類使得最多（港幣）</p>
          <p className="mt-1 text-sm leading-relaxed text-ink-soft">
            {ranked[0].label} 佔 {topShare}% · Top {ranked.length}
            {typeof onJumpToLedger === "function" ? " · 撳分類可去記帳" : ""}
          </p>
        </div>
        {canFilter && filterCategory !== "all" && (
          <button
            type="button"
            onClick={() => {
              setFilterCategory("all");
              setFocusId(null);
            }}
            className="shrink-0 rounded-full bg-jade-soft px-2.5 py-1 text-[10px] font-bold text-jade-deep"
          >
            清除篩選
          </button>
        )}
      </div>
      <ul className="space-y-3">
        {ranked.map((c, i) => {
          const pct = Math.round((c.value / grandTotal) * 100);
          const barPct = Math.max(6, Math.round((c.value / maxValue) * 100));
          const txCount = countByCat[c.id] || 0;
          const avgPerTx = txCount > 0 ? c.value / txCount : 0;
          const isActive = focusId === c.id || filterCategory === c.id;
          return (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => handleRowClick(c.id)}
                className={`w-full rounded-2xl px-2 py-2 text-left transition active:scale-[0.99] ${isActive ? "bg-jade-soft/60 ring-1 ring-jade/20" : "hover:bg-shell/80"}`}
              >
                <div className="flex items-center gap-2">
                  <span className="w-5 shrink-0 text-center text-xs font-bold text-ink-faint">
                    {i < 3 ? medals[i] : i + 1}
                  </span>
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: c.color }} />
                  <span className="min-w-0 flex-1 truncate text-base font-bold text-ink">{c.label}</span>
                  <span className="font-display text-base font-black text-jade-deep">{formatHkd(c.value)}</span>
                  {(showPct || isFeatureEnabled("category-pct-labels")) && (
                    <span className="w-10 shrink-0 text-right text-sm font-bold text-ink-soft">{pct}%</span>
                  )}
                </div>
                <div className="mt-2 ml-7 h-2 overflow-hidden rounded-full bg-[#efe9e0]">
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{
                      width: `${barPct}%`,
                      background: `linear-gradient(90deg, ${c.color}cc, ${c.color})`,
                    }}
                  />
                </div>
                {isActive && (
                  <p className="mt-2 ml-7 text-sm font-semibold text-ink-soft">
                    {txCount} 筆 · 平均每筆 {formatHkd(avgPerTx)}
                    {canFilter ? " · 已篩選列表" : ""}
                  </p>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {canFilter && !onJumpToLedger && (
        <p className="mt-3 text-center text-[10px] text-ink-faint">點擊分類可篩選下方支出列表</p>
      )}
      {typeof onJumpToLedger === "function" && (
        <p className="mt-3 text-center text-[10px] text-ink-faint">點擊分類 → 跳去記帳頁睇嗰類清單</p>
      )}
      {isFeatureEnabled("avg-per-category") && (
        <p className="mt-3 text-[11px] text-ink-faint">提示：排行以本旅程累計計算，日均可按旅程日數自行估算。</p>
      )}
    </div>
  );
}

function budgetHealthBadgeTier(budgetPct) {
  if (budgetPct >= 100) {
    return {
      label: "超支",
      pctClass: "text-coral",
      ringClass: "stroke-coral",
      badgeClass: "border-coral/25 bg-coral/10 text-coral",
      pulse: true,
    };
  }
  if (budgetPct >= 85) {
    return {
      label: "警戒",
      pctClass: "text-[#b45309]",
      ringClass: "stroke-[#f97316]",
      badgeClass: "border-[#f97316]/25 bg-[#fff7ed] text-[#b45309]",
      pulse: false,
    };
  }
  if (budgetPct >= 60) {
    return {
      label: "留意",
      pctClass: "text-[#b45309]",
      ringClass: "stroke-[#f59e0b]",
      badgeClass: "border-[#f59e0b]/25 bg-[#fffbeb] text-[#b45309]",
      pulse: false,
    };
  }
  return {
    label: "健康",
    pctClass: "text-jade-deep",
    ringClass: "stroke-jade",
    badgeClass: "border-jade/20 bg-jade-soft text-jade-deep",
    pulse: false,
  };
}

export function BudgetHealthBadge({ budgetPct, budget, onJumpOverview }) {
  if (!isFeatureEnabled("budget-health-badge") || budget <= 0) return null;

  const tier = budgetHealthBadgeTier(budgetPct);
  const pctDisplay = Math.min(999, budgetPct).toFixed(0);
  const ringPct = Math.min(100, budgetPct);
  const r = 7;
  const c = 2 * Math.PI * r;
  const dash = (ringPct / 100) * c;

  return (
    <button
      type="button"
      onClick={onJumpOverview}
      className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 transition active:scale-95 ${tier.badgeClass} ${tier.pulse ? "animate-[pulse_2.5s_ease-in-out_infinite]" : ""}`}
      aria-label={`預算${tier.label}，已用 ${pctDisplay}%，撳睇概覽`}
      title={`已用 ${pctDisplay}% 預算 · 撳睇概覽`}
    >
      <svg width="18" height="18" viewBox="0 0 18 18" className="-rotate-90 shrink-0" aria-hidden="true">
        <circle cx="9" cy="9" r={r} fill="none" stroke="#efe9e0" strokeWidth="2.5" />
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          className={tier.ringClass}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${c}`}
        />
      </svg>
      <span className="text-[10px] font-bold leading-none">
        {tier.label}
        <span className={`ml-0.5 font-black ${tier.pctClass}`}>{pctDisplay}%</span>
      </span>
    </button>
  );
}

function budgetHealthTier(budgetPct) {
  if (budgetPct >= 100) {
    return {
      id: "over",
      label: "已超預算",
      barClass: "bg-coral",
      cardClass: "border-coral/40 bg-gradient-to-br from-coral to-[#dc2626]",
      badgeClass: "bg-white/20 text-white",
      pulse: true,
    };
  }
  if (budgetPct >= 95) {
    return {
      id: "critical",
      label: "極度警戒",
      barClass: "bg-gradient-to-r from-[#f97316] to-coral",
      cardClass: "border-[#f97316]/50 bg-gradient-to-br from-[#ea580c] to-coral",
      badgeClass: "bg-white/20 text-white",
      pulse: true,
    };
  }
  if (budgetPct >= 90) {
    return {
      id: "danger",
      label: "高度警戒",
      barClass: "bg-gradient-to-r from-[#f59e0b] to-[#f97316]",
      cardClass: "border-[#f59e0b]/50 bg-gradient-to-br from-[#d97706] to-[#ea580c]",
      badgeClass: "bg-white/20 text-white",
      pulse: false,
    };
  }
  return {
    id: "warning",
    label: "預算警戒",
    barClass: "bg-gradient-to-r from-[#fbbf24] to-[#f59e0b]",
    cardClass: "border-[#f59e0b]/40 bg-gradient-to-br from-[#b45309] to-[#d97706]",
    badgeClass: "bg-white/20 text-white",
    pulse: false,
  };
}

export function PinnedBudgetAlert({
  budgetPct,
  remaining,
  budget = 0,
  totalSpent = 0,
  remainingDays = 1,
  dailyAllowance = 0,
  currency,
}) {
  const [expanded, setExpanded] = useState(false);

  if (!isFeatureEnabled("pinned-budget-alert") || budgetPct < 80 || budget <= 0) return null;

  const tier = budgetHealthTier(budgetPct);
  const pctDisplay = Math.min(999, budgetPct).toFixed(0);
  const barWidth = Math.min(100, budgetPct);
  const overAmount = totalSpent > budget ? totalSpent - budget : 0;
  const daysLabel = remainingDays === 1 ? "最後 1 日" : `剩 ${remainingDays} 日`;

  return (
    <div
      className={`overflow-hidden rounded-3xl border shadow-[var(--shadow-soft)] ${tier.cardClass} ${tier.pulse ? "animate-[pulse_2.5s_ease-in-out_infinite]" : ""}`}
      role="alert"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start gap-3 px-4 py-3.5 text-left text-white transition active:scale-[0.99]"
        aria-expanded={expanded}
      >
        <span className="mt-0.5 text-lg" aria-hidden="true">
          {budgetPct >= 100 ? "🚨" : budgetPct >= 90 ? "⚠️" : "💡"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-black">
              {budgetPct >= 100
                ? `已超預算 ${formatMoney(overAmount, currency)}`
                : `已用 ${pctDisplay}% 預算`}
            </p>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tier.badgeClass}`}>
              {tier.label}
            </span>
          </div>
          <p className="mt-1 text-xs font-semibold text-white/90">
            {budgetPct >= 100
              ? `全程 budget 已爆 · 超出 ${formatMoney(overAmount, currency)}`
              : `${daysLabel} · 每日建議最多 ${formatMoney(dailyAllowance, currency)}`}
          </p>
          <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-black/20">
            <div
              className={`h-full rounded-full transition-all duration-700 ${tier.barClass}`}
              style={{ width: `${barWidth}%` }}
            />
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-white/15 px-2 py-1 text-[10px] font-bold text-white/90">
          {expanded ? "收起" : "詳情"}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-white/15 px-4 pb-4 pt-3 text-white">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-black/15 px-2 py-2">
              <p className="text-[10px] font-semibold text-white/70">已使</p>
              <p className="mt-0.5 text-xs font-black">{formatMoney(totalSpent, currency)}</p>
            </div>
            <div className="rounded-2xl bg-black/15 px-2 py-2">
              <p className="text-[10px] font-semibold text-white/70">總預算</p>
              <p className="mt-0.5 text-xs font-black">{formatMoney(budget, currency)}</p>
            </div>
            <div className="rounded-2xl bg-black/15 px-2 py-2">
              <p className="text-[10px] font-semibold text-white/70">剩餘</p>
              <p className={`mt-0.5 text-xs font-black ${remaining < 0 ? "text-[#fecaca]" : ""}`}>
                {formatMoney(remaining, currency)}
              </p>
            </div>
          </div>
          <p className="text-center text-[11px] font-semibold text-white/85">
            {budgetPct >= 100
              ? "建議今日起減非必要消費，優先保留交通同住宿緩衝"
              : budgetPct >= 90
                ? `再使多 ${formatMoney(remaining, currency)} 就會用盡 — 後 ${remainingDays} 日平均每日 ${formatMoney(dailyAllowance, currency)}`
                : `仲有 ${formatMoney(remaining, currency)} 緩衝 · 照而家節奏每日 ${formatMoney(dailyAllowance, currency)} 就安全`}
          </p>
        </div>
      )}
    </div>
  );
}

export function TodayBudgetGauge({ trip, expenses, todaySpent, dailyAllowance, budget }) {
  const [expanded, setExpanded] = useState(false);

  const todayId = toDateId(new Date());

  const todayBreakdown = useMemo(() => {
    const map = {};
    expenses
      .filter((e) => e.date === todayId)
      .forEach((e) => {
        map[e.categoryId] = (map[e.categoryId] || 0) + (Number(e.amount) || 0);
      });
    return EXPENSE_CATEGORIES.filter((c) => map[c.id] > 0)
      .map((c) => ({ ...c, value: map[c.id] }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 3);
  }, [expenses, todayId]);

  if (!isFeatureEnabled("today-budget-gauge") || budget <= 0 || dailyAllowance <= 0) return null;

  const todayLeft = dailyAllowance - todaySpent;
  const usagePct = dailyAllowance > 0 ? (todaySpent / dailyAllowance) * 100 : 0;
  const barWidth = Math.min(100, usagePct);

  let tier;
  if (usagePct >= 100) {
    tier = {
      label: "已超今日",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-coral to-[#dc2626]",
      headlineClass: "text-coral",
      insight: `超出 ${formatMoney(-todayLeft, trip.targetCurrency)} · 今日要收油`,
    };
  } else if (usagePct >= 85) {
    tier = {
      label: "快用盡",
      badgeClass: "bg-[#fef3c7] text-[#b45309]",
      barClass: "bg-gradient-to-r from-[#f59e0b] to-[#f97316]",
      headlineClass: "text-[#b45309]",
      insight: `仲剩 ${formatMoney(todayLeft, trip.targetCurrency)} · 非必要消費要諗清楚`,
    };
  } else if (usagePct >= 60) {
    tier = {
      label: "留意節奏",
      badgeClass: "bg-[#fef3c7] text-[#b45309]",
      barClass: "bg-gradient-to-r from-jade to-[#f59e0b]",
      headlineClass: "text-ink",
      insight: `仲剩 ${formatMoney(todayLeft, trip.targetCurrency)} · 節奏正常`,
    };
  } else {
    tier = {
      label: todaySpent > 0 ? "今日充裕" : "今日可用",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-[#34d399] to-jade",
      headlineClass: "text-jade-deep",
      insight: todaySpent > 0
        ? `仲剩 ${formatMoney(todayLeft, trip.targetCurrency)} · 今日仲有餘力`
        : `今日可用 ${formatMoney(dailyAllowance, trip.targetCurrency)} · 記第一筆就開始追蹤`,
    };
  }

  const txCount = expenses.filter((e) => e.date === todayId).length;

  return (
    <div className="rounded-3xl bg-white p-4 shadow-[var(--shadow-soft)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start gap-3 text-left transition active:scale-[0.99]"
        aria-expanded={expanded}
      >
        <span className="mt-0.5 text-lg" aria-hidden="true">
          {usagePct >= 100 ? "🔴" : usagePct >= 85 ? "🟠" : usagePct >= 60 ? "🟡" : "🟢"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-soft">📅 今日預算儀表</p>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tier.badgeClass}`}>
              {tier.label}
            </span>
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <p className={`font-display text-xl font-black ${tier.headlineClass}`}>
              {formatMoney(todaySpent, trip.targetCurrency)}
            </p>
            <p className="text-sm font-semibold text-ink-faint">
              / {formatMoney(dailyAllowance, trip.targetCurrency)}
            </p>
          </div>
          <div className="mt-2.5 h-3 overflow-hidden rounded-full bg-[#efe9e0]">
            <div
              className={`h-full rounded-full transition-all duration-700 ${tier.barClass}`}
              style={{ width: `${barWidth}%` }}
            />
          </div>
          <p className="mt-2 text-xs font-semibold text-ink-soft">{tier.insight}</p>
        </div>
        <span className="shrink-0 rounded-full border border-jade/15 bg-shell px-2 py-1 text-[10px] font-bold text-jade-deep">
          {expanded ? "收起" : "詳情"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-jade/10 pt-3">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">今日已使</p>
              <p className="mt-0.5 text-sm font-black text-ink">{formatMoney(todaySpent, trip.targetCurrency)}</p>
            </div>
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">每日可用</p>
              <p className="mt-0.5 text-sm font-black text-ink">{formatMoney(dailyAllowance, trip.targetCurrency)}</p>
            </div>
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">今日剩餘</p>
              <p className={`mt-0.5 text-sm font-black ${todayLeft < 0 ? "text-coral" : "text-jade-deep"}`}>
                {formatMoney(todayLeft, trip.targetCurrency)}
              </p>
            </div>
          </div>

          {todayBreakdown.length > 0 ? (
            <div>
              <p className="mb-2 text-[11px] font-semibold text-ink-faint">今日分類（Top {todayBreakdown.length}）</p>
              <ul className="space-y-2">
                {todayBreakdown.map((c) => {
                  const share = todaySpent > 0 ? Math.round((c.value / todaySpent) * 100) : 0;
                  return (
                    <li key={c.id} className="flex items-center gap-2">
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: c.color }} />
                      <span className="min-w-0 flex-1 truncate text-sm font-bold text-ink">{c.label}</span>
                      <span className="text-sm font-black text-jade-deep">{formatMoney(c.value, trip.targetCurrency)}</span>
                      <span className="w-9 text-right text-xs font-bold text-ink-faint">{share}%</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="text-center text-xs text-ink-faint">今日尚未記帳 · {txCount} 筆</p>
          )}

          <p className="text-center text-[10px] text-ink-faint">
            每日可用 = 剩餘預算 ÷ 剩餘日數 · 已用 {usagePct.toFixed(0)}%
          </p>
        </div>
      )}
    </div>
  );
}

function formatRunwayDays(days) {
  if (!Number.isFinite(days)) return "—";
  if (days >= 99) return "99+";
  if (days >= 10) return String(Math.round(days));
  if (days >= 1) return days.toFixed(1).replace(/\.0$/, "");
  return days.toFixed(1);
}

export function SpendingTimelineAlignPanel({
  trip,
  totalSpent = 0,
  budget = 0,
  days = 1,
  elapsedDays = 1,
}) {
  const [expanded, setExpanded] = useState(false);

  if (!isFeatureEnabled("spending-vs-timeline") || budget <= 0 || days <= 0) return null;

  const tripPct = Math.min(100, Math.round((elapsedDays / days) * 100));
  const budgetPct = Math.min(100, Math.round((totalSpent / budget) * 100));
  const gap = budgetPct - tripPct;
  const remainingTripPct = Math.max(0, 100 - tripPct);
  const remainingBudgetPct = Math.max(0, 100 - budgetPct);

  let tier;
  if (budgetPct >= 100) {
    tier = {
      emoji: "🚨",
      label: "已超預算",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-coral to-[#dc2626]",
      headlineClass: "text-coral",
      insight: `預算已用盡 · 旅程仲剩 ${remainingTripPct}% 時間`,
    };
  } else if (gap > 15) {
    tier = {
      emoji: "🔴",
      label: "使費超前",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-[#f97316] to-coral",
      headlineClass: "text-coral",
      insight: `預算比行程進度超前 ${gap}% · 後段要收油`,
    };
  } else if (gap > 5) {
    tier = {
      emoji: "🟠",
      label: "略為超前",
      badgeClass: "bg-[#fef3c7] text-[#b45309]",
      barClass: "bg-gradient-to-r from-[#f59e0b] to-[#f97316]",
      headlineClass: "text-[#b45309]",
      insight: `預算超前行程 ${gap}% · 留意非必要消費`,
    };
  } else if (gap < -15) {
    tier = {
      emoji: "🟢",
      label: "慳油中",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-[#34d399] to-jade",
      headlineClass: "text-jade-deep",
      insight: `預算落後行程 ${-gap}% · 仲有餘力`,
    };
  } else if (gap < -5) {
    tier = {
      emoji: "🟡",
      label: "略為落後",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-jade to-[#34d399]",
      headlineClass: "text-jade-deep",
      insight: `預算落後行程 ${-gap}% · 節奏健康`,
    };
  } else {
    tier = {
      emoji: "✅",
      label: "對齊行程",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-jade to-[#34d399]",
      headlineClass: "text-ink",
      insight: "使費進度同旅程時間大致吻合",
    };
  }

  return (
    <div className="rounded-3xl bg-white p-4 shadow-[var(--shadow-soft)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start gap-3 text-left transition active:scale-[0.99]"
        aria-expanded={expanded}
      >
        <span className="mt-0.5 text-lg" aria-hidden="true">
          {tier.emoji}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-soft">📍 行程進度對齊</p>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tier.badgeClass}`}>
              {tier.label}
            </span>
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <p className={`font-display text-xl font-black ${tier.headlineClass}`}>
              {gap === 0 ? "同步" : gap > 0 ? `超前 ${gap}%` : `落後 ${-gap}%`}
            </p>
            <p className="text-sm font-semibold text-ink-faint">
              第 {elapsedDays}/{days} 日
            </p>
          </div>

          <div className="mt-3 space-y-2.5">
            <div>
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <p className="text-[10px] font-semibold text-ink-faint">旅程時間</p>
                <p className="text-[11px] font-bold text-ink-soft">{tripPct}%</p>
              </div>
              <div className="h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className="h-full rounded-full bg-[#94a3b8] transition-all duration-700"
                  style={{ width: `${Math.max(4, tripPct)}%` }}
                />
              </div>
            </div>
            <div>
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <p className="text-[10px] font-semibold text-ink-faint">預算消耗</p>
                <p className={`text-[11px] font-bold ${budgetPct >= 85 ? "text-coral" : budgetPct >= 60 ? "text-[#b45309]" : "text-jade-deep"}`}>
                  {budgetPct}%
                </p>
              </div>
              <div className="h-2.5 overflow-hidden rounded-full bg-[#efe9e0]">
                <div
                  className={`h-full rounded-full transition-all duration-700 ${tier.barClass}`}
                  style={{ width: `${Math.max(4, budgetPct)}%` }}
                />
              </div>
            </div>
          </div>

          <p className="mt-2 text-xs font-semibold text-ink-soft">{tier.insight}</p>
        </div>
        <span className="shrink-0 rounded-full border border-jade/15 bg-shell px-2 py-1 text-[10px] font-bold text-jade-deep">
          {expanded ? "收起" : "詳情"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-jade/10 pt-3">
          <div className="grid grid-cols-2 gap-2 text-center">
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">旅程剩餘</p>
              <p className="mt-0.5 text-sm font-black text-ink">{remainingTripPct}%</p>
              <p className="mt-0.5 text-[10px] text-ink-faint">{days - elapsedDays} 日</p>
            </div>
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">預算剩餘</p>
              <p className={`mt-0.5 text-sm font-black ${remainingBudgetPct <= 15 ? "text-coral" : "text-jade-deep"}`}>
                {remainingBudgetPct}%
              </p>
              <p className="mt-0.5 text-[10px] text-ink-faint">
                {formatMoney(Math.max(0, budget - totalSpent), trip.targetCurrency)}
              </p>
            </div>
          </div>
          <p className="text-center text-[10px] leading-relaxed text-ink-faint">
            理想情況：預算消耗% 應接近旅程時間%。超前代表後段要收油，落後代表仲有餘力。
          </p>
        </div>
      )}
    </div>
  );
}

export function BudgetRunwayPanel({
  trip,
  totalSpent = 0,
  budget = 0,
  remaining = 0,
  pace = 0,
  remainingDays = 1,
  elapsedDays = 1,
}) {
  const [expanded, setExpanded] = useState(false);

  if (!isFeatureEnabled("budget-runway-days") || budget <= 0) return null;

  const hasPace = pace > 0 && totalSpent > 0;
  const runwayDays = hasPace && remaining > 0 ? remaining / pace : remaining > 0 ? remainingDays : 0;
  const runwayRatio = remainingDays > 0 && runwayDays > 0 ? runwayDays / remainingDays : 0;
  const barWidth = remainingDays > 0 ? Math.min(100, (runwayDays / remainingDays) * 100) : 0;

  let tier;
  if (remaining <= 0) {
    tier = {
      emoji: "🚨",
      label: "已超預算",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-coral to-[#dc2626]",
      headlineClass: "text-coral",
      insight: `已超 ${formatMoney(-remaining, trip.targetCurrency)} · 要即刻收油`,
    };
  } else if (!hasPace) {
    tier = {
      emoji: "📊",
      label: "待記帳",
      badgeClass: "bg-shell text-ink-soft",
      barClass: "bg-gradient-to-r from-[#94a3b8] to-[#64748b]",
      headlineClass: "text-ink",
      insight: "記幾筆之後就會估算可用天數",
    };
  } else if (runwayRatio < 0.6) {
    tier = {
      emoji: "🔴",
      label: "快用盡",
      badgeClass: "bg-coral/15 text-coral",
      barClass: "bg-gradient-to-r from-[#f97316] to-coral",
      headlineClass: "text-coral",
      insight: `比旅程剩餘日短 ${Math.max(1, Math.ceil(remainingDays - runwayDays))} 日 · 要收油`,
    };
  } else if (runwayRatio < 0.85) {
    tier = {
      emoji: "🟠",
      label: "偏緊",
      badgeClass: "bg-[#fef3c7] text-[#b45309]",
      barClass: "bg-gradient-to-r from-[#f59e0b] to-[#f97316]",
      headlineClass: "text-[#b45309]",
      insight: "可用天數略少於旅程剩餘 · 留意非必要消費",
    };
  } else if (runwayRatio >= 1.15) {
    tier = {
      emoji: "🟢",
      label: "充裕",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-[#34d399] to-jade",
      headlineClass: "text-jade-deep",
      insight: `比旅程剩餘日多 ${Math.max(0, Math.floor(runwayDays - remainingDays))} 日緩衝 · 節奏健康`,
    };
  } else {
    tier = {
      emoji: "🟡",
      label: "剛剛好",
      badgeClass: "bg-jade-soft text-jade-deep",
      barClass: "bg-gradient-to-r from-jade to-[#34d399]",
      headlineClass: "text-ink",
      insight: "可用天數同旅程剩餘日數大致吻合",
    };
  }

  const runwayLabel = remaining <= 0
    ? "0"
    : !hasPace
      ? "—"
      : formatRunwayDays(runwayDays);

  return (
    <div className="rounded-3xl bg-white p-4 shadow-[var(--shadow-soft)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start gap-3 text-left transition active:scale-[0.99]"
        aria-expanded={expanded}
      >
        <span className="mt-0.5 text-lg" aria-hidden="true">
          {tier.emoji}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-soft">⏳ 預算可用天數</p>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tier.badgeClass}`}>
              {tier.label}
            </span>
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <p className={`font-display text-xl font-black ${tier.headlineClass}`}>
              {remaining <= 0 ? "已用盡" : !hasPace ? "— 日" : `${runwayLabel} 日`}
            </p>
            <p className="text-sm font-semibold text-ink-faint">
              旅程剩 {remainingDays} 日
            </p>
          </div>
          {hasPace && remaining > 0 && (
            <div className="mt-2.5 h-3 overflow-hidden rounded-full bg-[#efe9e0]">
              <div
                className={`h-full rounded-full transition-all duration-700 ${tier.barClass}`}
                style={{ width: `${barWidth}%` }}
              />
            </div>
          )}
          <p className="mt-2 text-xs font-semibold text-ink-soft">{tier.insight}</p>
        </div>
        <span className="shrink-0 rounded-full border border-jade/15 bg-shell px-2 py-1 text-[10px] font-bold text-jade-deep">
          {expanded ? "收起" : "詳情"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-jade/10 pt-3">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">剩餘預算</p>
              <p className={`mt-0.5 text-sm font-black ${remaining < 0 ? "text-coral" : "text-ink"}`}>
                {formatMoney(remaining, trip.targetCurrency)}
              </p>
            </div>
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">實際日均</p>
              <p className="mt-0.5 text-sm font-black text-ink">
                {hasPace ? formatMoney(pace, trip.targetCurrency) : "—"}
              </p>
            </div>
            <div className="rounded-2xl bg-shell px-2 py-2.5">
              <p className="text-[10px] font-semibold text-ink-faint">已過日數</p>
              <p className="mt-0.5 text-sm font-black text-ink">{elapsedDays} 日</p>
            </div>
          </div>
          <p className="text-center text-[10px] leading-relaxed text-ink-faint">
            {hasPace && remaining > 0
              ? `可用天數 = 剩餘預算 ÷ 實際日均（${formatMoney(pace, trip.targetCurrency)}/日）`
              : "記帳後會用「剩餘預算 ÷ 實際日均」估算可用天數"}
          </p>
        </div>
      )}
    </div>
  );
}

export function FxRateImpactPanel({ trip, expenses, currentRate }) {
  const [expanded, setExpanded] = useState(false);

  const analysis = useMemo(() => {
    if (!expenses.length || !currentRate || currentRate <= 0) return null;

    let lockedHkd = 0;
    let currentHkd = 0;
    let totalLocal = 0;
    let rateWeighted = 0;
    const affected = [];

    expenses.forEach((e) => {
      const amount = Number(e.amount) || 0;
      const locked = Number(e.baseAmount) || 0;
      const storedRate = Number(e.storedRate) || (amount > 0 ? locked / amount : 0);
      const atCurrent = amount * currentRate;
      const entryDelta = atCurrent - locked;

      lockedHkd += locked;
      currentHkd += atCurrent;
      totalLocal += amount;
      if (amount > 0 && storedRate > 0) rateWeighted += storedRate * amount;

      if (Math.abs(entryDelta) >= 0.5) {
        affected.push({
          id: e.id,
          note: e.note,
          date: e.date,
          amount,
          locked,
          atCurrent,
          entryDelta,
          storedRate,
        });
      }
    });

    const avgStoredRate = totalLocal > 0 ? rateWeighted / totalLocal : 0;
    const delta = currentHkd - lockedHkd;
    const deltaPct = lockedHkd > 0 ? (delta / lockedHkd) * 100 : 0;
    const rateChangePct = avgStoredRate > 0 ? ((currentRate - avgStoredRate) / avgStoredRate) * 100 : 0;

    return {
      lockedHkd,
      currentHkd,
      delta,
      deltaPct,
      avgStoredRate,
      rateChangePct,
      totalLocal,
      affected: affected.sort((a, b) => Math.abs(b.entryDelta) - Math.abs(a.entryDelta)).slice(0, 5),
    };
  }, [expenses, currentRate]);

  if (!isFeatureEnabled("fx-rate-impact") || !analysis) return null;

  const { lockedHkd, currentHkd, delta, deltaPct, avgStoredRate, rateChangePct, affected } = analysis;
  const absDelta = Math.abs(delta);
  const isStable = absDelta < 10 && Math.abs(rateChangePct) < 1;
  const deltaUp = delta > 0;
  const deltaColor = isStable ? "text-ink-soft" : deltaUp ? "text-coral" : "text-jade";
  const deltaIcon = isStable ? "≈" : deltaUp ? "↑" : "↓";

  let summary;
  if (isStable) {
    summary = "匯率變動不大，記帳鎖定港幣同而家重算差唔多。";
  } else if (deltaUp) {
    summary = `若用而家匯率重算全部開支，港幣總額會多 ${formatHkd(absDelta)}（${Math.abs(deltaPct).toFixed(1)}%）。`;
  } else {
    summary = `若用而家匯率重算全部開支，港幣總額會少 ${formatHkd(absDelta)}（${Math.abs(deltaPct).toFixed(1)}%）。`;
  }

  return (
    <div className="rounded-3xl bg-white p-4 shadow-[var(--shadow-soft)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-start gap-3 text-left transition active:scale-[0.99]"
        aria-expanded={expanded}
      >
        <span className="mt-0.5 text-lg" aria-hidden="true">💱</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-soft">匯率對港幣影響</p>
            {!isStable && (
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${deltaUp ? "bg-coral/15 text-coral" : "bg-jade-soft text-jade-deep"}`}>
                {deltaIcon} {formatHkd(absDelta)}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm leading-relaxed text-ink-soft">{summary}</p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <div className="rounded-2xl bg-[#f1f5f4] px-2.5 py-2.5 text-center">
              <p className="text-[10px] font-semibold text-ink-faint">記帳鎖定（實際）</p>
              <p className="mt-0.5 text-sm font-black text-jade-deep">{formatHkd(lockedHkd)}</p>
            </div>
            <div className="rounded-2xl bg-[#f1f5f4] px-2.5 py-2.5 text-center">
              <p className="text-[10px] font-semibold text-ink-faint">而家匯率重算</p>
              <p className={`mt-0.5 text-sm font-black ${deltaColor}`}>{formatHkd(currentHkd)}</p>
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-jade/15 bg-mist px-2 py-1 text-[10px] font-bold text-ink-soft">
          {expanded ? "收起" : "詳情"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-jade/10 pt-3">
          <div className="rounded-2xl bg-mist/60 px-3 py-2.5 text-xs leading-relaxed text-ink-soft">
            <p>
              每筆開支記帳時會鎖定匯率（1 {trip.targetCurrency} = 記帳匯率 HKD），所以「記帳鎖定」係你實際記低嘅港幣總額。
            </p>
            <p className="mt-1.5">
              「而家匯率重算」係假設全部用今日匯率計 — 只供參考，唔會改你嘅記帳紀錄。
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2 text-center">
            <div className="rounded-xl bg-shell px-2 py-2">
              <p className="text-[10px] font-semibold text-ink-faint">平均記帳匯率</p>
              <p className="mt-0.5 text-xs font-black text-ink">{avgStoredRate.toFixed(4)}</p>
            </div>
            <div className="rounded-xl bg-shell px-2 py-2">
              <p className="text-[10px] font-semibold text-ink-faint">而家匯率</p>
              <p className={`mt-0.5 text-xs font-black ${Math.abs(rateChangePct) >= 1 ? (rateChangePct > 0 ? "text-coral" : "text-jade") : "text-ink"}`}>
                {currentRate.toFixed(4)}
                {Math.abs(rateChangePct) >= 0.5 && (
                  <span className="ml-1 text-[10px] font-semibold">
                    ({rateChangePct > 0 ? "+" : ""}{rateChangePct.toFixed(1)}%)
                  </span>
                )}
              </p>
            </div>
          </div>

          {affected.length > 0 && (
            <div>
              <p className="mb-2 text-[11px] font-bold text-ink-soft">受匯率影響最大嘅 {affected.length} 筆</p>
              <ul className="space-y-2">
                {affected.map((row) => (
                  <li key={row.id} className="flex items-center justify-between gap-2 rounded-xl bg-shell px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold text-ink">{row.note || "開支"}</p>
                      <p className="text-[10px] text-ink-faint">
                        {formatShortDate(row.date)} · {formatMoney(row.amount, trip.targetCurrency)} @ {row.storedRate.toFixed(4)}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-[10px] text-ink-faint">{formatHkd(row.locked)} → {formatHkd(row.atCurrent)}</p>
                      <p className={`text-xs font-bold ${row.entryDelta > 0 ? "text-coral" : "text-jade"}`}>
                        {row.entryDelta > 0 ? "+" : ""}{formatHkd(row.entryDelta)}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function PayerPaymentBreakdown({ expenses, payerTotals, paymentTotals, totalHkd, onJumpToPayer, onJumpToPayment }) {
  if (!expenses.length) return null;

  const topPayer = payerTotals[0];
  const topPayment = paymentTotals[0];
  const payerHint = topPayer
    ? `「${topPayer.label}」用咗最多（${formatHkd(topPayer.hkd)}，${topPayer.count} 筆）`
    : "記幾筆之後就會睇到邊個用咗幾多。";
  const paymentHint = topPayment
    ? `主要用「${topPayment.label}」（${formatHkd(topPayment.hkd)}）`
    : "記幾筆之後就會睇到支付方式分佈。";

  function renderRows(rows, onJump) {
    return (
      <ul className="space-y-2">
        {rows.map((row) => {
          const pct = totalHkd > 0 ? Math.round((row.hkd / totalHkd) * 100) : 0;
          return (
            <li key={row.key}>
              <button
                type="button"
                onClick={() => onJump?.(row.key)}
                className="flex w-full items-center gap-3 rounded-2xl bg-[#f1f5f4] px-3.5 py-3 text-left transition active:scale-[0.99]"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-bold text-ink">{row.label}</p>
                  <p className="mt-0.5 text-sm text-ink-soft">{row.count} 筆 · 撳我睇清單</p>
                </div>
                <div className="text-right">
                  <p className="font-display text-base font-black text-jade-deep">{formatHkd(row.hkd)}</p>
                  <p className="text-sm font-semibold text-ink-faint">{pct}%</p>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <>
      <AnalysisSectionTitle
        eyebrow="02b · 邊個用咗幾多"
        title="付款人同支付方式"
        hint={`${payerHint}；${paymentHint}。現金都計入 ppg／mo。`}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="expense-section-card">
          <p className="expense-stat-label mb-3">邊個用咗幾多</p>
          {payerTotals.length ? renderRows(payerTotals, onJumpToPayer) : (
            <p className="py-4 text-center text-sm text-ink-faint">未有付款人資料</p>
          )}
        </div>
        <div className="expense-section-card">
          <p className="expense-stat-label mb-3">支付方式分佈</p>
          {paymentTotals.length ? renderRows(paymentTotals, onJumpToPayment) : (
            <p className="py-4 text-center text-sm text-ink-faint">未有支付方式資料</p>
          )}
        </div>
      </div>
    </>
  );
}

const LIST_SORT_OPTIONS = [
  { id: "date-desc", label: "最新", hint: "新記錄在上" },
  { id: "date-asc", label: "最舊", hint: "舊記錄在上" },
  { id: "amount-desc", label: "金額↓", hint: "大額優先" },
  { id: "amount-asc", label: "金額↑", hint: "細額優先" },
];

export function ExpenseListSortBar({ listSort, setListSort }) {
  if (!isFeatureEnabled("expense-list-sort")) return null;

  const active = LIST_SORT_OPTIONS.find((o) => o.id === listSort) || LIST_SORT_OPTIONS[0];

  return (
    <div className="rounded-2xl border border-jade/10 bg-white/80 px-2.5 py-2 shadow-[var(--shadow-soft)]">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-faint">排序</p>
        <p className="text-[10px] font-semibold text-ink-soft">{active.hint}</p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {LIST_SORT_OPTIONS.map((opt) => {
          const isActive = listSort === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => setListSort(opt.id)}
              className={`min-h-8 rounded-xl border px-2.5 text-xs font-bold transition active:scale-95 ${
                isActive ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"
              }`}
              aria-pressed={isActive}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function FilteredCategorySummary({ trip, expenses, filterCategory, totalSpent }) {
  if (!isFeatureEnabled("category-filter") || filterCategory === "all") return null;

  const cat = EXPENSE_CATEGORIES.find((c) => c.id === filterCategory);
  const filtered = expenses.filter((e) => e.categoryId === filterCategory);
  if (!filtered.length) return null;

  const sum = filtered.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const sumHkd = filtered.reduce((s, e) => s + (Number(e.baseAmount) || 0), 0);
  const pct = totalSpent > 0 ? Math.round((sum / totalSpent) * 100) : 0;

  return (
    <div
      className="rounded-2xl border border-jade/20 bg-jade-soft/50 px-4 py-3 shadow-[var(--shadow-soft)]"
      style={{ borderLeftColor: cat?.color || "#0d9488", borderLeftWidth: 4 }}
    >
      <div className="flex items-center gap-2">
        <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: cat?.color || "#64748b" }} />
        <p className="text-sm font-bold text-ink">{cat?.label || filterCategory}</p>
        <span className="ml-auto rounded-full bg-white/80 px-2 py-0.5 text-[10px] font-bold text-jade-deep">
          篩選中
        </span>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2 text-center">
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">筆數</p>
          <p className="text-sm font-black text-ink">{filtered.length}</p>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">小計</p>
          <p className="text-sm font-black text-ink">{formatMoney(sum, trip.targetCurrency)}</p>
        </div>
        <div>
          <p className="text-[10px] font-semibold text-ink-faint">佔總支出</p>
          <p className="text-sm font-black text-jade-deep">{pct}%</p>
        </div>
      </div>
      <p className="mt-1.5 text-center text-[10px] text-ink-faint">{formatHkd(sumHkd)}</p>
    </div>
  );
}

export function ExpenseListExtras({
  trip,
  expenses,
  filterCategory,
  setFilterCategory,
  filterPayer = "all",
  setFilterPayer,
  filterPaymentMethod = "all",
  setFilterPaymentMethod,
  payerTotals = [],
  paymentTotals = [],
  search,
  setSearch,
  searchMatchCount = 0,
  searchPoolCount = 0,
  showHkd,
  setShowHkd,
}) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const showFilter = isFeatureEnabled("category-filter");
  const showSearch = isFeatureEnabled("expense-search");
  const showToggle = isFeatureEnabled("hkd-list-toggle");
  const hasPayerFilter = filterPayer !== "all";
  const hasPaymentFilter = filterPaymentMethod !== "all";
  const hasCategoryFilter = filterCategory !== "all";
  const hasActiveFilter = hasPayerFilter || hasPaymentFilter || hasCategoryFilter || Boolean(search.trim());

  const countByCat = useMemo(() => {
    const map = {};
    expenses.forEach((e) => {
      map[e.categoryId] = (map[e.categoryId] || 0) + 1;
    });
    return map;
  }, [expenses]);

  if (!showFilter && !showSearch && !showToggle && !payerTotals.length && !paymentTotals.length) return null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {(showFilter || showSearch || payerTotals.length > 0 || paymentTotals.length > 0) && (
          <button
            type="button"
            onClick={() => setFiltersOpen((v) => !v)}
            className={`min-h-8 rounded-xl border px-2.5 text-xs font-bold ${hasActiveFilter || filtersOpen ? "badge-active border-transparent" : "border-jade/15 bg-white text-ink-soft"}`}
          >
            {filtersOpen ? "收起篩選" : "篩選／搜尋"}
            {hasActiveFilter && !filtersOpen ? " ✓" : ""}
          </button>
        )}
        {showToggle && (
          <button
            type="button"
            onClick={() => setShowHkd((v) => !v)}
            className="min-h-8 rounded-xl border border-jade/15 bg-white px-2.5 text-xs font-bold text-ink"
          >
            {showHkd ? "港幣" : trip.targetCurrency}
          </button>
        )}
      </div>

      {filtersOpen && (
        <div className="space-y-2 rounded-xl border border-jade/10 bg-white/80 p-2">
      {showSearch && (
        <div className="relative">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜尋…"
              className="h-9 w-full rounded-xl border border-jade/15 bg-mist px-3 text-sm outline-none ring-jade focus:ring-2"
            />
            {search.trim() && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-ink-faint"
                aria-label="清除搜尋"
              >
                ✕
              </button>
            )}
          {search.trim() && (
            <p className="mt-1 px-0.5 text-[10px] font-semibold text-ink-soft">
              {searchMatchCount > 0 ? `找到 ${searchMatchCount} 筆` : "搵唔到"}
            </p>
          )}
        </div>
      )}
      {showFilter && (
        <div>
          <p className="expense-stat-label mb-2">分類篩選</p>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setFilterCategory("all")}
              className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${filterCategory === "all" ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
            >
              全部
              <span className="ml-1 opacity-70">({expenses.length})</span>
            </button>
            {EXPENSE_CATEGORIES.map((c) => {
              const cnt = countByCat[c.id] || 0;
              if (cnt === 0) return null;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setFilterCategory(c.id)}
                  className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${filterCategory === c.id ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: c.color }} />
                    {c.label}
                    <span className="opacity-70">({cnt})</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {(payerTotals.length > 0 || paymentTotals.length > 0) && (
        <div className="space-y-2">
          {payerTotals.length > 0 && (
            <div>
              <p className="expense-stat-label mb-2">付款人篩選</p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setFilterPayer?.("all")}
                  className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${!hasPayerFilter ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
                >
                  全部
                </button>
                {payerTotals.map((row) => (
                  <button
                    key={row.key}
                    type="button"
                    onClick={() => setFilterPayer?.(row.key)}
                    className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${filterPayer === row.key ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
                  >
                    {row.label}
                    <span className="ml-1 opacity-70">({row.count})</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {paymentTotals.length > 0 && (
            <div>
              <p className="expense-stat-label mb-2">支付方式篩選</p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setFilterPaymentMethod?.("all")}
                  className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${!hasPaymentFilter ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
                >
                  全部
                </button>
                {paymentTotals.map((row) => (
                  <button
                    key={row.key}
                    type="button"
                    onClick={() => setFilterPaymentMethod?.(row.key)}
                    className={`min-h-9 rounded-2xl border px-3 text-xs font-bold ${filterPaymentMethod === row.key ? "badge-active border-transparent" : "border-jade/15 bg-mist text-ink-soft"}`}
                  >
                    {row.label}
                    <span className="ml-1 opacity-70">({row.count})</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
        </div>
      )}
    </div>
  );
}

const CATEGORY_NOTE_TEMPLATES = {
  food: [
    { text: "午餐", emoji: "🍱" },
    { text: "晚餐", emoji: "🍜" },
    { text: "早餐", emoji: "🥐" },
    { text: "宵夜", emoji: "🌙" },
  ],
  cafe: [
    { text: "咖啡", emoji: "☕" },
    { text: "甜品", emoji: "🍰" },
    { text: "下午茶", emoji: "🫖" },
  ],
  shopping: [
    { text: "手信", emoji: "🎁" },
    { text: "藥妝", emoji: "💊" },
    { text: "超市", emoji: "🛒" },
    { text: "免稅", emoji: "🛍️" },
  ],
  transport: [
    { text: "地鐵", emoji: "🚇" },
    { text: "的士", emoji: "🚕" },
    { text: "巴士", emoji: "🚌" },
    { text: "新幹線", emoji: "🚄" },
  ],
  attractions: [
    { text: "門票", emoji: "🎫" },
    { text: "體驗", emoji: "🎢" },
    { text: "溫泉", emoji: "♨️" },
  ],
  hotel: [
    { text: "住宿", emoji: "🏨" },
    { text: "加床", emoji: "🛏️" },
  ],
  other: [
    { text: "雜項", emoji: "📦" },
    { text: "小費", emoji: "💴" },
    { text: "提款", emoji: "🏧" },
  ],
};

const COMMON_NOTE_TEMPLATES = [
  { text: "午餐", emoji: "🍱" },
  { text: "晚餐", emoji: "🍜" },
  { text: "咖啡", emoji: "☕" },
  { text: "交通", emoji: "🚇" },
  { text: "超市", emoji: "🛒" },
  { text: "手信", emoji: "🎁" },
];

function NoteTemplateChip({ text, emoji, active, onPick }) {
  return (
    <button
      type="button"
      onClick={() => onPick(text)}
      className={`inline-flex min-h-9 items-center gap-1 rounded-2xl border px-3 text-xs font-bold transition active:scale-95 ${active ? "badge-active border-transparent shadow-sm" : "border-jade/15 bg-mist text-ink-soft"}`}
    >
      {emoji && <span aria-hidden="true">{emoji}</span>}
      <span>{text}</span>
    </button>
  );
}

const CATEGORY_EMOJI = {
  food: "🍜",
  cafe: "☕",
  shopping: "🛍️",
  transport: "🚇",
  attractions: "🎡",
  hotel: "🏨",
  other: "💸",
};

export function DuplicateLastPanel({ trip, expenses, onDuplicate, editingId }) {
  if (!isFeatureEnabled("duplicate-last") || editingId || !expenses.length) return null;

  const last = expenses[expenses.length - 1];
  const cat = EXPENSE_CATEGORIES.find((c) => c.id === last.categoryId);

  return (
    <button
      type="button"
      onClick={() => onDuplicate(last)}
      className="flex w-full items-center justify-between gap-2 rounded-xl border border-jade/15 bg-jade-soft/50 px-2.5 py-2 text-left transition active:scale-[0.99]"
    >
      <span className="min-w-0 truncate text-xs font-semibold text-ink-soft">
        ⎘ 複製上一筆：<span className="font-bold text-ink">{last.note || cat?.label || "開支"}</span>
        {" · "}{formatMoney(last.amount, trip.targetCurrency)}
      </span>
      <span className="shrink-0 text-[10px] font-bold text-jade-deep">複製</span>
    </button>
  );
}

export function QuickAddHelpers({ note, setNote, expenses = [], categoryId = "food" }) {
  const templates = isFeatureEnabled("note-templates");

  const categoryTemplates = CATEGORY_NOTE_TEMPLATES[categoryId] || COMMON_NOTE_TEMPLATES;

  const recentNotes = useMemo(() => {
    const catLabels = new Set(EXPENSE_CATEGORIES.map((c) => c.label));
    const seen = new Set();
    const result = [];
    for (let i = expenses.length - 1; i >= 0 && result.length < 4; i -= 1) {
      const t = (expenses[i].note || "").trim();
      if (!t || t.length > 20 || catLabels.has(t) || seen.has(t)) continue;
      seen.add(t);
      result.push(t);
    }
    return result;
  }, [expenses]);

  if (!templates) return null;

  return (
    <div className="expense-chip-row">
      {categoryTemplates.map(({ text, emoji }) => (
        <NoteTemplateChip
          key={`cat-${text}`}
          text={text}
          emoji={emoji}
          active={note === text}
          onPick={setNote}
        />
      ))}
      {recentNotes.map((t) => (
        <NoteTemplateChip
          key={`recent-${t}`}
          text={t}
          emoji="🕐"
          active={note === t}
          onPick={setNote}
        />
      ))}
    </div>
  );
}

export function EmptyStateTip({ hasExpenses }) {
  if (hasExpenses || !isFeatureEnabled("empty-state-tips")) return null;
  return (
    <li className="rounded-2xl border border-dashed border-jade/20 bg-white/50 px-4 py-6 text-center text-sm text-ink-soft">
      尚未記帳 — 試吓用上方快速記帳，或撳右下角 ＋ 即場記一筆。
    </li>
  );
}
