//! What an account may see of the groups. Port of `group-access.ts`.

use std::collections::{HashMap, HashSet};

use crate::rules::{GroupRule, RESTRICTED_NAME};
use crate::types::{AgentGroups, Drive, Group, HardLinks};

/// One part of a drive that an account may not open: the sizes add up and nothing else is kept.
fn fold_into(rest: Option<Group>, hidden: &Group) -> Group {
    let Some(mut rest) = rest else {
        return Group {
            name: RESTRICTED_NAME.to_owned(),
            restricted: Some(true),
            unattributed: None,
            paths: None,
            io_devices: None,
            ..hidden.clone()
        };
    };
    rest.bytes += hidden.bytes;
    rest.errors += hidden.errors;
    rest.scanned_at = match (rest.scanned_at, hidden.scanned_at) {
        (None, h) => h,
        (r, None) => r,
        (Some(r), Some(h)) => Some(r.min(h)),
    };
    rest.stale |= hidden.stale;
    rest.not_stored |= hidden.not_stored;
    if rest.hard_links != hidden.hard_links {
        rest.hard_links = HardLinks::Unknown;
    }
    rest
}

/// The storage view of one account, by what it may open (`may_open` answers for a list of folders).
///
/// - A group stays only when the account may open every folder of its rule. The bytes of the other groups on a drive go into one
///   "Other (no access)" part, with no name, no path and no IO labels, so the totals stay right.
/// - A drive stays only when the account may open one of its mount points or one of its groups. Its mount points are named only where the
///   account may open them. Every other drive of the node folds into one node-level "Other (no access)" drive: its size only.
pub fn restrict_groups(
    report: &AgentGroups,
    rules: &[GroupRule],
    may_open: &dyn Fn(&[String]) -> Vec<bool>,
) -> AgentGroups {
    let mut folders: Vec<String> = Vec::new();
    for p in rules
        .iter()
        .flat_map(|r| r.paths.iter())
        .chain(report.drives.iter().flat_map(|d| d.mounts.iter()))
    {
        if !folders.contains(p) {
            folders.push(p.clone());
        }
    }
    let answers = if folders.is_empty() {
        Vec::new()
    } else {
        may_open(&folders)
    };
    let open: HashMap<&str, bool> = folders
        .iter()
        .enumerate()
        .map(|(i, p)| (p.as_str(), answers.get(i) == Some(&true)))
        .collect();
    let is_open = |p: &String| open.get(p.as_str()) == Some(&true);
    let allowed: HashSet<&str> = rules
        .iter()
        .filter(|r| r.paths.iter().all(is_open))
        .map(|r| r.name.as_str())
        .collect();
    let paths_of: HashMap<&str, &Vec<String>> =
        rules.iter().map(|r| (r.name.as_str(), &r.paths)).collect();
    let mut drives: Vec<Drive> = Vec::new();
    let mut folded: Option<Group> = None;
    for drive in &report.drives {
        let mounts: Vec<String> = drive
            .mounts
            .iter()
            .filter(|m| is_open(m))
            .cloned()
            .collect();
        let has_group = drive
            .groups
            .iter()
            .any(|g| !g.is_unattributed() && allowed.contains(g.name.as_str()));
        if mounts.is_empty() && !has_group {
            for g in &drive.groups {
                folded = Some(fold_into(folded.take(), g));
            }
            continue;
        }
        let mut kept: Vec<Group> = Vec::new();
        let mut rest: Option<Group> = None;
        for g in &drive.groups {
            if g.is_unattributed() {
                kept.push(g.clone());
            } else if allowed.contains(g.name.as_str()) {
                let mut k = g.clone();
                k.paths = paths_of.get(g.name.as_str()).map(|p| (*p).clone());
                kept.push(k);
            } else {
                rest = Some(fold_into(rest.take(), g));
            }
        }
        kept.extend(rest);
        drives.push(Drive {
            mounts,
            groups: kept,
            ..drive.clone()
        });
    }
    if let Some(f) = folded {
        drives.push(Drive {
            id: "restricted".to_owned(),
            restricted: Some(true),
            devices: Vec::new(),
            mounts: Vec::new(),
            used_bytes: None,
            capacity_bytes: None,
            overage_bytes: 0,
            groups: vec![f],
        });
    }
    AgentGroups {
        node: report.node.clone(),
        labels: report
            .labels
            .iter()
            .filter(|l| allowed.contains(l.name.as_str()))
            .cloned()
            .collect(),
        drives,
    }
}

