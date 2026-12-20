//! Local AI usage accounting: one row per model request, stored in the vault
//! database (`ai_usage`, schema migration 10) and aggregated for the usage
//! charts in settings.

use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::agent::civil_from_days;

/// One recorded model request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsageRecord {
    /// Unix milliseconds when the request finished.
    pub created_at_ms: i64,
    /// Provider id (`deepseek` / `custom`).
    pub provider: String,
    /// Model id reported by the response (or the configured model).
    pub model: String,
    /// Request category (`chat`, `tool-loop`, …).
    pub request_kind: String,
    /// Conversation / turn identifier, for grouping.
    pub session_id: Option<String>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// Current Unix time in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Record one model request. Tokens are stored as non-negative integers;
/// `total_tokens` falls back to prompt + completion when zero.
pub fn record_usage(conn: &Connection, record: &UsageRecord) -> Result<(), rusqlite::Error> {
    let total = if record.total_tokens == 0 {
        record.prompt_tokens.saturating_add(record.completion_tokens)
    } else {
        record.total_tokens
    };
    conn.execute(
        "INSERT INTO ai_usage \
         (created_at_ms, provider, model, request_kind, session_id, prompt_tokens, completion_tokens, total_tokens) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            record.created_at_ms,
            record.provider,
            record.model,
            if record.request_kind.trim().is_empty() {
                "chat"
            } else {
                record.request_kind.trim()
            },
            record.session_id,
            record.prompt_tokens as i64,
            record.completion_tokens as i64,
            total as i64,
        ],
    )?;
    Ok(())
}

/// Totals over a range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailyUsage {
    pub date: String,
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// Usage grouped by `(provider, model)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelUsage {
    pub provider: String,
    pub model: String,
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// Aggregated usage returned to the settings "用量" page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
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

/// Format a Unix day count as `YYYY-MM-DD`.
pub fn date_for_day(day: i64) -> String {
    let (year, month, date) = civil_from_days(day);
    format!("{year:04}-{month:02}-{date:02}")
}

/// Aggregate the last `days` days of usage (UTC calendar days).
///
/// `now_ms` is injectable for tests; pass [`now_ms()`] in production.
pub fn usage_summary(
    conn: &Connection,
    days: u32,
    now_ms: i64,
) -> Result<UsageSummary, rusqlite::Error> {
    let days = days.clamp(1, 365);
    let today = now_ms.div_euclid(86_400_000);
    let start_day = today - i64::from(days) + 1;
    let start_ms = start_day.saturating_mul(86_400_000);

    struct DayTotals {
        prompt: u64,
        completion: u64,
        total: u64,
        requests: u64,
    }
    let mut per_day: BTreeMap<i64, DayTotals> = BTreeMap::new();
    let mut per_model: BTreeMap<(String, String), UsageTotals> = BTreeMap::new();
    let mut totals = UsageTotals::default();

    let mut stmt = conn.prepare(
        "SELECT created_at_ms, provider, model, prompt_tokens, completion_tokens, total_tokens \
         FROM ai_usage WHERE created_at_ms >= ?1 ORDER BY created_at_ms ASC, id ASC",
    )?;
    let rows = stmt.query_map([start_ms], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
        ))
    })?;
    for row in rows {
        let (created_at_ms, provider, model, prompt, completion, total) = row?;
        let prompt = prompt.max(0) as u64;
        let completion = completion.max(0) as u64;
        let total = if total <= 0 {
            prompt.saturating_add(completion)
        } else {
            total as u64
        };
        let day = created_at_ms.div_euclid(86_400_000);
        let entry = per_day.entry(day).or_insert(DayTotals {
            prompt: 0,
            completion: 0,
            total: 0,
            requests: 0,
        });
        entry.prompt += prompt;
        entry.completion += completion;
        entry.total += total;
        entry.requests += 1;
        per_model
            .entry((provider, model))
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

    Ok(UsageSummary {
        days,
        start_date: date_for_day(start_day),
        end_date: date_for_day(today),
        totals,
        daily,
        by_model,
    })
}
