//! Paths: the real path of an event to the virtual path of the agent, the mount point to its virtual place, and the size-store exclude rules.

use std::collections::HashMap;
use std::sync::Mutex;

/// On macOS the Data volume is mounted at this place and its content shows under `/` through firmlinks.
const DATA_VOLUME: &str = "/System/Volumes/Data";

/// An event path as the agent sees it: the firmlink prefix of the Data volume is dropped, so `/System/Volumes/Data/Users/x` is `/Users/x`.
pub fn normalise_event_path(p: &str) -> &str {
    match p.strip_prefix(DATA_VOLUME) {
        Some("") => "/",
        Some(rest) if rest.starts_with('/') => rest,
        _ => p,
    }
}

#[derive(Debug, Clone)]
pub struct PathMap {
    /// the agent's root as a real path (symbolic links resolved), without a trailing slash (`/` stays `/`)
    root: String,
}

impl PathMap {
    pub fn new(root_real: &str) -> Self {
        let r = root_real.trim_end_matches('/');
        Self {
            root: if r.is_empty() {
                "/".to_owned()
            } else {
                r.to_owned()
            },
        }
    }

    pub fn root(&self) -> &str {
        &self.root
    }

    /// The virtual path of a real path, or `None` when it is outside the root.
    pub fn virtual_of(&self, real: &str) -> Option<String> {
        // the system may name a folder of the Data volume with its firmlink prefix, or without it
        let v = if self.root == "/" {
            normalise_event_path(real)
        } else {
            let under = |p: &'_ str| -> Option<String> {
                if p == self.root {
                    Some("/".to_owned())
                } else {
                    p.strip_prefix(self.root.as_str())
                        .filter(|r| r.starts_with('/'))
                        .map(str::to_owned)
                }
            };
            return under(real)
                .or_else(|| under(normalise_event_path(real)))
                .map(|v| {
                    if v.len() > 1 {
                        v.trim_end_matches('/').to_owned()
                    } else {
                        v
                    }
                })
                .map(|v| if v.is_empty() { "/".to_owned() } else { v });
        };
        if !v.starts_with('/') {
            return None;
        }
        let v = if v.len() > 1 {
            v.trim_end_matches('/')
        } else {
            v
        };
        Some(if v.is_empty() {
            "/".to_owned()
        } else {
            v.to_owned()
        })
    }

    /// The real path of a virtual path.
    pub fn real_of(&self, v: &str) -> String {
        if self.root == "/" {
            v.to_owned()
        } else if v == "/" {
            self.root.clone()
        } else {
            format!("{}{v}", self.root)
        }
    }
}

/// The virtual place of a mount point (the real path from the mount table).
pub fn virtual_mount(map: &PathMap, mountpoint: &str) -> Option<String> {
    map.virtual_of(mountpoint)
}

fn is_glob(s: &str) -> bool {
    s.contains(['*', '?', '[', '{'])
}

/// Folders whose changes never reach the folder-size store: a folder name or glob (`node_modules`, `cargo-*`) that matches at any depth,
/// or a run of such names (`.git/objects`) that must follow each other in the path. The event stream still has them.
pub struct SizeExclude {
    rules: Vec<Vec<Seg>>,
    memo: Mutex<HashMap<String, bool>>,
}

enum Seg {
    Name(String),
    Glob(fd_events::Matcher),
}

impl SizeExclude {
    pub fn new(patterns: &[String]) -> Self {
        let rules = patterns
            .iter()
            .map(|p| {
                p.split('/')
                    .filter(|s| !s.is_empty())
                    .filter_map(|s| {
                        if is_glob(s) {
                            fd_events::compile_globs(&[s.to_owned()])
                                .ok()
                                .map(Seg::Glob)
                        } else {
                            Some(Seg::Name(s.to_owned()))
                        }
                    })
                    .collect::<Vec<_>>()
            })
            .filter(|r| !r.is_empty())
            .collect();
        Self {
            rules,
            memo: Mutex::new(HashMap::new()),
        }
    }

