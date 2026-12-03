//! The window layout: panels in a split tree, and tabs in every panel.
//!
//! This module holds layout only. It knows nothing about servers, data or the UI.
//! Each window owns one [`Workspace`]. A workspace holds one or more docked
//! [`Panel`]s, laid out as a tree of horizontal and vertical splits. Each panel
//! holds an ordered list of tabs and the index of its active tab.
//!
//! Every edit keeps three rules:
//! - a panel never stays empty, so the last tab that leaves a panel removes it
//!   and the split around it collapses;
//! - the tree and the panel list always name the same panels;
//! - a tab id is unique inside one window.
//!
//! The one exception is the last panel. When its last tab leaves, the workspace
//! reports [`Workspace::is_empty`]. The window decides what to do then: the
//! first window adds a default tab, a torn-off window closes.

use serde::{Deserialize, Serialize};

use crate::state::Tab;

pub type TabId = u64;
pub type PanelId = u64;

/// Height of a panel's tab strip, in points.
pub const STRIP_HEIGHT: f32 = crate::theme::BAR_ROW_H;
/// Height of the whole header of a panel (the strip and the action row).
pub const BAR_HEIGHT: f32 = crate::theme::BAR_H;
/// How much of a panel's width (or height) is an edge drop zone.
pub const EDGE_FRACTION: f32 = 0.25;

/// How a split lays out its two children.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Axis {
    /// Children sit side by side (a vertical divider).
    Row,
    /// Children sit one above the other (a horizontal divider).
    Column,
}

