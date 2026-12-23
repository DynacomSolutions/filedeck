#![deny(unsafe_code)]
//! The supplementary groups of an account, by `getgrouplist`, on Linux and macOS.
//!
//! `nix` has no `getgrouplist` on Apple targets, and `fd-http` forbids `unsafe`, so this one call lives here. The caller gets
//! every group id exactly as the system reports it (no lookup of group names, so a group id without a name is not dropped).

/// The most group ids read for one account. An account with more fails (the caller must not guess).
const MAX_GROUPS: usize = 4096;
/// Tries to find a buffer that fits: the system says how many ids it needs, and the count may grow between calls.
const MAX_TRIES: usize = 8;

// macOS takes `int` for the ids; other systems take `gid_t`
#[cfg(all(unix, target_vendor = "apple"))]
type Id = libc::c_int;
#[cfg(all(unix, not(target_vendor = "apple")))]
type Id = libc::gid_t;

/// The group ids of `name`, `gid` (its primary group) included, as `getgrouplist` gives them.
/// Errors for a name with a NUL byte, a failed call, a count over `MAX_GROUPS` or a count that kept growing.
#[cfg(unix)]
// (the casts are no-ops on Linux, where `gid_t` is `u32`, and needed on macOS, where the ids are `int`)
#[allow(clippy::unnecessary_cast)]
pub fn group_ids(name: &str, gid: u32) -> Result<Vec<u32>, String> {
    use std::ffi::CString;

    let c = CString::new(name).map_err(|_| "the name holds a NUL byte".to_owned())?;
    group_ids_with(gid, |buf, count| {
        // SAFETY: `c` is a NUL-terminated string that lives through the call; `buf` has room for `*count` ids and `*count` is the
        // length we pass, so the call writes inside `buf`; both pointers are valid and not shared.
        #[allow(unsafe_code)]
        unsafe {
            libc::getgrouplist(c.as_ptr(), gid as Id, buf.as_mut_ptr(), count)
        }
    })
}