    /// True when the path is, or lies inside, an excluded folder.
    pub fn excludes(&self, virtual_path: &str) -> bool {
        if self.rules.is_empty() {
            return false;
        }
        let mut memo = self
            .memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(v) = memo.get(virtual_path) {
            return *v;
        }
        let segs: Vec<&str> = virtual_path.split('/').filter(|s| !s.is_empty()).collect();
        let out = self.rules.iter().any(|rule| {
            (0..=segs.len().saturating_sub(rule.len()))
                .filter(|i| i + rule.len() <= segs.len())
                .any(|i| {
                    rule.iter().enumerate().all(|(j, s)| match s {
                        Seg::Name(n) => n == segs[i + j],
                        Seg::Glob(g) => g.test(segs[i + j], true) == fd_events::Verdict::Yes,
                    })
                })
        });
        if memo.len() >= 8192 {
            memo.clear();
        }
        memo.insert(virtual_path.to_owned(), out);
        out
    }
}

/// `"pg_wal,node_modules"` to patterns: commas inside braces stay in one pattern; surrounding "/" and blanks are removed.
pub fn parse_exclude(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut level = 0i32;
    for ch in s.chars() {
        match ch {
            '{' => level += 1,
            '}' => level = (level - 1).max(0),
            _ => {}
        }
        if (ch == ',' && level == 0) || ch == '\n' {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    out.push(cur);
    out.into_iter()
        .map(|p| p.trim().trim_matches('/').to_owned())
        .filter(|p| !p.is_empty())
        .collect()
}

/// The default list of folders that change too often for their size to be worth a write for each change.
pub const DEFAULT_SIZE_EXCLUDE: &str = "pg_wal,node_modules,target,.git/objects,cargo-target";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_paths_map_to_virtual_paths() {
        let m = PathMap::new("/");
        assert_eq!(m.virtual_of("/Users/x").as_deref(), Some("/Users/x"));
        assert_eq!(
            m.virtual_of("/System/Volumes/Data/Users/x").as_deref(),
            Some("/Users/x")
        );
        assert_eq!(m.virtual_of("/System/Volumes/Data").as_deref(), Some("/"));
        assert_eq!(
            m.virtual_of("/System/Volumes/Database/x").as_deref(),
            Some("/System/Volumes/Database/x")
        );
        assert_eq!(m.virtual_of("/Users/x/").as_deref(), Some("/Users/x"));
        let r = PathMap::new("/private/tmp/root");
        assert_eq!(r.virtual_of("/private/tmp/root").as_deref(), Some("/"));
        assert_eq!(
            r.virtual_of("/private/tmp/root/a/b").as_deref(),
            Some("/a/b")
        );
        assert_eq!(r.virtual_of("/private/tmp/rootx/a"), None);
        assert_eq!(r.virtual_of("/private/tmp"), None);
        assert_eq!(
            r.virtual_of("/System/Volumes/Data/private/tmp/root/a")
                .as_deref(),
            Some("/a")
        );
        assert_eq!(r.real_of("/"), "/private/tmp/root");
        assert_eq!(r.real_of("/a"), "/private/tmp/root/a");
        assert_eq!(m.real_of("/a"), "/a");
    }

    #[test]
    fn exclude_rules_match_names_at_any_depth_and_runs_of_names() {
        let e = SizeExclude::new(&parse_exclude(DEFAULT_SIZE_EXCLUDE));
        assert!(e.excludes("/repo/node_modules"));
        assert!(e.excludes("/repo/node_modules/x/y"));
        assert!(e.excludes("/r/.git/objects/ab"));
        assert!(!e.excludes("/r/.git/config"));
        assert!(!e.excludes("/r/src/main.rs"));
        assert!(e.excludes("/r/cargo-target/debug"));
        let g = SizeExclude::new(&["cache-*".to_owned()]);
        assert!(g.excludes("/a/cache-1/f"));
        assert!(!g.excludes("/a/cache/f"));
        assert!(!SizeExclude::new(&[]).excludes("/node_modules"));
        assert_eq!(parse_exclude(" a/ , /b/c ,,{x,y}z"), ["a", "b/c", "{x,y}z"]);
    }
}
