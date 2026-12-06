#![cfg_attr(not(windows), allow(dead_code))]

//! Windows Explorer Shell Extension (`cdylib`) for TeleVault Cloud Files.
//! Provides Context Menu, Thumbnail Provider, Icon Overlays, and Custom State
//! over a non-blocking Named Pipe protocol (`\\.\pipe\TeleVaultShellExt-<hash>`).

pub mod com;
pub mod menu;
pub mod pipe_client;
