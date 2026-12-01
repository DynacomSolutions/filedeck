//! The group rules file: `{ "<node>": [ { name, paths, exclude?, labels? } ] }`. Port of `group-rules.ts`.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Map, Value};

use crate::posix::{contains_path, normalize};

/// One group of a node: prefix rules with exclusions and IO labels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupRule {
    pub name: String,
    pub paths: Vec<String>,
    pub exclude: Vec<String>,
    pub labels: BTreeMap<String, String>,
}

/// The name of the part of a drive that an account may not open.
pub const RESTRICTED_NAME: &str = "No access";

fn reserved(name: &str) -> bool {
    let l = name.to_lowercase();
    l == "unattributed" || l == RESTRICTED_NAME.to_lowercase()
}

fn object(v: &Value) -> Result<&Map<String, Value>, String> {
    v.as_object().ok_or_else(|| "expected an object".to_owned())
}

fn prefixes(v: &Value) -> Result<Vec<String>, String> {
    let items = v
        .as_array()
        .ok_or_else(|| "expected an array of path prefixes".to_owned())?;
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let bad = || "expected an absolute path prefix".to_owned();
        let p = item.as_str().ok_or_else(bad)?;
        if !p.starts_with('/')
            || p.contains('\0')
            || p.contains('\\')
            || p.split('/').any(|s| s == "..")
        {
            return Err(bad());
        }
        let n = normalize(p);
        let n = n.strip_suffix('/').unwrap_or(&n);
        let n = if n.is_empty() { "/" } else { n }.to_owned();
        if !out.contains(&n) {
            out.push(n);
        }
    }
    Ok(out)
}

fn exact_label_key(k: &str) -> bool {
    let mut chars = k.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The rules of `node` in the JSON text. A node with no entry has no rules. Any fault in the file is an error.
pub fn parse_group_rules(text: &str, node: &str) -> Result<Vec<GroupRule>, String> {
    let root: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let by_node = object(&root)?;
    let Some(raw) = by_node.get(node) else {
        return Ok(Vec::new());
    };
    let list = raw
        .as_array()
        .ok_or_else(|| "expected a list of group rules".to_owned())?;
    let mut owners: HashSet<String> = HashSet::new();
    let mut names: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        let rule = object(item)?;
        let name = rule
            .get("name")
            .and_then(Value::as_str)
            .map_or("", str::trim)
            .to_owned();
        if name.is_empty() || names.contains(&name) {
            return Err("group names must be nonempty and unique per node".to_owned());
        }
        if reserved(&name) {
            return Err(format!(
                "the group name \"{name}\" is reserved for the chart"
            ));
        }
        names.insert(name.clone());
        let paths = prefixes(rule.get("paths").unwrap_or(&Value::Null))?;
        if paths.is_empty() {
            return Err("a group needs at least one path".to_owned());
        }
        for p in &paths {
            if !owners.insert(p.clone()) {
                return Err("each path prefix can have only one owner".to_owned());
            }
        }
        let exclude = match rule.get("exclude") {
            None | Some(Value::Null) => Vec::new(),
            Some(v) => prefixes(v)?,
        };
        if exclude
            .iter()
            .any(|p| !paths.iter().any(|base| base != p && contains_path(base, p)))
        {
            return Err("excluded prefixes must be below a group path".to_owned());
        }
        let mut labels = BTreeMap::new();
        let empty = Value::Object(Map::new());
        let raw_labels = match rule.get("labels") {
            None | Some(Value::Null) => &empty,
            Some(v) => v,
        };
        for (key, value) in object(raw_labels)? {
            let ok = exact_label_key(key)
                && !key.starts_with("__")
                && key != "node"
                && value
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && !v.chars().any(|c| c.is_control()));
            if !ok {
                return Err("expected exact IO labels with nonempty values".to_owned());
            }
            if let Some(v) = value.as_str() {
                labels.insert(key.clone(), v.to_owned());
            }
        }
        out.push(GroupRule {
            name,
            paths,
            exclude,
            labels,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(json: &str) -> Result<Vec<GroupRule>, String> {
        parse_group_rules(json, "n")
    }

    #[test]
    fn a_valid_file_is_normalised() {
        let r = parse(
            r#"{"n":[{"name":" A ","paths":["/data/","/data//x","/data/"],"exclude":["/data/x/"],"labels":{"container":"b"}},
                    {"name":"B","paths":["/"]}],"other":"ignored"}"#,
        )
        .unwrap();
        assert_eq!(r[0].name, "A");
        assert_eq!(r[0].paths, ["/data", "/data/x"]);
        assert_eq!(r[0].exclude, ["/data/x"]);
        assert_eq!(r[0].labels["container"], "b");
        assert_eq!(r[1].paths, ["/"]);
    }

    #[test]
    fn the_names_the_chart_makes_itself_are_refused() {
        for name in [
            "No access",
            "no ACCESS",
            " No access ",
            "Unattributed",
            " unattributed ",
        ] {
            let json = format!(r#"{{"n":[{{"name":"{name}","paths":["/data"]}}]}}"#);
            let e = parse(&json).unwrap_err();
            assert!(e.contains("reserved for the chart"), "{name}: {e}");
        }
        assert_eq!(RESTRICTED_NAME, "No access");
        // the old wording is a name like any other
        assert!(parse(r#"{"n":[{"name":"Other (no access)","paths":["/data"]}]}"#).is_ok());
    }

    #[test]
    fn a_node_without_rules_has_none() {
        assert!(parse(r#"{"x":[]}"#).unwrap().is_empty());
        assert!(parse_group_rules(r#"{"n":[]}"#, "n").unwrap().is_empty());
    }

    #[test]
    fn faults_are_refused() {
        let cases = [
            "[]",
            "not json",
            r#"{"n":{}}"#,
            r#"{"n":[{"name":"","paths":["/a"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"]},{"name":"A","paths":["/b"]}]}"#,
            r#"{"n":[{"name":"unattributed","paths":["/a"]}]}"#,
            r#"{"n":[{"name":"NO ACCESS","paths":["/a"]}]}"#,
            r#"{"n":[{"name":"A","paths":[]}]}"#,
            r#"{"n":[{"name":"A","paths":["rel"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a/../b"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a\\b"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"]},{"name":"B","paths":["/a"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"exclude":["/b"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"exclude":["/a"]}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"labels":{"node":"x"}}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"labels":{"__x":"x"}}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"labels":{"1a":"x"}}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"labels":{"a":""}}]}"#,
            r#"{"n":[{"name":"A","paths":["/a"],"labels":{"a":1}}]}"#,
        ];
        for c in cases {
            assert!(parse(c).is_err(), "{c}");
        }
    }
}