/// Core buffer-growth and cap loop over a `getgrouplist`-like call. Separated so tests can inject a fake seam.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
fn group_ids_with<F>(gid: u32, mut call: F) -> Result<Vec<u32>, String>
where
    F: FnMut(&mut [Id], &mut libc::c_int) -> libc::c_int,
{
    let mut size = 64usize;
    for _ in 0..MAX_TRIES {
        let mut buf: Vec<Id> = vec![0; size];
        let mut count = libc::c_int::try_from(size).map_err(|e| e.to_string())?;
        let res = call(&mut buf, &mut count);
        let needed =
            usize::try_from(count).map_err(|_| "getgrouplist gave a bad count".to_owned())?;
        if res >= 0 {
            buf.truncate(needed.min(size));
            let mut ids: Vec<u32> = buf.into_iter().map(|g| g as u32).collect();
            ids.push(gid);
            ids.sort_unstable();
            ids.dedup();
            return Ok(ids);
        }
        // too small: the count is what is needed now (some systems leave it unchanged: then double)
        size = if needed > size {
            needed
        } else {
            size.saturating_mul(2)
        };
        if size > MAX_GROUPS {
            return Err(format!("more than {MAX_GROUPS} groups"));
        }
    }
    Err("the group count kept changing".to_owned())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// The same set as `id -G <name>` for the current user (queries the user database, not the process's extra pod groups).
    #[test]
    fn the_groups_of_the_current_user_equal_id_dash_capital_g() {
        let run = |args: &[&str]| std::process::Command::new("id").args(args).output().ok();
        let Some(names) = run(&["-un"]) else {
            return; // no `id` here
        };
        if !names.status.success() {
            return;
        }
        let name = String::from_utf8(names.stdout).unwrap().trim().to_owned();
        let (Some(gids), Some(me)) = (run(&["-G", &name]), run(&["-g", &name])) else {
            return;
        };
        if !gids.status.success() || !me.status.success() {
            return;
        }
        let primary: u32 = String::from_utf8(me.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut want: Vec<u32> = String::from_utf8(gids.stdout)
            .unwrap()
            .split_whitespace()
            .map(|g| g.parse().unwrap())
            .collect();
        want.sort_unstable();
        want.dedup();
        assert_eq!(group_ids(&name, primary).unwrap(), want);
    }

    #[test]
    fn root_is_in_group_zero() {
        let ids = group_ids("root", 0).unwrap();
        assert!(ids.contains(&0));
    }

    #[test]
    fn the_primary_group_is_always_listed() {
        assert!(
            group_ids("no-such-user-zq7", 4_242)
                .unwrap()
                .contains(&4_242)
        );
    }

    #[test]
    fn a_name_with_a_nul_byte_fails() {
        assert!(group_ids("a\0b", 1).is_err());
    }

    #[test]
    #[allow(clippy::unnecessary_cast)]
    fn buffer_grows_to_reported_needed_count() {
        let mut calls = 0usize;
        let ids = group_ids_with(10, |buf, count| {
            calls += 1;
            let want = 200usize;
            if buf.len() < want {
                *count = want as libc::c_int;
                return -1;
            }
            for (i, slot) in buf[..want].iter_mut().enumerate() {
                *slot = (1000 + i) as Id;
            }
            *count = want as libc::c_int;
            want as libc::c_int
        })
        .unwrap();
        assert_eq!(calls, 2);
        assert_eq!(ids.len(), 201); // 200 returned + primary gid 10
        assert!(ids.contains(&10));
        assert!(ids.contains(&1000));
        assert!(ids.contains(&1199));
    }

    #[test]
    #[allow(clippy::unnecessary_cast)]
    fn buffer_doubles_when_count_is_unchanged() {
        let mut sizes = Vec::new();
        let ids = group_ids_with(10, |buf, count| {
            sizes.push(buf.len());
            if buf.len() < 150 {
                // leave *count unchanged to exercise doubling (64 -> 128 -> 256)
                return -1;
            }
            for (i, slot) in buf[..150].iter_mut().enumerate() {
                *slot = (2000 + i) as Id;
            }
            *count = 150;
            150
        })
        .unwrap();
        assert_eq!(sizes, vec![64, 128, 256]);
        assert_eq!(ids.len(), 151);
    }

    #[test]
    #[allow(clippy::unnecessary_cast)]
    fn exact_max_groups_cap_succeeds() {
        let ids = group_ids_with(10, |buf, count| {
            if buf.len() < MAX_GROUPS {
                *count = MAX_GROUPS as libc::c_int;
                return -1;
            }
            for (i, slot) in buf[..MAX_GROUPS].iter_mut().enumerate() {
                *slot = (100 + i) as Id;
            }
            *count = MAX_GROUPS as libc::c_int;
            MAX_GROUPS as libc::c_int
        })
        .unwrap();
        assert_eq!(ids.len(), MAX_GROUPS + 1);
    }

    #[test]
    fn over_max_groups_cap_fails() {
        let err = group_ids_with(10, |_buf, count| {
            *count = (MAX_GROUPS + 1) as libc::c_int;
            -1
        })
        .unwrap_err();
        assert!(err.contains("4096"), "{err}");
    }

    #[test]
    fn doubling_past_max_groups_cap_fails() {
        let err = group_ids_with(10, |_buf, _count| -1).unwrap_err();
        assert!(err.contains("4096"), "{err}");
    }

    #[test]
    fn count_growing_past_max_tries_fails() {
        let mut calls = 0usize;
        let err = group_ids_with(10, |buf, count| {
            calls += 1;
            *count = (buf.len() + 1) as libc::c_int;
            -1
        })
        .unwrap_err();
        assert_eq!(calls, MAX_TRIES);
        assert!(err.contains("kept changing"), "{err}");
    }

    #[test]
    fn negative_count_from_getgrouplist_fails() {
        let err = group_ids_with(10, |_buf, count| {
            *count = -1;
            -1
        })
        .unwrap_err();
        assert!(err.contains("bad count"), "{err}");
    }
}
