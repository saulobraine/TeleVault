//! Context menu command mapping for TeleVault Explorer integration.

pub struct MenuItemSpec {
    pub command: &'static str,
    pub label: &'static str,
}

pub const MENU_ITEMS: [MenuItemSpec; 4] = [
    MenuItemSpec {
        command: "pin",
        label: "Sempre manter neste dispositivo",
    },
    MenuItemSpec {
        command: "unpin",
        label: "Liberar espaço",
    },
    MenuItemSpec {
        command: "sync",
        label: "Sincronizar agora",
    },
    MenuItemSpec {
        command: "open",
        label: "Ver no TeleVault",
    },
];

/// Maps a zero-based menu item offset to the ShellSocketServer `command` string.
pub fn map_menu_offset_to_command(offset: usize) -> Option<&'static str> {
    MENU_ITEMS.get(offset).map(|item| item.command)
}

/// Returns the localized Portuguese label for a zero-based menu item offset.
pub fn menu_label_for_offset(offset: usize) -> Option<&'static str> {
    MENU_ITEMS.get(offset).map(|item| item.label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_four_context_menu_commands() {
        assert_eq!(map_menu_offset_to_command(0), Some("pin"));
        assert_eq!(map_menu_offset_to_command(1), Some("unpin"));
        assert_eq!(map_menu_offset_to_command(2), Some("sync"));
        assert_eq!(map_menu_offset_to_command(3), Some("open"));
        assert_eq!(map_menu_offset_to_command(4), None);

        assert_eq!(menu_label_for_offset(0), Some("Sempre manter neste dispositivo"));
        assert_eq!(menu_label_for_offset(1), Some("Liberar espaço"));
        assert_eq!(menu_label_for_offset(2), Some("Sincronizar agora"));
        assert_eq!(menu_label_for_offset(3), Some("Ver no TeleVault"));
    }
}