/// The side of a panel that a dropped tab docks to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    Leaf(PanelId),
    Split {
        axis: Axis,
        /// The share of the first child, from 0 to 1.
        ratio: f32,
        first: Box<Node>,
        second: Box<Node>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TabEntry {
    pub id: TabId,
    pub kind: Tab,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Panel {
    pub id: PanelId,
    pub tabs: Vec<TabEntry>,
    /// Index into `tabs`. Always valid while the panel has a tab.
    pub active: usize,
}

impl Panel {
    pub fn active_tab(&self) -> Option<&TabEntry> {
        self.tabs.get(self.active)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Workspace {
    pub root: Node,
    pub panels: Vec<Panel>,
    /// The panel that keyboard and navigation actions go to.
    pub focus: PanelId,
    next_panel: PanelId,
    next_tab: TabId,
}

impl Workspace {
    /// One panel with one tab.
    pub fn new(kind: Tab) -> Self {
        Self {
            root: Node::Leaf(1),
            panels: vec![Panel {
                id: 1,
                tabs: vec![TabEntry { id: 1, kind }],
                active: 0,
            }],
            focus: 1,
            next_panel: 2,
            next_tab: 2,
        }
    }

    /// A workspace with no panel. Add a tab with [`Workspace::revive`].
    pub fn is_empty(&self) -> bool {
        self.panels.is_empty()
    }

    /// Adds the first tab again after the workspace became empty.
    pub fn revive(&mut self, kind: Tab) -> TabId {
        let panel = self.next_panel;
        self.next_panel += 1;
        let tab = self.next_tab;
        self.next_tab += 1;
        self.panels = vec![Panel {
            id: panel,
            tabs: vec![TabEntry { id: tab, kind }],
            active: 0,
        }];
        self.root = Node::Leaf(panel);
        self.focus = panel;
        tab
    }

    pub fn panel(&self, id: PanelId) -> Option<&Panel> {
        self.panels.iter().find(|p| p.id == id)
    }

    fn panel_mut(&mut self, id: PanelId) -> Option<&mut Panel> {
        self.panels.iter_mut().find(|p| p.id == id)
    }

    pub fn panel_of(&self, tab: TabId) -> Option<PanelId> {
        self.panels
            .iter()
            .find(|p| p.tabs.iter().any(|t| t.id == tab))
            .map(|p| p.id)
    }

    pub fn tab(&self, tab: TabId) -> Option<TabEntry> {
        self.panels
            .iter()
            .flat_map(|p| p.tabs.iter())
            .find(|t| t.id == tab)
            .copied()
    }

    pub fn tab_count(&self) -> usize {
        self.panels.iter().map(|p| p.tabs.len()).sum()
    }

    /// The tab on screen in the focused panel.
    pub fn focused_tab(&self) -> Option<TabEntry> {
        self.panel(self.focus)?.active_tab().copied()
    }

    /// Every panel, in layout order (first child before second).
    pub fn panel_order(&self) -> Vec<PanelId> {
        fn walk(node: &Node, out: &mut Vec<PanelId>) {
            match node {
                Node::Leaf(id) => out.push(*id),
                Node::Split { first, second, .. } => {
                    walk(first, out);
                    walk(second, out);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.root, &mut out);
        out
    }

    /// Shows another kind of view in a tab.
    pub fn set_kind(&mut self, tab: TabId, kind: Tab) -> bool {
        for p in &mut self.panels {
            if let Some(t) = p.tabs.iter_mut().find(|t| t.id == tab) {
                t.kind = kind;
                return true;
            }
        }
        false
    }

    /// Makes `tab` the active tab of its panel and focuses that panel.
    pub fn activate(&mut self, tab: TabId) -> bool {
        let Some(panel) = self.panel_of(tab) else {
            return false;
        };
        if let Some(p) = self.panel_mut(panel)
            && let Some(i) = p.tabs.iter().position(|t| t.id == tab)
        {
            p.active = i;
        }
        self.focus = panel;
        true
    }

    pub fn focus_panel(&mut self, panel: PanelId) {
        if self.panel(panel).is_some() {
            self.focus = panel;
        }
    }

    /// Adds a tab at the end of `panel` and makes it active.
    pub fn add_tab(&mut self, panel: PanelId, kind: Tab) -> Option<TabId> {
        let at = self.panel(panel)?.tabs.len();
        self.insert_tab(panel, at, kind)
    }

    /// Adds a tab at `index` (clamped) and makes it active.
    pub fn insert_tab(&mut self, panel: PanelId, index: usize, kind: Tab) -> Option<TabId> {
        let id = self.next_tab;
        let p = self.panel_mut(panel)?;
        let at = index.min(p.tabs.len());
        p.tabs.insert(at, TabEntry { id, kind });
        p.active = at;
        self.next_tab += 1;
        self.focus = panel;
        Some(id)
    }

    /// Removes a tab. A panel that becomes empty is removed and its split collapses.
    pub fn close_tab(&mut self, tab: TabId) -> Option<TabEntry> {
        let panel = self.panel_of(tab)?;
        let p = self.panel_mut(panel)?;
        let i = p.tabs.iter().position(|t| t.id == tab)?;
        let entry = p.tabs.remove(i);
        if p.tabs.is_empty() {
            self.remove_panel(panel);
        } else {
            if p.active > i || p.active >= p.tabs.len() {
                p.active = p.active.saturating_sub(1).min(p.tabs.len() - 1);
            }
            self.focus = panel;
        }
        Some(entry)
    }

    /// Takes an empty panel out of the tree. Its sibling takes the space.
    fn remove_panel(&mut self, panel: PanelId) {
        self.panels.retain(|p| p.id != panel);
        let root = std::mem::replace(&mut self.root, Node::Leaf(0));
        self.root = remove_leaf(root, panel).unwrap_or(Node::Leaf(0));
        if self.panel(self.focus).is_none() {
            self.focus = self.panels.first().map(|p| p.id).unwrap_or(0);
        }
    }

    /// Moves `tab` inside its own panel so that it sits at `index`. The index counts
    /// positions in the strip before the move, as a drop point does.
    pub fn reorder(&mut self, tab: TabId, index: usize) -> bool {
        let Some(panel) = self.panel_of(tab) else {
            return false;
        };
        let Some(p) = self.panel_mut(panel) else {
            return false;
        };
        let Some(from) = p.tabs.iter().position(|t| t.id == tab) else {
            return false;
        };
        let index = index.min(p.tabs.len());
        let entry = p.tabs.remove(from);
        let to = if index > from { index - 1 } else { index };
        p.tabs.insert(to.min(p.tabs.len()), entry);
        p.active = to.min(p.tabs.len() - 1);
        self.focus = panel;
        true
    }

    /// Moves `tab` into `target` at `index` (counted before the move). A tab that
    /// already sits in `target` is reordered. The source panel collapses when empty.
    pub fn move_tab(&mut self, tab: TabId, target: PanelId, index: usize) -> bool {
        let Some(from) = self.panel_of(tab) else {
            return false;
        };
        if self.panel(target).is_none() {
            return false;
        }
        if from == target {
            return self.reorder(tab, index);
        }
        let Some(entry) = self.close_tab(tab) else {
            return false;
        };
        // `close_tab` may have removed `from`, but never `target`
        if let Some(p) = self.panel_mut(target) {
            let at = index.min(p.tabs.len());
            p.tabs.insert(at, entry);
            p.active = at;
        }
        self.focus = target;
        true
    }

    /// Docks `tab` to a side of `target` in a new panel. Returns the new panel.
    /// Nothing happens when `target` holds only this tab: it would split from itself.
    pub fn split_tab(&mut self, tab: TabId, target: PanelId, side: Side) -> Option<PanelId> {
        let from = self.panel_of(tab)?;
        self.panel(target)?;
        if from == target && self.panel(from)?.tabs.len() == 1 {
            return None;
        }
        let entry = self.close_tab(tab)?;
        // `target` survives: when `from == target` it still holds other tabs
        let id = self.next_panel;
        self.next_panel += 1;
        let fresh = Panel {
            id,
            tabs: vec![entry],
            active: 0,
        };
        let (axis, new_first) = match side {
            Side::Left => (Axis::Row, true),
            Side::Right => (Axis::Row, false),
            Side::Top => (Axis::Column, true),
            Side::Bottom => (Axis::Column, false),
        };
        let root = std::mem::replace(&mut self.root, Node::Leaf(0));
        self.root = replace_leaf(root, target, &mut |leaf| {
            let (first, second) = if new_first {
                (Node::Leaf(id), leaf)
            } else {
                (leaf, Node::Leaf(id))
            };
            Node::Split {
                axis,
                ratio: 0.5,
                first: Box::new(first),
                second: Box::new(second),
            }
        });
        self.panels.push(fresh);
        self.focus = id;
        Some(id)
    }

    /// Checks the invariants. Tests and debug builds call this after edits.
    pub fn check(&self) -> Result<(), String> {
        let order = self.panel_order();
        if self.panels.is_empty() {
            return if matches!(self.root, Node::Leaf(0)) {
                Ok(())
            } else {
                Err("empty workspace with a tree".to_owned())
            };
        }
        let mut ids: Vec<PanelId> = self.panels.iter().map(|p| p.id).collect();
        let mut tree = order.clone();
        ids.sort_unstable();
        tree.sort_unstable();
        if ids != tree {
            return Err(format!("tree {tree:?} and panels {ids:?} differ"));
        }
        for p in &self.panels {
            if p.tabs.is_empty() {
                return Err(format!("panel {} is empty", p.id));
            }
            if p.active >= p.tabs.len() {
                return Err(format!("panel {} has a bad active index", p.id));
            }
        }
        let mut tabs: Vec<TabId> = self
            .panels
            .iter()
            .flat_map(|p| p.tabs.iter().map(|t| t.id))
            .collect();
        let n = tabs.len();
        tabs.sort_unstable();
        tabs.dedup();
        if tabs.len() != n {
            return Err("a tab id is used twice".to_owned());
        }
        if self.panel(self.focus).is_none() {
            return Err("the focus panel is gone".to_owned());
        }
        Ok(())
    }
}

fn remove_leaf(node: Node, panel: PanelId) -> Option<Node> {
    match node {
        Node::Leaf(id) if id == panel => None,
        leaf @ Node::Leaf(_) => Some(leaf),
        Node::Split {
            axis,
            ratio,
            first,
            second,
        } => match (remove_leaf(*first, panel), remove_leaf(*second, panel)) {
            (Some(a), Some(b)) => Some(Node::Split {
                axis,
                ratio,
                first: Box::new(a),
                second: Box::new(b),
            }),
            (Some(only), None) | (None, Some(only)) => Some(only),
            (None, None) => None,
        },
    }
}

fn replace_leaf(node: Node, panel: PanelId, make: &mut dyn FnMut(Node) -> Node) -> Node {
    match node {
        Node::Leaf(id) if id == panel => make(Node::Leaf(id)),
        leaf @ Node::Leaf(_) => leaf,
        Node::Split {
            axis,
            ratio,
            first,
            second,
        } => Node::Split {
            axis,
            ratio,
            first: Box::new(replace_leaf(*first, panel, make)),
            second: Box::new(replace_leaf(*second, panel, make)),
        },
    }
}

// ---- drop targets -------------------------------------------------------------

/// A rectangle as `[x, y, width, height]` in window points.
pub type Rect = [f32; 4];

pub fn contains(r: Rect, x: f32, y: f32) -> bool {
    x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]
}

/// Where a dragged tab would land.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropTarget {
    /// Into a panel's strip at an insertion index.
    Strip { panel: PanelId, index: usize },
    /// Into a new panel beside `panel`.
    Split { panel: PanelId, side: Side },
    /// Past the window edge: tear off, or hand over to another window.
    Outside,
}

/// The measured layout of one window, in window points. The view fills it in each frame.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Geometry {
    pub window: Rect,
    pub panels: Vec<(PanelId, Rect)>,
    pub tabs: Vec<(PanelId, TabId, Rect)>,
}

impl Geometry {
    /// Finds the drop target under a pointer. `None` means "drop here does nothing".
    pub fn hit(&self, x: f32, y: f32, from: PanelId) -> Option<DropTarget> {
        if self.window[2] <= 0.0 || self.window[3] <= 0.0 {
            // nothing is measured yet: a drop here must not tear the tab off
            return None;
        }
        if !contains(self.window, x, y) {
            return Some(DropTarget::Outside);
        }
        let (panel, rect) = self.panels.iter().find(|(_, r)| contains(*r, x, y))?;
        let (panel, rect) = (*panel, *rect);
        let own: Vec<&(PanelId, TabId, Rect)> =
            self.tabs.iter().filter(|(p, _, _)| *p == panel).collect();
        if y < rect[1] + STRIP_HEIGHT {
            let index = own.iter().filter(|(_, _, r)| r[0] + r[2] / 2.0 < x).count();
            return Some(DropTarget::Strip { panel, index });
        }
        let body_h = (rect[3] - BAR_HEIGHT).max(1.0);
        let fx = (x - rect[0]) / rect[2].max(1.0);
        let fy = (y - rect[1] - BAR_HEIGHT) / body_h;
        let side = if fx < EDGE_FRACTION {
            Some(Side::Left)
        } else if fx > 1.0 - EDGE_FRACTION {
            Some(Side::Right)
        } else if fy < EDGE_FRACTION {
            Some(Side::Top)
        } else if fy > 1.0 - EDGE_FRACTION {
            Some(Side::Bottom)
        } else {
            None
        };
        match side {
            Some(side) => Some(DropTarget::Split { panel, side }),
            // the middle of another panel adds the tab to its end
            None if panel != from => Some(DropTarget::Strip {
                panel,
                index: own.len(),
            }),
            None => None,
        }
    }
}

/// What changed after a drop, so the caller can follow up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dropped {
    Nothing,
    Moved,
    /// The tab left the window.
    Outside,
}

impl Workspace {
    /// Applies a drop inside this window. [`DropTarget::Outside`] changes nothing here:
    /// the caller tears the tab off.
    pub fn drop_tab(&mut self, tab: TabId, target: DropTarget) -> Dropped {
        let ok = match target {
            DropTarget::Strip { panel, index } => self.move_tab(tab, panel, index),
            DropTarget::Split { panel, side } => self.split_tab(tab, panel, side).is_some(),
            DropTarget::Outside => return Dropped::Outside,
        };
        if ok { Dropped::Moved } else { Dropped::Nothing }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn kinds(ws: &Workspace, panel: PanelId) -> Vec<Tab> {
        ws.panel(panel)
            .map(|p| p.tabs.iter().map(|t| t.kind).collect())
            .unwrap_or_default()
    }

    fn ids(ws: &Workspace, panel: PanelId) -> Vec<TabId> {
        ws.panel(panel)
            .map(|p| p.tabs.iter().map(|t| t.id).collect())
            .unwrap_or_default()
    }

    fn setup() -> (Workspace, [TabId; 4], [PanelId; 2]) {
        let mut ws = Workspace::new(Tab::Browse);
        let p1 = ws.focus;
        let a = ws.focused_tab().map(|t| t.id).unwrap_or(0);
        let b = ws.add_tab(p1, Tab::Sizes).unwrap_or(0);
        let c = ws.add_tab(p1, Tab::Pressure).unwrap_or(0);
        let d = ws.add_tab(p1, Tab::Cleanup).unwrap_or(0);
        let p2 = ws.split_tab(d, p1, Side::Right).unwrap_or(0);
        ws.check().unwrap();
        (ws, [a, b, c, d], [p1, p2])
    }

    #[test]
    fn a_new_workspace_has_one_panel_with_one_tab() {
        let ws = Workspace::new(Tab::Devices);
        assert_eq!(ws.panels.len(), 1);
        assert_eq!(ws.tab_count(), 1);
        assert_eq!(ws.focused_tab().map(|t| t.kind), Some(Tab::Devices));
        ws.check().unwrap();
    }

    #[test]
    fn tabs_are_reordered_inside_a_panel() {
        let (mut ws, [a, b, c, _], [p1, _]) = setup();
        assert_eq!(ids(&ws, p1), vec![a, b, c]);
        // drag the first tab past the last: the index counts strip positions before the move
        assert!(ws.reorder(a, 3));
        assert_eq!(ids(&ws, p1), vec![b, c, a]);
        // drag the last tab to the front
        assert!(ws.reorder(a, 0));
        assert_eq!(ids(&ws, p1), vec![a, b, c]);
        // dropping a tab on its own place changes nothing
        assert!(ws.reorder(b, 1));
        assert!(ws.reorder(b, 2));
        assert_eq!(ids(&ws, p1), vec![a, b, c]);
        // the dragged tab is the active one
        assert_eq!(ws.panel(p1).map(|p| p.active), Some(1));
        ws.check().unwrap();
    }

    #[test]
    fn a_tab_moves_between_panels_at_the_drop_index() {
        let (mut ws, [a, b, c, d], [p1, p2]) = setup();
        assert_eq!(ids(&ws, p2), vec![d]);
        assert!(ws.move_tab(b, p2, 0));
        assert_eq!(ids(&ws, p1), vec![a, c]);
        assert_eq!(ids(&ws, p2), vec![b, d]);
        assert_eq!(ws.focus, p2);
        assert_eq!(ws.focused_tab().map(|t| t.id), Some(b));
        assert_eq!(ws.panel_of(b), Some(p2));
        // a far index lands at the end
        assert!(ws.move_tab(a, p2, 99));
        assert_eq!(ids(&ws, p2), vec![b, d, a]);
        let _ = c;
        ws.check().unwrap();
    }

    #[test]
    fn a_drop_on_the_edge_of_a_panel_splits_it() {
        let (mut ws, [a, b, c, _], [p1, p2]) = setup();
        let new = ws.split_tab(b, p1, Side::Bottom);
        let new = new.unwrap_or(0);
        assert_eq!(ids(&ws, new), vec![b]);
        assert_eq!(ids(&ws, p1), vec![a, c]);
        assert_eq!(ws.panels.len(), 3);
        // the new panel sits under p1, inside the split that p1 had with p2
        assert_eq!(ws.panel_order(), vec![p1, new, p2]);
        match &ws.root {
            Node::Split { axis, first, .. } => {
                assert_eq!(*axis, Axis::Row);
                assert!(matches!(
                    **first,
                    Node::Split {
                        axis: Axis::Column,
                        ..
                    }
                ));
            }
            Node::Leaf(_) => panic!("root must be a split"),
        }
        assert_eq!(ws.focus, new);
        ws.check().unwrap();
    }

    #[test]
    fn splitting_to_the_left_or_top_puts_the_new_panel_first() {
        let (mut ws, [_, b, _, _], [p1, p2]) = setup();
        let left = ws.split_tab(b, p2, Side::Left).unwrap_or(0);
        assert_eq!(ws.panel_order(), vec![p1, left, p2]);
        ws.check().unwrap();
    }

    #[test]
    fn a_panel_cannot_split_off_its_only_tab() {
        let (mut ws, [_, _, _, d], [_, p2]) = setup();
        assert_eq!(ws.split_tab(d, p2, Side::Left), None);
        assert_eq!(ws.panels.len(), 2);
        ws.check().unwrap();
    }

    #[test]
    fn an_empty_panel_collapses_and_its_sibling_takes_the_space() {
        let (mut ws, [a, _, _, d], [p1, p2]) = setup();
        // the only tab of p2 moves away: p2 goes, p1 is the root again
        assert!(ws.move_tab(d, p1, 1));
        assert_eq!(ws.panels.len(), 1);
        assert!(ws.panel(p2).is_none());
        assert_eq!(ws.root, Node::Leaf(p1));
        assert_eq!(ws.focus, p1);
        assert_eq!(ids(&ws, p1).len(), 4);
        assert_eq!(ws.panel_of(a), Some(p1));
        ws.check().unwrap();
    }

    #[test]
    fn closing_the_last_tab_of_a_panel_collapses_it() {
        let (mut ws, _, [p1, p2]) = setup();
        let d = ids(&ws, p2)[0];
        assert!(ws.close_tab(d).is_some());
        assert!(ws.panel(p2).is_none());
        assert_eq!(ws.panels.len(), 1);
        assert_eq!(ws.focus, p1);
        ws.check().unwrap();
    }

    #[test]
    fn the_last_tab_of_the_last_panel_leaves_an_empty_workspace_that_can_revive() {
        let mut ws = Workspace::new(Tab::Settings);
        let only = ws.focused_tab().map(|t| t.id).unwrap_or(0);
        assert!(ws.close_tab(only).is_some());
        assert!(ws.is_empty());
        ws.check().unwrap();
        let again = ws.revive(Tab::Devices);
        assert!(!ws.is_empty());
        assert_ne!(again, only, "ids are never reused");
        ws.check().unwrap();
    }

    #[test]
    fn closing_keeps_a_valid_active_tab() {
        let (mut ws, [a, b, c, _], [p1, _]) = setup();
        ws.activate(c);
        ws.close_tab(c);
        assert_eq!(ws.panel(p1).map(|p| p.active), Some(1));
        assert_eq!(ws.focused_tab().map(|t| t.id), Some(b));
        ws.close_tab(a);
        assert_eq!(ws.focused_tab().map(|t| t.id), Some(b));
        ws.check().unwrap();
    }

    #[test]
    fn many_random_edits_keep_every_invariant() {
        let mut ws = Workspace::new(Tab::Devices);
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = move |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n.max(1) as u64) as usize
        };
        for step in 0..600 {
            if ws.is_empty() {
                ws.revive(Tab::Devices);
            }
            let panels: Vec<PanelId> = ws.panels.iter().map(|p| p.id).collect();
            let tabs: Vec<TabId> = ws
                .panels
                .iter()
                .flat_map(|p| p.tabs.iter().map(|t| t.id))
                .collect();
            let panel = panels[next(panels.len())];
            let tab = tabs[next(tabs.len())];
            match next(6) {
                0 => {
                    ws.add_tab(panel, Tab::ALL[next(Tab::ALL.len())]);
                }
                1 => {
                    ws.close_tab(tab);
                }
                2 => {
                    ws.move_tab(tab, panel, next(5));
                }
                3 => {
                    let side = [Side::Left, Side::Right, Side::Top, Side::Bottom][next(4)];
                    ws.split_tab(tab, panel, side);
                }
                4 => {
                    ws.reorder(tab, next(5));
                }
                _ => {
                    ws.activate(tab);
                }
            }
            if let Err(e) = ws.check() {
                panic!("step {step}: {e}");
            }
        }
    }

    fn geo() -> Geometry {
        // two panels side by side in a 1000 x 600 window, three tabs in the first
        Geometry {
            window: [0.0, 0.0, 1000.0, 600.0],
            panels: vec![
                (1, [0.0, 0.0, 500.0, 600.0]),
                (2, [501.0, 0.0, 499.0, 600.0]),
            ],
            tabs: vec![
                (1, 10, [6.0, 4.0, 80.0, 30.0]),
                (1, 11, [90.0, 4.0, 80.0, 30.0]),
                (1, 12, [174.0, 4.0, 80.0, 30.0]),
                (2, 20, [507.0, 4.0, 80.0, 30.0]),
            ],
        }
    }

    #[test]
    fn a_pointer_over_a_strip_finds_the_insertion_index() {
        let g = geo();
        assert_eq!(
            g.hit(2.0, 10.0, 1),
            Some(DropTarget::Strip { panel: 1, index: 0 })
        );
        assert_eq!(
            g.hit(100.0, 10.0, 1),
            Some(DropTarget::Strip { panel: 1, index: 1 })
        );
        assert_eq!(
            g.hit(400.0, 10.0, 1),
            Some(DropTarget::Strip { panel: 1, index: 3 })
        );
        assert_eq!(
            g.hit(700.0, 10.0, 1),
            Some(DropTarget::Strip { panel: 2, index: 1 })
        );
    }

    #[test]
    fn a_pointer_near_a_side_of_a_panel_body_finds_a_split_zone() {
        let g = geo();
        assert_eq!(
            g.hit(520.0, 300.0, 1),
            Some(DropTarget::Split {
                panel: 2,
                side: Side::Left
            })
        );
        assert_eq!(
            g.hit(990.0, 300.0, 1),
            Some(DropTarget::Split {
                panel: 2,
                side: Side::Right
            })
        );
        assert_eq!(
            g.hit(750.0, 50.0, 1),
            Some(DropTarget::Split {
                panel: 2,
                side: Side::Top
            })
        );
        assert_eq!(
            g.hit(750.0, 590.0, 1),
            Some(DropTarget::Split {
                panel: 2,
                side: Side::Bottom
            })
        );
    }

    #[test]
    fn the_middle_of_another_panel_adds_to_it_and_the_middle_of_its_own_does_nothing() {
        let g = geo();
        assert_eq!(
            g.hit(750.0, 300.0, 1),
            Some(DropTarget::Strip { panel: 2, index: 1 })
        );
        assert_eq!(g.hit(250.0, 300.0, 1), None);
    }

    #[test]
    fn a_pointer_past_the_window_is_outside() {
        let g = geo();
        assert_eq!(g.hit(-5.0, 100.0, 1), Some(DropTarget::Outside));
        assert_eq!(g.hit(1200.0, 100.0, 1), Some(DropTarget::Outside));
        assert_eq!(g.hit(300.0, 700.0, 1), Some(DropTarget::Outside));
    }

    #[test]
    fn an_unmeasured_window_never_tears_a_tab_off() {
        assert_eq!(Geometry::default().hit(10.0, 10.0, 1), None);
    }

    #[test]
    fn drop_tab_applies_a_target() {
        let (mut ws, [a, b, _, d], [p1, p2]) = setup();
        assert_eq!(
            ws.drop_tab(
                a,
                DropTarget::Strip {
                    panel: p2,
                    index: 0
                }
            ),
            Dropped::Moved
        );
        assert_eq!(ids(&ws, p2), vec![a, d]);
        assert_eq!(
            ws.drop_tab(
                b,
                DropTarget::Split {
                    panel: p2,
                    side: Side::Left
                }
            ),
            Dropped::Moved
        );
        assert_eq!(ws.drop_tab(b, DropTarget::Outside), Dropped::Outside);
        // an impossible move changes nothing
        assert_eq!(
            ws.drop_tab(
                999,
                DropTarget::Strip {
                    panel: p1,
                    index: 0
                }
            ),
            Dropped::Nothing
        );
        ws.check().unwrap();
        let _ = kinds(&ws, p1);
    }
}
