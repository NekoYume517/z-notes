//! Server-side AI usage accounting: aggregates the per-account `ai_usage`
//! rows (schema migration 9) into the same summary shape the desktop settings
//! "用量" page consumes.
//!
//! Mirrors `znotes_core::ai::usage` (UTC calendar days, zero-filled daily
//! series, per-model breakdown) while scoping every row to one account.

use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::store::AiUsageRecord;

/// Current Unix time in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Howard Hinnant's `civil_from_days`: days since the Unix epoch to a date.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Format a Unix day count as `YYYY-MM-DD`.
pub fn date_for_day(day: i64) -> String {
    let (year, month, date) = civil_from_days(day);
    format!("{year:04}-{month:02}-{date:02}")
}

/// Current UTC date as `YYYY-MM-DD`.
pub fn today_utc(now_ms: i64) -> String {
    date_for_day(now_ms.div_euclid(86_400_000))
}

/// Totals over a range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
pub struct UsageTotals {
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

impl UsageTotals {
    fn add(&mut self, prompt: u64, completion: u64, total: u64) {
        self.requests += 1;
        self.prompt_tokens += prompt;
        self.completion_tokens += completion;
        self.total_tokens += total;
    }
}

/// One calendar day (UTC `YYYY-MM-DD`) in the range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DailyUsage {
    pub date: String,
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// Usage grouped by `(provider, model)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelUsage {
    pub provider: String,
    pub model: String,
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// Aggregated usage returned to the settings "用量" page (wire shape matches
/// the desktop `AiUsageSummaryDto`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct UsageSummary {
    /// Number of days covered (including today).
    pub days: u32,
    pub start_date: String,
    pub end_date: String,
    pub totals: UsageTotals,
    /// One entry per day in the range (oldest → newest), zero-filled.
    pub daily: Vec<DailyUsage>,
    /// Per-model breakdown sorted by total tokens (descending).
    pub by_model: Vec<ModelUsage>,
}

/// Aggregate one account's usage rows for the last `days` UTC calendar days.
///
/// `records` must already be filtered to the account and to
/// `created_at_ms >= start_day * 86_400_000` (see
/// [`crate::store::Store::ai_usage_since`]).
pub fn summarize_usage(records: &[AiUsageRecord], days: u32, now_ms: i64) -> UsageSummary {
    let days = days.clamp(1, 365);
    let today = now_ms.div_euclid(86_400_000);
    let start_day = today - i64::from(days) + 1;

    #[derive(Default)]
    struct DayTotals {
        prompt: u64,
        completion: u64,
        total: u64,
        requests: u64,
    }
    let mut per_day: BTreeMap<i64, DayTotals> = BTreeMap::new();
    let mut per_model: BTreeMap<(String, String), UsageTotals> = BTreeMap::new();
    let mut totals = UsageTotals::default();

    for record in records {
        let prompt = record.prompt_tokens;
        let completion = record.completion_tokens;
        let total = if record.total_tokens == 0 {
            prompt.saturating_add(completion)
        } else {
            record.total_tokens
        };
        let day = record.created_at_ms.div_euclid(86_400_000);
        if day < start_day || day > today {
            continue;
        }
        let entry = per_day.entry(day).or_default();
        entry.prompt += prompt;
        entry.completion += completion;
        entry.total += total;
        entry.requests += 1;
        per_model
            .entry((record.provider.clone(), record.model.clone()))
            .or_default()
            .add(prompt, completion, total);
        totals.add(prompt, completion, total);
    }

    let mut daily = Vec::with_capacity(days as usize);
    for day in start_day..=today {
        let date = date_for_day(day);
        match per_day.remove(&day) {
            Some(entry) => daily.push(DailyUsage {
                date,
                requests: entry.requests,
                prompt_tokens: entry.prompt,
                completion_tokens: entry.completion,
                total_tokens: entry.total,
            }),
            None => daily.push(DailyUsage {
                date,
                requests: 0,
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
            }),
        }
    }

    let mut by_model: Vec<ModelUsage> = per_model
        .into_iter()
        .map(|((provider, model), totals)| ModelUsage {
            provider,
            model,
            requests: totals.requests,
            prompt_tokens: totals.prompt_tokens,
            completion_tokens: totals.completion_tokens,
            total_tokens: totals.total_tokens,
        })
        .collect();
    by_model.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.requests.cmp(&a.requests))
            .then_with(|| a.model.cmp(&b.model))
            .then_with(|| a.provider.cmp(&b.provider))
    });

    UsageSummary {
        days,
        start_date: date_for_day(start_day),
        end_date: date_for_day(today),
        totals,
        daily,
        by_model,
    }
}