/// The folders of each rule, for the full view: an administrator opens every group.
pub fn with_group_paths(report: &AgentGroups, rules: &[GroupRule]) -> AgentGroups {
    let paths_of: HashMap<&str, &Vec<String>> =
        rules.iter().map(|r| (r.name.as_str(), &r.paths)).collect();
    let mut out = report.clone();
    for drive in &mut out.drives {
        for g in &mut drive.groups {
            if let Some(p) = paths_of
                .get(g.name.as_str())
                .filter(|_| !g.is_unattributed())
            {
                g.paths = Some((*p).clone());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BlockDrive, Label};
    use std::collections::BTreeMap;

    fn group(name: &str, bytes: i64) -> Group {
        Group {
            name: name.to_owned(),
            bytes,
            scanned_at: Some(100),
            stale: false,
            not_stored: false,
            errors: 0,
            hard_links: HardLinks::Normal,
            unattributed: None,
            restricted: None,
            paths: None,
            io_devices: Some(vec!["disk3".to_owned()]),
        }
    }

    fn rule(name: &str, paths: &[&str], label: bool) -> GroupRule {
        GroupRule {
            name: name.to_owned(),
            paths: paths.iter().map(|p| (*p).to_owned()).collect(),
            exclude: Vec::new(),
            labels: if label {
                BTreeMap::from([("container".to_owned(), name.to_owned())])
            } else {
                BTreeMap::new()
            },
        }
    }

    fn drive(id: &str, mounts: &[&str], groups: Vec<Group>) -> Drive {
        Drive {
            id: id.to_owned(),
            restricted: None,
            devices: vec![BlockDrive {
                name: id.to_owned(),
                model: Some("Model".to_owned()),
            }],
            mounts: mounts.iter().map(|m| (*m).to_owned()).collect(),
            used_bytes: Some(1000),
            capacity_bytes: Some(4000),
            overage_bytes: 7,
            groups,
        }
    }

    fn report() -> AgentGroups {
        let mut un = group("Unattributed", 300);
        un.unattributed = Some(true);
        un.io_devices = None;
        AgentGroups {
            node: "n".to_owned(),
            drives: vec![
                drive(
                    "a",
                    &["/", "/data"],
                    vec![group("Mine", 100), group("Theirs", 200), un],
                ),
                drive("b", &["/secret"], vec![group("Hidden", 50)]),
            ],
            labels: vec![
                Label {
                    name: "Mine".to_owned(),
                    matching: BTreeMap::from([("container".to_owned(), "Mine".to_owned())]),
                },
                Label {
                    name: "Theirs".to_owned(),
                    matching: BTreeMap::new(),
                },
            ],
        }
    }

    fn rules() -> Vec<GroupRule> {
        vec![
            rule("Mine", &["/data/mine"], true),
            rule("Theirs", &["/data/theirs"], false),
            rule("Hidden", &["/secret/x"], false),
        ]
    }

    #[test]
    fn nothing_open_fails_closed_into_one_part() {
        let out = restrict_groups(&report(), &rules(), &|p| vec![false; p.len()]);
        // drive a has no open mount and no allowed group: it folds with b into the node level part
        assert_eq!(out.drives.len(), 1);
        let d = &out.drives[0];
        assert_eq!(d.id, "restricted");
        assert_eq!(d.restricted, Some(true));
        assert!(d.devices.is_empty() && d.mounts.is_empty());
        assert_eq!(
            (d.used_bytes, d.capacity_bytes, d.overage_bytes),
            (None, None, 0)
        );
        assert_eq!(d.groups.len(), 1);
        assert_eq!(d.groups[0].name, RESTRICTED_NAME);
        assert_eq!(d.groups[0].bytes, 650, "the totals stay right");
        assert!(d.groups[0].io_devices.is_none() && d.groups[0].paths.is_none());
        assert_eq!(d.groups[0].unattributed, None);
        assert!(out.labels.is_empty());
        let text = serde_json::to_string(&out).unwrap();
        for leak in [
            "Mine", "Theirs", "Hidden", "/data", "/secret", "disk3", "Model",
        ] {
            assert!(!text.contains(leak), "{leak} leaked: {text}");
        }
    }

    #[test]
    fn open_folders_keep_their_groups_and_hide_the_rest() {
        let open = |p: &[String]| {
            p.iter()
                .map(|x| x == "/data/mine" || x == "/data")
                .collect()
        };
        let out = restrict_groups(&report(), &rules(), &open);
        assert_eq!(out.drives.len(), 2);
        let a = &out.drives[0];
        assert_eq!(a.mounts, ["/data"]);
        let names: Vec<&str> = a.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["Mine", "Unattributed", RESTRICTED_NAME]);
        assert_eq!(
            a.groups[0].paths.as_deref(),
            Some(&["/data/mine".to_owned()][..])
        );
        let rest = &a.groups[2];
        assert_eq!((rest.bytes, rest.restricted), (200, Some(true)));
        assert!(rest.paths.is_none() && rest.io_devices.is_none());
        assert_eq!(out.drives[1].id, "restricted");
        assert_eq!(out.drives[1].groups[0].bytes, 50);
        assert_eq!(out.labels.len(), 1);
        assert_eq!(out.labels[0].name, "Mine");
    }

    #[test]
    fn a_group_needs_every_folder_open() {
        let mut r = rules();
        r[0].paths.push("/data/other".to_owned());
        let open = |p: &[String]| p.iter().map(|x| x == "/data/mine").collect();
        let out = restrict_groups(&report(), &r, &open);
        assert!(
            out.drives
                .iter()
                .all(|d| d.groups.iter().all(|g| g.name != "Mine"))
        );
    }

    #[test]
    fn folding_keeps_the_oldest_scan_and_marks() {
        let mut a = group("A", 10);
        a.scanned_at = Some(50);
        a.stale = true;
        let mut b = group("B", 5);
        b.scanned_at = None;
        b.hard_links = HardLinks::Heavy;
        let f = fold_into(Some(fold_into(None, &a)), &b);
        assert_eq!((f.bytes, f.scanned_at, f.stale), (15, Some(50), true));
        assert_eq!(f.hard_links, HardLinks::Unknown);
        assert_eq!(f.restricted, Some(true));
    }

    #[test]
    fn the_full_view_names_the_folders() {
        let out = with_group_paths(&report(), &rules());
        let g = &out.drives[0].groups;
        assert_eq!(g[0].paths.as_deref(), Some(&["/data/mine".to_owned()][..]));
        assert!(g[2].paths.is_none(), "Unattributed has no folders");
    }
}
