//! State of the web-app shell: folder history, sort order, bookmarks, the folded parts of
//! the sidebar, the open menu of a panel and the theme mode.

use std::hash::{Hash, Hasher};
use std::rc::Rc;

use fd_client::FsEntry;

use super::{AppState, Source, Tab, ViewData};
use crate::config::{Bookmark, SidePanelPosition};
use crate::workspace::{PanelId, TabId};

/// The column that the file table sorts by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SortKey {
    #[default]
    Name,
    Size,
    Modified,
}

/// The content of the side panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Pane {
    #[default]
    None,
    /// Quick info of the selected row.
    Preview,
    /// The properties of the folder or of the selected row.
    Properties,
}

/// The menu that a panel toolbar button opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PanelMenu {
    /// "New": open a view in a new panel.
    New,
    /// "View": sort order and hidden files.
    View,
    /// "More": window and layout actions.
    More,
    /// The node picker of the address bar.
    Node,
    /// The position picker in the side panel header.
    SidePanelPosition,
}

/// What the user chose for the theme: light, dark or follow the system.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeMode {
    Light,
    Dark,
    System,
}

/// Cached filtered and sorted row indices for [`ViewData::entries`].
pub(crate) struct ShownCache {
    signature: u64,
    sort: SortKey,
    sort_desc: bool,
    show_hidden: bool,
    filter: String,
    version: u64,
    indices: Rc<Vec<usize>>,
}

impl ViewData {
    fn entries_signature(&self) -> u64 {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        self.generation.hash(&mut h);
        self.entries.len().hash(&mut h);
        (self.entries.as_ptr() as usize).hash(&mut h);
        if let Some(first) = self.entries.first() {
            first.path.hash(&mut h);
            first.display_size().hash(&mut h);
            first.mtime_ms.hash(&mut h);
        }
        if let Some(last) = self.entries.last() {
            last.path.hash(&mut h);
            last.display_size().hash(&mut h);
            last.mtime_ms.hash(&mut h);
        }
        h.finish()
    }

    /// Cached filtered and sorted indices into [`ViewData::entries`], plus a version number
    /// that changes whenever the order or membership changes.
    pub(crate) fn shown_entry_indices(&self) -> (Rc<Vec<usize>>, u64) {
        let sig = self.entries_signature();
        if let Some(cache) = self.shown_cache.borrow().as_ref()
            && cache.signature == sig
            && cache.sort == self.sort
            && cache.sort_desc == self.sort_desc
            && cache.show_hidden == self.show_hidden
            && cache.filter == self.filter.text
        {
            return (Rc::clone(&cache.indices), cache.version);
        }

        let needle = self.filter.text.trim().to_lowercase();
        let mut indices: Vec<usize> = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| self.show_hidden || !e.name.starts_with('.'))
            .filter(|(_, e)| needle.is_empty() || e.name.to_lowercase().contains(&needle))
            .map(|(idx, _)| idx)
            .collect();

        if self.sort == SortKey::Name {
            let mut keyed: Vec<(usize, String)> = indices
                .into_iter()
                .map(|idx| (idx, self.entries[idx].name.to_lowercase()))
                .collect();
            keyed.sort_by(|(ia, la), (ib, lb)| {
                let a = &self.entries[*ia];
                let b = &self.entries[*ib];
                let by = la.cmp(lb);
                let by = if self.sort_desc { by.reverse() } else { by };
                b.is_dir.cmp(&a.is_dir).then(by)
            });
            indices = keyed.into_iter().map(|(idx, _)| idx).collect();
        } else {
            indices.sort_by(|&ia, &ib| {
                let a = &self.entries[ia];
                let b = &self.entries[ib];
                if self.sort == SortKey::Size {
                    let by_unknown = a.display_size().is_none().cmp(&b.display_size().is_none());
                    if by_unknown != std::cmp::Ordering::Equal {
                        return by_unknown;
                    }
                }
                let by = match self.sort {
                    SortKey::Size => a.display_size().cmp(&b.display_size()),
                    SortKey::Modified => a.mtime_ms.cmp(&b.mtime_ms),
                    SortKey::Name => std::cmp::Ordering::Equal,
                };
                let by = if self.sort_desc { by.reverse() } else { by };
                if self.sort == SortKey::Size {
                    by
                } else {
                    b.is_dir.cmp(&a.is_dir).then(by)
                }
            });
        }

