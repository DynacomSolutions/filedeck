#![deny(unsafe_code)]
//! The supplementary groups of an account, by `getgrouplist`, on Linux and macOS.
//!
//! `nix` has no `getgrouplist` on Apple targets, and `fd-http` forbids `unsafe`, so this one call lives here. The caller gets
//! every group id exactly as the system reports it (no lookup of group names, so a group id without a name is not dropped).

/// The most group ids read for one account. An account with more fails (the caller must not guess).
const MAX_GROUPS: usize = 4096;
/// Tries to find a buffer that fits: the system says how many ids it needs, and the count may grow between calls.
const MAX_TRIES: usize = 8;

/// The group ids of `name`, `gid` (its primary group) included, as `getgrouplist` gives them.
/// Errors for a name with a NUL byte, a failed call, a count over `MAX_GROUPS` or a count that kept growing.
#[cfg(unix)]
// (the casts are no-ops on Linux, where `gid_t` is `u32`, and needed on macOS, where the ids are `int`)
#[allow(clippy::unnecessary_cast)]
pub fn group_ids(name: &str, gid: u32) -> Result<Vec<u32>, String> {
    use std::ffi::CString;
    // macOS takes `int` for the ids; other systems take `gid_t`
    #[cfg(target_vendor = "apple")]
    type Id = libc::c_int;
    #[cfg(not(target_vendor = "apple"))]
    type Id = libc::gid_t;

    let c = CString::new(name).map_err(|_| "the name holds a NUL byte".to_owned())?;
    let mut size = 64usize;
    for _ in 0..MAX_TRIES {
        let mut buf: Vec<Id> = vec![0; size];
        let mut count = libc::c_int::try_from(size).map_err(|e| e.to_string())?;
        // SAFETY: `c` is a NUL-terminated string that lives through the call; `buf` has room for `count` ids and `count` is the
        // length we pass, so the call writes inside `buf`; both pointers are valid and not shared.
        #[allow(unsafe_code)]
        let res = unsafe {
            libc::getgrouplist(
                c.as_ptr(),
                gid as Id,
                buf.as_mut_ptr(),
                std::ptr::addr_of_mut!(count),
            )
        };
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

#[cfg(test)]
mod tests {
    use super::*;

    /// The same set as `id -G` for the current user (the real call, not the primary group the function adds itself).
    #[test]
    fn the_groups_of_the_current_user_equal_id_dash_capital_g() {
        let id = |flag: &str| std::process::Command::new("id").arg(flag).output().ok();
        let (Some(names), Some(gids), Some(me)) = (id("-un"), id("-G"), id("-g")) else {
            return; // no `id` here
        };
        if !names.status.success() || !gids.status.success() {
            return;
        }
        let name = String::from_utf8(names.stdout).unwrap().trim().to_owned();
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
}
