//! FSEvents flags and what they mean. The values are those of `FSEvents.h`.

/// One event of a callback: its path, flags and id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawEvent {
    pub path: String,
    pub flags: u32,
    pub id: u64,
}

pub mod flag {
    pub const MUST_SCAN_SUBDIRS: u32 = 0x1;
    pub const USER_DROPPED: u32 = 0x2;
    pub const KERNEL_DROPPED: u32 = 0x4;
    pub const EVENT_IDS_WRAPPED: u32 = 0x8;
    pub const HISTORY_DONE: u32 = 0x10;
    pub const ROOT_CHANGED: u32 = 0x20;
    pub const MOUNT: u32 = 0x40;
    pub const UNMOUNT: u32 = 0x80;
    pub const ITEM_CREATED: u32 = 0x100;
    pub const ITEM_REMOVED: u32 = 0x200;
    pub const ITEM_INODE_META_MOD: u32 = 0x400;
    pub const ITEM_RENAMED: u32 = 0x800;
    pub const ITEM_MODIFIED: u32 = 0x1000;
    pub const ITEM_FINDER_INFO_MOD: u32 = 0x2000;
    pub const ITEM_CHANGE_OWNER: u32 = 0x4000;
    pub const ITEM_XATTR_MOD: u32 = 0x8000;
    pub const ITEM_IS_FILE: u32 = 0x1_0000;
    pub const ITEM_IS_DIR: u32 = 0x2_0000;
    pub const ITEM_IS_SYMLINK: u32 = 0x4_0000;
    pub const OWN_EVENT: u32 = 0x8_0000;
    pub const ITEM_IS_HARDLINK: u32 = 0x10_0000;
    pub const ITEM_IS_LAST_HARDLINK: u32 = 0x20_0000;
    pub const ITEM_CLONED: u32 = 0x40_0000;

    /// the stream's own flags: not about one entry
    pub const STREAM: u32 = MUST_SCAN_SUBDIRS
        | USER_DROPPED
        | KERNEL_DROPPED
        | EVENT_IDS_WRAPPED
        | HISTORY_DONE
        | ROOT_CHANGED
        | MOUNT
        | UNMOUNT;
    pub const ATTRIB: u32 =
        ITEM_INODE_META_MOD | ITEM_FINDER_INFO_MOD | ITEM_CHANGE_OWNER | ITEM_XATTR_MOD;
}

/// What an item event says about its entry, before the file system is asked whether the entry exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Item {
    Created,
    Removed,
    Renamed,
    Modified,
    Attrib,
    /// no item flag (a stream flag only, or an unknown flag)
    None,
}

/// The first rule that fits. A renamed entry is decided by the rename rule first, whatever else its flags say: FSEvents keeps the flags
/// of an entry that was made a moment ago, so the old name of a file that was just made says created and renamed, and it is gone now.
/// An entry that was created and removed within one callback is only `Removed`; one that was removed and created is `Created`
/// (the caller asks the file system what is there now).
pub fn item_of(flags: u32) -> Item {
    use flag::*;
    if flags & ITEM_RENAMED != 0 {
        return Item::Renamed;
    }
    let created = flags & (ITEM_CREATED | ITEM_CLONED) != 0;
    let removed = flags & ITEM_REMOVED != 0;
    if removed {
        return Item::Removed;
    }
    if created {
        return Item::Created;
    }
    if flags & ITEM_MODIFIED != 0 {
        return Item::Modified;
    }
    if flags & ATTRIB != 0 {
        return Item::Attrib;
    }
    Item::None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_item_flag_that_fits_wins() {
        use flag::*;
        assert_eq!(
            item_of(ITEM_CREATED | ITEM_MODIFIED | ITEM_IS_FILE),
            Item::Created
        );
        assert_eq!(item_of(ITEM_CLONED | ITEM_IS_FILE), Item::Created);
        assert_eq!(item_of(ITEM_REMOVED | ITEM_IS_DIR), Item::Removed);
        assert_eq!(item_of(ITEM_CREATED | ITEM_REMOVED), Item::Removed);
        assert_eq!(item_of(ITEM_RENAMED | ITEM_MODIFIED), Item::Renamed);
        assert_eq!(
            item_of(ITEM_CREATED | ITEM_RENAMED | ITEM_IS_FILE),
            Item::Renamed,
            "the old name of a file that was just made"
        );
        assert_eq!(item_of(ITEM_MODIFIED | ITEM_XATTR_MOD), Item::Modified);
        for f in [
            ITEM_INODE_META_MOD,
            ITEM_CHANGE_OWNER,
            ITEM_XATTR_MOD,
            ITEM_FINDER_INFO_MOD,
        ] {
            assert_eq!(item_of(f), Item::Attrib);
        }
        assert_eq!(item_of(ITEM_IS_FILE), Item::None);
        assert_eq!(item_of(HISTORY_DONE), Item::None);
    }
}
