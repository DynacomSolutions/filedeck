//! A reader for the XML property lists that `diskutil info -plist` prints. It reads only: no write, no binary format.

/// A value of a property list. Dates, data and reals are kept as text.
#[derive(Debug, Clone, PartialEq)]
pub enum Plist {
    Str(String),
    Int(i64),
    Bool(bool),
    Other(String),
    Array(Vec<Plist>),
    Dict(Vec<(String, Plist)>),
}

impl Plist {
    pub fn get(&self, key: &str) -> Option<&Plist> {
        match self {
            Self::Dict(items) => items.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Plist]> {
        match self {
            Self::Array(a) => Some(a),
            _ => None,
        }
    }
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

enum Tok<'a> {
    Open(&'a str),
    Close(&'a str),
    Empty(&'a str),
    Text(&'a str),
}

struct Lexer<'a> {
    rest: &'a str,
}

impl<'a> Lexer<'a> {
    fn next(&mut self) -> Option<Tok<'a>> {
        loop {
            if self.rest.is_empty() {
                return None;
            }
            if !self.rest.starts_with('<') {
                let end = self.rest.find('<').unwrap_or(self.rest.len());
                let (text, rest) = self.rest.split_at(end);
                self.rest = rest;
                return Some(Tok::Text(text));
            }
            if let Some(r) = self.rest.strip_prefix("<?") {
                self.rest = r.split_once("?>").map_or("", |(_, t)| t);
                continue;
            }
            if let Some(r) = self.rest.strip_prefix("<!--") {
                self.rest = r.split_once("-->").map_or("", |(_, t)| t);
                continue;
            }
            if let Some(r) = self.rest.strip_prefix("<!") {
                self.rest = r.split_once('>').map_or("", |(_, t)| t);
                continue;
            }
            let (inner, rest) = self.rest[1..].split_once('>')?;
            self.rest = rest;
            if let Some(name) = inner.strip_prefix('/') {
                return Some(Tok::Close(name.trim()));
            }
            let name = inner
                .trim_end_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("");
            return Some(if inner.ends_with('/') {
                Tok::Empty(name)
            } else {
                Tok::Open(name)
            });
        }
    }
}

fn text_until_close(lx: &mut Lexer<'_>, name: &str) -> Option<String> {
    let mut out = String::new();
    loop {
        match lx.next()? {
            Tok::Text(t) => out.push_str(t),
            Tok::Close(c) if c == name => return Some(unescape(&out)),
            _ => return None,
        }
    }
}

fn value<'a>(lx: &mut Lexer<'a>, first: Tok<'a>, depth: u32) -> Option<Plist> {
    if depth > 32 {
        return None;
    }
    match first {
        Tok::Empty("true") => Some(Plist::Bool(true)),
        Tok::Empty("false") => Some(Plist::Bool(false)),
        Tok::Empty("string") => Some(Plist::Str(String::new())),
        Tok::Empty("array") => Some(Plist::Array(Vec::new())),
        Tok::Empty("dict") => Some(Plist::Dict(Vec::new())),
        Tok::Empty(other) => Some(Plist::Other(other.to_owned())),
        Tok::Open("string") => Some(Plist::Str(text_until_close(lx, "string")?)),
        Tok::Open("integer") => {
            let t = text_until_close(lx, "integer")?;
            Some(t.trim().parse().map_or(Plist::Other(t), Plist::Int))
        }
        Tok::Open(n @ ("real" | "date" | "data")) => Some(Plist::Other(text_until_close(lx, n)?)),
        Tok::Open("array") => {
            let mut items = Vec::new();
            loop {
                match lx.next()? {
                    Tok::Text(_) => {}
                    Tok::Close("array") => return Some(Plist::Array(items)),
                    t => items.push(value(lx, t, depth + 1)?),
                }
            }
        }
        Tok::Open("dict") => {
            let mut items = Vec::new();
            loop {
                match lx.next()? {
                    Tok::Text(_) => {}
                    Tok::Close("dict") => return Some(Plist::Dict(items)),
                    Tok::Open("key") => {
                        let key = text_until_close(lx, "key")?;
                        let v = loop {
                            match lx.next()? {
                                Tok::Text(_) => {}
                                t => break value(lx, t, depth + 1)?,
                            }
                        };
                        items.push((key, v));
                    }
                    _ => return None,
                }
            }
        }
        _ => None,
    }
}

/// The top value of a property list text, or `None` when the text is not a property list that this reader knows.
pub fn parse_plist(text: &str) -> Option<Plist> {
    let mut lx = Lexer { rest: text };
    loop {
        match lx.next()? {
            Tok::Text(_) => {}
            Tok::Open("plist") => loop {
                match lx.next()? {
                    Tok::Text(_) => {}
                    t => return value(&mut lx, t, 0),
                }
            },
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>APFSContainerReference</key>
	<string>disk3</string>
	<key>APFSPhysicalStores</key>
	<array>
		<dict>
			<key>APFSPhysicalStore</key>
			<string>disk0s2</string>
		</dict>
	</array>
	<key>Internal</key>
	<true/>
	<key>Removable</key>
	<false/>
	<key>TotalSize</key>
	<integer>494384795648</integer>
	<key>VolumeName</key>
	<string>Macintosh &amp; HD</string>
	<key>Empty</key>
	<string/>
	<key>Size</key>
	<real>1.5</real>
</dict>
</plist>"#;

    #[test]
    fn reads_the_values_diskutil_prints() {
        let p = parse_plist(SAMPLE).unwrap();
        assert_eq!(
            p.get("APFSContainerReference").and_then(Plist::as_str),
            Some("disk3")
        );
        let stores = p
            .get("APFSPhysicalStores")
            .and_then(Plist::as_array)
            .unwrap();
        assert_eq!(
            stores[0].get("APFSPhysicalStore").and_then(Plist::as_str),
            Some("disk0s2")
        );
        assert_eq!(p.get("Internal").and_then(Plist::as_bool), Some(true));
        assert_eq!(p.get("Removable").and_then(Plist::as_bool), Some(false));
        assert_eq!(p.get("TotalSize"), Some(&Plist::Int(494_384_795_648)));
        assert_eq!(
            p.get("VolumeName").and_then(Plist::as_str),
            Some("Macintosh & HD")
        );
        assert_eq!(p.get("Empty").and_then(Plist::as_str), Some(""));
        assert_eq!(p.get("Size"), Some(&Plist::Other("1.5".to_owned())));
        assert!(p.get("Missing").is_none());
    }

    #[test]
    fn bad_text_is_none() {
        assert!(parse_plist("").is_none());
        assert!(parse_plist("not a plist").is_none());
        assert!(parse_plist("<plist><dict><key>a</key>").is_none());
        assert!(parse_plist("<plist><dict><string>x</string></dict></plist>").is_none());
        let deep = format!(
            "<plist>{}{}</plist>",
            "<array>".repeat(100),
            "</array>".repeat(100)
        );
        assert!(parse_plist(&deep).is_none());
    }
}