        let next_version = self
            .shown_cache
            .borrow()
            .as_ref()
            .map_or(1, |prev| prev.version.wrapping_add(1));
        let indices = Rc::new(indices);
        *self.shown_cache.borrow_mut() = Some(ShownCache {
            signature: sig,
            sort: self.sort,
            sort_desc: self.sort_desc,
            show_hidden: self.show_hidden,
            filter: self.filter.text.clone(),
            version: next_version,
            indices: Rc::clone(&indices),
        });
        (indices, next_version)
    }

    pub(crate) fn active_entry(&self) -> Option<&FsEntry> {
        let path = self.selected_entry.as_deref()?;
        self.entries.iter().find(|entry| entry.path == path)
    }

    pub(crate) fn visible_pane(&self) -> Pane {
        if self.pane == Pane::None
            && self.active_entry().is_some_and(|entry| {
                !entry.is_dir && Some(entry.path.as_str()) != self.preview_closed_for.as_deref()
            })
        {
            Pane::Preview
        } else {
            self.pane
        }
    }

    /// The entries of the table in sort order, without the ones that a filter or the
    /// hidden-file switch removes. When sorting by size, unknown sizes come last.
    pub fn shown_entries(&self) -> Vec<&FsEntry> {
        let (indices, _) = self.shown_entry_indices();
        indices
            .iter()
            .filter_map(|&idx| self.entries.get(idx))
            .collect()
    }

    /// True when a folder above this one in the history exists.
    pub fn can_back(&self) -> bool {
        !self.back.is_empty()
    }

    pub fn can_forward(&self) -> bool {
        !self.forward.is_empty()
    }
}

impl AppState {
    /// True when the path of `v` is the top of what Up climbs to.
    pub fn view_at_top(&self, v: &ViewData) -> bool {
        match v.source {
            Some(Source::Local) => v.current_path == self.local_home || v.current_path == "/",
            _ => v.current_path.trim_matches('/').is_empty(),
        }
    }

    // ---- history ---------------------------------------------------------

    /// Goes back to the folder that the focused tab showed before.
    pub fn go_back(&mut self) {
        let v = self.vm();
        if let Some(prev) = v.back.pop() {
            let now = v.current_path.clone();
            v.forward.push(now);
            self.load_dir(prev);
        }
    }

    /// Goes forward again after a Back.
    pub fn go_forward(&mut self) {
        let v = self.vm();
        if let Some(next) = v.forward.pop() {
            let now = v.current_path.clone();
            v.back.push(now);
            self.load_dir(next);
        }
    }

    // ---- sort, hidden files, search, panes --------------------------------

    /// Sorts by a column. A second press on the same column flips the order.
    pub fn sort_by(&mut self, key: SortKey) {
        let v = self.vm();
        if v.sort == key {
            v.sort_desc = !v.sort_desc;
        } else {
            v.sort = key;
            v.sort_desc = false;
        }
    }

    pub fn toggle_hidden(&mut self) {
        let v = self.vm();
        v.show_hidden = !v.show_hidden;
    }

    /// Opens or closes the inline filter bar of the focused tab. Closing clears the filter.
    pub fn toggle_search(&mut self) {
        let v = self.vm();
        v.search_open = !v.search_open;
        if !v.search_open {
            v.filter = rune::TextEdit::new("");
        }
    }

    /// Shows the preview or properties pane of the focused tab, or hides it again.
    pub fn toggle_pane(&mut self, pane: Pane) {
        if self.cur().visible_pane() == pane {
            self.close_pane();
        } else {
            let v = self.vm();
            v.pane = pane;
            v.preview_closed_for = None;
            self.sync_side_panel();
        }
    }

    pub(crate) fn close_pane(&mut self) {
        let v = self.vm();
        v.pane = Pane::None;
        v.preview_closed_for = v.selected_entry.clone();
        v.side_data.cancel_local_size();
    }

    pub(crate) fn set_side_panel_position(
        &mut self,
        tab: TabId,
        position: SidePanelPosition,
        narrow: bool,
    ) {
        let v = self.view_mut(tab);
        v.side_panel.size = v.side_panel.size_for(narrow);
        v.side_panel.position = position;
        self.config.side_panel = v.side_panel;
        self.save_config();
    }

    pub(crate) fn resize_side_panel(&mut self, tab: TabId, size: u16, narrow: bool, save: bool) {
        let v = self.view_mut(tab);
        v.side_panel.size = size;
        v.side_panel.narrow_resized = narrow;
        if save {
            self.config.side_panel = v.side_panel;
            self.save_config();
        }
    }

