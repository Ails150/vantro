// lib/debt/boe-base-rate.ts
//
// Bank of England Bank Rate, for statutory late payment interest.
//
// SOURCE. Bank of England series IUDBEDR (official Bank Rate), downloaded as
// daily CSV from the Bank's statistical database on 13 Nov 2026:
//   https://www.bankofengland.co.uk/boeapps/database/Bank-Rate.asp
// The table below is every change since 2018, and was checked against the
// daily series: the rate in force at close of business on every 30 June and 31
// December from 2018 to 30 June 2026 matches (tests/unit/debt-interest.spec.ts
// pins those values).
//
// KNOWN_UNTIL is the last day the downloaded series covered. A reference date
// after it is refused, not guessed: a rate change announced after that day
// would make a guessed figure wrong on a document asking for money. To extend,
// re-download the series, add any changes, and move KNOWN_UNTIL.

/** Changes in Bank Rate: the date it took effect, and the new rate in percent. */
export const BANK_RATE_CHANGES: ReadonlyArray<{ from: string; rate: number }> = [
  { from: "2018-08-02", rate: 0.75 },
  { from: "2020-03-11", rate: 0.25 },
  { from: "2020-03-19", rate: 0.1 },
  { from: "2021-12-16", rate: 0.25 },
  { from: "2022-02-03", rate: 0.5 },
  { from: "2022-03-17", rate: 0.75 },
  { from: "2022-05-05", rate: 1 },
  { from: "2022-06-16", rate: 1.25 },
  { from: "2022-08-04", rate: 1.75 },
  { from: "2022-09-22", rate: 2.25 },
  { from: "2022-11-03", rate: 3 },
  { from: "2022-12-15", rate: 3.5 },
  { from: "2023-02-02", rate: 4 },
  { from: "2023-03-23", rate: 4.25 },
  { from: "2023-05-11", rate: 4.5 },
  { from: "2023-06-22", rate: 5 },
  { from: "2023-08-03", rate: 5.25 },
  { from: "2024-08-01", rate: 5 },
  { from: "2024-11-07", rate: 4.75 },
  { from: "2025-02-06", rate: 4.5 },
  { from: "2025-05-08", rate: 4.25 },
  { from: "2025-08-07", rate: 4 },
  { from: "2025-12-18", rate: 3.75 },
  { from: "2026-11-05", rate: 4 },
]

/** The rate in force before the first change listed. */
const RATE_BEFORE_TABLE = 0.5
/** Earliest date the table can answer for (the series starts 2 Jan 2018). */
export const KNOWN_FROM = "2018-01-02"
/** Last day of the downloaded series. */
export const KNOWN_UNTIL = "2026-11-12"

export const BOE_SOURCE =
  "Bank of England, Bank Rate (series IUDBEDR), bankofengland.co.uk/boeapps/database/Bank-Rate.asp"

/** Bank Rate in force at close of business on `date` (YYYY-MM-DD), or null if outside the table. */
export function bankRateOn(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  if (date < KNOWN_FROM || date > KNOWN_UNTIL) return null
  let rate = RATE_BEFORE_TABLE
  for (const c of BANK_RATE_CHANGES) {
    if (c.from <= date) rate = c.rate
    else break
  }
  return rate
}

/**
 * The reference date for a debt that became overdue on `overdueFrom`
 * (the first day interest runs, YYYY-MM-DD).
 *
 * Debts falling overdue 1 Jan - 30 Jun take the rate in force on the previous
 * 31 December; 1 Jul - 31 Dec take the rate on 30 June of the same year.
 */
export function referenceDateFor(overdueFrom: string): string {
  const [y, m] = overdueFrom.split("-").map(Number)
  return m <= 6 ? `${y - 1}-12-31` : `${y}-06-30`
}
