//! Text for table cells: dates.

/// Days since 1970-01-01 to a calendar date, in the proleptic Gregorian calendar.
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `2024-03-09 14:05` in UTC for a time in milliseconds since the epoch. An unknown time
/// (zero or less) gives a dash.
pub fn fmt_date(ms: i64) -> String {
    if ms <= 0 {
        return "-".to_owned();
    }
    let secs = ms / 1000;
    let (y, m, d) = civil(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}",
        rem / 3600,
        rem % 3600 / 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_utc_and_zero_padded() {
        assert_eq!(fmt_date(0), "-");
        assert_eq!(
            fmt_date(86_400_000 + 3_600_000 * 5 + 60_000 * 7),
            "1970-01-02 05:07"
        );
        assert_eq!(fmt_date(1_709_993_100_000), "2024-03-09 14:05");
        // a leap day
        assert_eq!(fmt_date(1_709_164_800_000), "2024-02-29 00:00");
    }
}
