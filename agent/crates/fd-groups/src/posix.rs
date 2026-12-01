//! The few `node:path` `posix` functions that the TypeScript code uses, with the same results for absolute paths.

/// `parent === child || child.startsWith(parent === "/" ? "/" : parent + "/")`
pub fn contains_path(parent: &str, child: &str) -> bool {
    if parent == child {
        return true;
    }
    if parent == "/" {
        return child.starts_with('/');
    }
    child
        .strip_prefix(parent)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// `path.posix.normalize`: collapses `//`, `.` and `x/..`. Keeps a trailing slash. An empty path gives `.`.
pub fn normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".to_owned();
    }
    let absolute = p.starts_with('/');
    let trailing = p.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in p.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    let mut s = out.join("/");
    if absolute {
        s.insert(0, '/');
    } else if s.is_empty() {
        s.push('.');
    }
    if trailing && !s.ends_with('/') {
        s.push('/');
    }
    s
}

/// `path.posix.join`
pub fn join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    if joined.is_empty() {
        return ".".to_owned();
    }
    normalize(&joined.join("/"))
}

/// `path.posix.dirname`
pub fn dirname(p: &str) -> String {
    let t = p.trim_end_matches('/');
    match t.rfind('/') {
        _ if t.is_empty() => if p.starts_with('/') { "/" } else { "." }.to_owned(),
        None => ".".to_owned(),
        Some(i) => match t[..i].trim_end_matches('/') {
            "" => "/".to_owned(),
            d => d.to_owned(),
        },
    }
}

/// `path.posix.relative` for two absolute paths.
pub fn relative(from: &str, to: &str) -> String {
    let a = normalize(from);
    let b = normalize(to);
    let a: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let b: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut out: Vec<&str> = vec![".."; a.len() - common];
    out.extend(&b[common..]);
    out.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contains() {
        assert!(contains_path("/", "/a"));
        assert!(contains_path("/a", "/a"));
        assert!(contains_path("/a", "/a/b"));
        assert!(!contains_path("/a", "/ab"));
        assert!(contains_path("/", "/"));
    }

    #[test]
    fn normalise_and_join() {
        assert_eq!(normalize("/a//b/./c/"), "/a/b/c/");
        assert_eq!(normalize("/a/b/../c"), "/a/c");
        assert_eq!(normalize("/"), "/");
        assert_eq!(join(&["/a", "", "b"]), "/a/b");
        assert_eq!(join(&["/", "", ""]), "/");
        assert_eq!(join(&["/mnt", "x", "y"]), "/mnt/x/y");
    }

    #[test]
    fn dirs_and_relative() {
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("/"), "/");
        assert_eq!(relative("/a", "/a/b/c"), "b/c");
        assert_eq!(relative("/a/b", "/a"), "..");
        assert_eq!(relative("/", "/data"), "data");
        assert_eq!(relative("/data", "/data"), "");
        assert_eq!(relative("/x", "/y/z"), "../y/z");
    }
}