    pub fn clear_selection(&mut self) {
        let v = self.vm();
        v.selected_entry = None;
        v.preview_closed_for = None;
        self.sync_side_panel();
    }

    // ---- bookmarks ---------------------------------------------------------

    /// The bookmark of the folder that the focused Browse tab shows, if it has a source.
    fn here_as_bookmark(&self) -> Option<Bookmark> {
        let v = self.cur();
        let source = v.source.clone()?;
        Some(Bookmark {
            node: match source {
                Source::Local => None,
                Source::Server(_) => v.selected_node.clone(),
            },
            source,
            path: v.current_path.clone(),
        })
    }

    pub fn is_bookmarked(&self) -> bool {
        self.here_as_bookmark()
            .is_some_and(|b| self.config.bookmarks.contains(&b))
    }

    /// Stars the folder of the focused tab, or removes its star.
    pub fn toggle_bookmark(&mut self) {
        let Some(b) = self.here_as_bookmark() else {
            return;
        };
        if let Some(i) = self.config.bookmarks.iter().position(|x| *x == b) {
            self.config.bookmarks.remove(i);
        } else {
            self.config.bookmarks.push(b);
        }
        self.save_config();
    }

    /// Opens a bookmark in the focused tab, in Browse.
    pub fn open_bookmark(&mut self, index: usize) {
        let Some(b) = self.config.bookmarks.get(index).cloned() else {
            return;
        };
        let id = self.cur_id();
        self.ws.set_kind(id, Tab::Browse);
        self.select_source_at(b.source, b.node, b.path);
    }

    pub fn remove_bookmark(&mut self, index: usize) {
        if index < self.config.bookmarks.len() {
            self.config.bookmarks.remove(index);
            self.save_config();
        }
    }

    // ---- the sidebar -------------------------------------------------------

    /// False when the user folded this part of the sidebar. Everything starts open.
    pub fn side_open(&self, key: &str) -> bool {
        !self.side_closed.contains(key)
    }

    pub fn toggle_side(&mut self, key: &str) {
        if !self.side_closed.remove(key) {
            self.side_closed.insert(key.to_owned());
        }
    }

    // ---- panels --------------------------------------------------------------

    /// Opens or closes a menu of a panel. Any other open menu closes.
    pub fn toggle_menu(&mut self, panel: PanelId, menu: PanelMenu) {
        self.panel_menu = if self.panel_menu == Some((panel, menu)) {
            None
        } else {
            Some((panel, menu))
        };
    }

    /// Focuses a panel. A menu that another panel has open closes.
    pub fn focus_panel(&mut self, panel: PanelId) {
        if self.ws.focus != panel {
            self.panel_menu = None;
        }
        self.ws.focus_panel(panel);
    }

    /// Opens or closes the drawer of a phone. Any open toolbar menu closes.
    pub fn toggle_drawer(&mut self) {
        self.panel_menu = None;
        self.drawer_open = !self.drawer_open;
    }

    /// Opens a view in a new panel beside `panel`, at the same place.
    pub fn open_panel(&mut self, panel: PanelId, kind: Tab) {
        self.panel_menu = None;
        self.split_panel(panel);
        self.set_tab(kind);
    }

    /// Closes the active tab of a panel. The panel goes with its last tab.
    pub fn close_panel(&mut self, panel: PanelId) {
        let tab: Option<TabId> = self
            .ws
            .panel(panel)
            .and_then(|p| p.active_tab())
            .map(|t| t.id);
        if let Some(tab) = tab {
            self.close_tab(tab);
        }
    }

    /// Turns the compare of two panels on or off.
    pub fn toggle_compare(&mut self) {
        self.compare = !self.compare;
    }

    // ---- theme ----------------------------------------------------------------

    pub fn theme_mode(&self) -> ThemeMode {
        match self.dark_override {
            Some(true) => ThemeMode::Dark,
            Some(false) => ThemeMode::Light,
            None => ThemeMode::System,
        }
    }

    pub fn set_theme_mode(&mut self, mode: ThemeMode) {
        let dark = match mode {
            ThemeMode::Light => Some(false),
            ThemeMode::Dark => Some(true),
            ThemeMode::System => None,
        };
        self.dark_override = dark;
        self.config.dark = dark;
        self.save_config();
    }
}
