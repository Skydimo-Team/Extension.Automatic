use chrono::{Datelike, NaiveDateTime, NaiveTime, Timelike};
use serde_json::Value;

pub(super) enum Condition {
    Point(NaiveTime),
    Range { start: NaiveTime, end: NaiveTime },
    Weekday(u64),
}

impl Condition {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        match value.get("kind")?.as_str()? {
            "time_point" => Some(Self::Point(parse_time(value.get("time")?)?)),
            "time_range" => {
                let start = parse_time(value.get("start")?)?;
                let end = parse_time(value.get("end")?)?;
                (start != end).then_some(Self::Range { start, end })
            }
            "weekday" => {
                let day = value.get("day")?.as_u64()?;
                (1..=7).contains(&day).then_some(Self::Weekday(day))
            }
            _ => None,
        }
    }

    pub(super) fn matches(&self, now: NaiveDateTime) -> bool {
        let time = now.time();
        match *self {
            Self::Point(point) => time.hour() == point.hour() && time.minute() == point.minute(),
            Self::Range { start, end } if start < end => start <= time && time < end,
            Self::Range { start, end } => time >= start || time < end,
            Self::Weekday(day) => u64::from(now.weekday().number_from_monday()) == day,
        }
    }
}

fn parse_time(value: &Value) -> Option<NaiveTime> {
    let [h1 @ b'0'..=b'9', h2 @ b'0'..=b'9', b':', m1 @ b'0'..=b'9', m2 @ b'0'..=b'9'] =
        *value.as_str()?.as_bytes() else { return None };
    let hour = u32::from(h1 - b'0') * 10 + u32::from(h2 - b'0');
    let minute = u32::from(m1 - b'0') * 10 + u32::from(m2 - b'0');
    NaiveTime::from_hms_opt(hour, minute, 0)
}
