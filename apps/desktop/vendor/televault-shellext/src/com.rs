//! COM class factory, deterministic CLSIDs, and Shell Extension interfaces.

use crate::menu::{map_menu_offset_to_command, menu_label_for_offset, MENU_ITEMS};
use crate::pipe_client::{
    invoke_shell_command, query_item_state, query_thumbnail, should_skip_overlay_path,
    ShellItemState,
};
use std::ffi::c_void;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use windows_collections::{IIterable, IVector};
use windows::core::{Interface, GUID, HRESULT, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_INVALIDARG, E_NOINTERFACE,
    E_POINTER, HINSTANCE, MAX_PATH, S_FALSE, S_OK,
};
use windows::Win32::Graphics::Gdi::{
    CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppPBGRA, IWICImagingFactory,
    WICBitmapDitherTypeNone, WICBitmapPaletteTypeMedianCut, WICDecodeMetadataCacheOnDemand,
};
use windows::Win32::System::Com::{
    CoCreateInstance, IClassFactory_Vtbl, IDataObject, CLSCTX_INPROC_SERVER, DVASPECT_CONTENT,
    FORMATETC, STGMEDIUM, TYMED_HGLOBAL,
};
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::System::Ole::ReleaseStgMedium;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegEnumValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
    KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;
use windows::Win32::UI::Shell::{
    DragQueryFileW, IContextMenu_Vtbl, IInitializeWithItem_Vtbl, IShellExtInit_Vtbl, IShellItem,
    IShellIconOverlayIdentifier_Vtbl, IThumbnailProvider_Vtbl, CMINVOKECOMMANDINFO,
    ISIOI_ICONFILE, ISIOI_ICONINDEX, SIGDN_FILESYSPATH, WTSAT_ARGB, WTS_ALPHATYPE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, DestroyMenu, InsertMenuW, HMENU, MF_BYPOSITION, MF_POPUP, MF_STRING,
};

pub const CLSID_CONTEXT_MENU: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000001);
pub const CLSID_THUMBNAIL_PROVIDER: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000002);
pub const CLSID_OVERLAY_SYNCED: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000003);
pub const CLSID_OVERLAY_SYNCING: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000004);
pub const CLSID_OVERLAY_ERROR: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000005);
pub const CLSID_CUSTOM_STATE: GUID = GUID::from_u128(0xA1B2C3D4_7E1E_4A01_9001_000000000006);

static OBJECT_COUNT: AtomicU32 = AtomicU32::new(0);
static LOCK_COUNT: AtomicU32 = AtomicU32::new(0);
static MODULE_HANDLE: std::sync::atomic::AtomicPtr<c_void> =
    std::sync::atomic::AtomicPtr::new(std::ptr::null_mut());

/// Identifies which COM class a `DllGetClassObject` request targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellExtensionKind {
    ContextMenu,
    ThumbnailProvider,
    OverlaySynced,
    OverlaySyncing,
    OverlayError,
    CustomState,
}

/// Classifies one of the 6 deterministic TeleVault Shell Extension CLSIDs.
pub fn classify_clsid(guid: &GUID) -> Option<ShellExtensionKind> {
    if *guid == CLSID_CONTEXT_MENU {
        return Some(ShellExtensionKind::ContextMenu);
    }
    if *guid == CLSID_THUMBNAIL_PROVIDER {
        return Some(ShellExtensionKind::ThumbnailProvider);
    }
    if *guid == CLSID_OVERLAY_SYNCED {
        return Some(ShellExtensionKind::OverlaySynced);
    }
    if *guid == CLSID_OVERLAY_SYNCING {
        return Some(ShellExtensionKind::OverlaySyncing);
    }
    if *guid == CLSID_OVERLAY_ERROR {
        return Some(ShellExtensionKind::OverlayError);
    }
    if *guid == CLSID_CUSTOM_STATE {
        return Some(ShellExtensionKind::CustomState);
    }
    None
}

/// Matches a `ShellItemState` against one of the 3 icon overlay CLSIDs.
pub fn overlay_matches_state(kind: ShellExtensionKind, state: &ShellItemState) -> bool {
    let status = state.status.to_ascii_lowercase();
    match kind {
        ShellExtensionKind::OverlaySynced => state.in_sync || status == "synced",
        ShellExtensionKind::OverlaySyncing => status == "syncing" || status == "hydrating",
        ShellExtensionKind::OverlayError => status == "error" || status == "conflict",
        _ => false,
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn make_success_hresult(code: u16) -> HRESULT {
    HRESULT(code as i32)
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllMain(
    hinst_dll: HINSTANCE,
    fdw_reason: u32,
    _lpv_reserved: *mut c_void,
) -> i32 {
    if fdw_reason == DLL_PROCESS_ATTACH {
        MODULE_HANDLE.store(hinst_dll.0, Ordering::Release);
    }
    1
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllCanUnloadNow() -> HRESULT {
    if OBJECT_COUNT.load(Ordering::Acquire) == 0 && LOCK_COUNT.load(Ordering::Acquire) == 0 {
        return S_OK;
    }
    S_FALSE
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllGetClassObject(
    rclsid: *const GUID,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if ppv.is_null() {
            return E_POINTER;
        }
        *ppv = std::ptr::null_mut();
        if rclsid.is_null() || riid.is_null() {
            return E_INVALIDARG;
        }
        let Some(kind) = classify_clsid(&*rclsid) else {
            return CLASS_E_CLASSNOTAVAILABLE;
        };
        let factory = ClassFactory::new(kind);
        let hr = (CLASS_FACTORY_VTBL.base__.QueryInterface)(factory.cast(), riid, ppv);
        (CLASS_FACTORY_VTBL.base__.Release)(factory.cast());
        hr
    });
    result.unwrap_or(E_FAIL)
}

// ---------------------------------------------------------------------------
// ClassFactory
// ---------------------------------------------------------------------------

#[repr(C)]
struct ClassFactory {
    vtbl: *const IClassFactory_Vtbl,
    ref_count: AtomicU32,
    kind: ShellExtensionKind,
}

impl ClassFactory {
    fn new(kind: ShellExtensionKind) -> *mut Self {
        OBJECT_COUNT.fetch_add(1, Ordering::AcqRel);
        Box::into_raw(Box::new(Self {
            vtbl: &CLASS_FACTORY_VTBL,
            ref_count: AtomicU32::new(1),
            kind,
        }))
    }
}

unsafe extern "system" fn cf_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() {
        return E_POINTER;
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if riid.is_null() {
        return E_INVALIDARG;
    }
    let iid = unsafe { &*riid };
    if *iid == windows::core::IUnknown::IID || *iid == windows::Win32::System::Com::IClassFactory::IID {
        unsafe {
            *ppv = this;
            cf_add_ref(this);
        }
        return S_OK;
    }
    E_NOINTERFACE
}

unsafe extern "system" fn cf_add_ref(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ClassFactory>()) };
    me.ref_count.fetch_add(1, Ordering::AcqRel) + 1
}

unsafe extern "system" fn cf_release(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ClassFactory>()) };
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        unsafe {
            drop(Box::from_raw(this.cast::<ClassFactory>()));
        }
        OBJECT_COUNT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn cf_create_instance(
    this: *mut c_void,
    p_unk_outer: *mut c_void,
    riid: *const GUID,
    ppv_object: *mut *mut c_void,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if ppv_object.is_null() {
            return E_POINTER;
        }
        *ppv_object = std::ptr::null_mut();
        if !p_unk_outer.is_null() {
            return CLASS_E_NOAGGREGATION;
        }
        if riid.is_null() {
            return E_INVALIDARG;
        }
        let me = &*(this.cast::<ClassFactory>());
        match me.kind {
            ShellExtensionKind::ContextMenu => ContextMenuExt::create_and_qi(riid, ppv_object),
            ShellExtensionKind::ThumbnailProvider => {
                ThumbnailProviderExt::create_and_qi(riid, ppv_object)
            }
            ShellExtensionKind::OverlaySynced
            | ShellExtensionKind::OverlaySyncing
            | ShellExtensionKind::OverlayError => OverlayExt::create_and_qi(me.kind, riid, ppv_object),
            ShellExtensionKind::CustomState => CustomStateExt::create_and_qi(riid, ppv_object),
        }
    });
    result.unwrap_or(E_FAIL)
}

unsafe extern "system" fn cf_lock_server(_this: *mut c_void, f_lock: windows::core::BOOL) -> HRESULT {
    if f_lock.as_bool() {
        LOCK_COUNT.fetch_add(1, Ordering::AcqRel);
    } else {
        LOCK_COUNT.fetch_sub(1, Ordering::AcqRel);
    }
    S_OK
}

static CLASS_FACTORY_VTBL: IClassFactory_Vtbl = IClassFactory_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: cf_qi,
        AddRef: cf_add_ref,
        Release: cf_release,
    },
    CreateInstance: cf_create_instance,
    LockServer: cf_lock_server,
};

// ---------------------------------------------------------------------------
// ContextMenuExt (IShellExtInit + IContextMenu)
// ---------------------------------------------------------------------------

#[repr(C)]
struct ContextMenuExt {
    init_vtbl: *const IShellExtInit_Vtbl,
    menu_vtbl: *const IContextMenu_Vtbl,
    ref_count: AtomicU32,
    selected_path: Mutex<Option<String>>,
}

impl ContextMenuExt {
    unsafe fn create_and_qi(riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
        OBJECT_COUNT.fetch_add(1, Ordering::AcqRel);
        let obj = Box::into_raw(Box::new(Self {
            init_vtbl: &SHELL_EXT_INIT_VTBL,
            menu_vtbl: &CONTEXT_MENU_VTBL,
            ref_count: AtomicU32::new(1),
            selected_path: Mutex::new(None),
        }));
        let hr = unsafe { cm_qi(obj.cast(), riid, ppv) };
        unsafe { cm_release(obj.cast()) };
        hr
    }

    unsafe fn from_menu_ptr(ptr: *mut c_void) -> *mut Self {
        let offset = std::mem::offset_of!(Self, menu_vtbl);
        unsafe { (ptr.cast::<u8>()).sub(offset).cast::<Self>() }
    }
}

unsafe extern "system" fn cm_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() {
        return E_POINTER;
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if riid.is_null() {
        return E_INVALIDARG;
    }
    let iid = unsafe { &*riid };
    let me = this.cast::<ContextMenuExt>();
    if *iid == windows::core::IUnknown::IID
        || *iid == windows::Win32::UI::Shell::IShellExtInit::IID
    {
        unsafe {
            *ppv = me.cast();
            cm_add_ref(me.cast());
        }
        return S_OK;
    }
    if *iid == windows::Win32::UI::Shell::IContextMenu::IID {
        unsafe {
            let menu_ptr = &raw mut (*me).menu_vtbl;
            *ppv = menu_ptr.cast();
            cm_add_ref(me.cast());
        }
        return S_OK;
    }
    E_NOINTERFACE
}

unsafe extern "system" fn cm_add_ref(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ContextMenuExt>()) };
    me.ref_count.fetch_add(1, Ordering::AcqRel) + 1
}

unsafe extern "system" fn cm_release(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ContextMenuExt>()) };
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        unsafe {
            drop(Box::from_raw(this.cast::<ContextMenuExt>()));
        }
        OBJECT_COUNT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn cm_menu_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    let base = unsafe { ContextMenuExt::from_menu_ptr(this) };
    unsafe { cm_qi(base.cast(), riid, ppv) }
}

unsafe extern "system" fn cm_menu_add_ref(this: *mut c_void) -> u32 {
    let base = unsafe { ContextMenuExt::from_menu_ptr(this) };
    unsafe { cm_add_ref(base.cast()) }
}

unsafe extern "system" fn cm_menu_release(this: *mut c_void) -> u32 {
    let base = unsafe { ContextMenuExt::from_menu_ptr(this) };
    unsafe { cm_release(base.cast()) }
}

unsafe extern "system" fn cm_initialize(
    this: *mut c_void,
    _pidl_folder: *const windows::Win32::UI::Shell::Common::ITEMIDLIST,
    pdtobj: *mut c_void,
    _hkey_prog_id: windows::Win32::System::Registry::HKEY,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if pdtobj.is_null() {
            return E_INVALIDARG;
        }
        let data_obj = <IDataObject as Interface>::from_raw_borrowed(&pdtobj);
        let Some(data_obj) = data_obj else {
            return E_INVALIDARG;
        };
        let format = FORMATETC {
            cfFormat: 15, // CF_HDROP
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let mut medium: STGMEDIUM = data_obj.GetData(&format).unwrap_or_default();
        if medium.u.hGlobal.0.is_null() {
            return E_FAIL;
        }
        let hdrop = windows::Win32::UI::Shell::HDROP(medium.u.hGlobal.0);
        let mut buf = vec![0u16; MAX_PATH as usize * 2];
        let len = DragQueryFileW(hdrop, 0, Some(&mut buf));
        ReleaseStgMedium(&mut medium);
        if len == 0 {
            return E_FAIL;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        let me = &*(this.cast::<ContextMenuExt>());
        if let Ok(mut slot) = me.selected_path.lock() {
            *slot = Some(path);
        }
        S_OK
    });
    result.unwrap_or(E_FAIL)
}

const SYNC_ROOT_MANAGER_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager";
const TELEVAULT_SYNC_ROOT_PREFIX: &str = "TeleVault!";
const TELEVAULT_SYNC_ROOT_SUFFIX: &str = "!TeleVaultSyncRoot";

struct OwnedRegKey(HKEY);

impl Drop for OwnedRegKey {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
}

fn normalize_windows_path(raw: &str) -> String {
    let trimmed = raw.trim().replace('/', "\\");
    let without_prefix = if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix(r"\?\") {
        rest
    } else {
        trimmed.as_str()
    };
    let mut normalized = without_prefix.to_lowercase();
    while normalized.ends_with('\\') {
        let bytes = normalized.as_bytes();
        if bytes.len() == 3 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            break;
        }
        normalized.pop();
    }
    normalized
}

/// Returns true only when `selected_path` is equal to `sync_root` or strictly inside it
/// on a directory segment boundary (case-insensitive).
pub fn is_path_within_sync_root(selected_path: &str, sync_root: &str) -> bool {
    let root = normalize_windows_path(sync_root);
    let path = normalize_windows_path(selected_path);
    if root.is_empty() || path.is_empty() {
        return false;
    }
    if path == root {
        return true;
    }
    if root.ends_with('\\') {
        return path.starts_with(&root);
    }
    path.starts_with(&root) && path.as_bytes().get(root.len()) == Some(&b'\\')
}

/// Returns true when `selected_path` falls inside at least one registered TeleVault SyncRoot.
pub fn is_path_within_any_sync_root(selected_path: &str, sync_roots: &[String]) -> bool {
    sync_roots
        .iter()
        .any(|root| is_path_within_sync_root(selected_path, root))
}

fn read_televault_sync_roots() -> Vec<String> {
    let mut roots = Vec::new();
    let manager_path = wide(SYNC_ROOT_MANAGER_KEY);
    let mut manager_raw = HKEY::default();
    let opened = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR::from_raw(manager_path.as_ptr()),
            Some(0),
            KEY_READ,
            &mut manager_raw,
        )
    };
    if opened.is_err() || manager_raw.is_invalid() {
        return roots;
    }
    let manager_key = OwnedRegKey(manager_raw);

    let mut index = 0u32;
    loop {
        let mut name_buf = [0u16; 512];
        let mut name_len = name_buf.len() as u32;
        let enum_status = unsafe {
            RegEnumKeyExW(
                manager_key.0,
                index,
                Some(PWSTR::from_raw(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                None,
                None,
                None,
            )
        };
        if enum_status.is_err() {
            break;
        }
        index = index.saturating_add(1);
        let subkey_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        if !subkey_name.starts_with(TELEVAULT_SYNC_ROOT_PREFIX)
            || !subkey_name.ends_with(TELEVAULT_SYNC_ROOT_SUFFIX)
        {
            continue;
        }
        let user_roots_path = wide(&format!(r"{subkey_name}\UserSyncRoots"));
        let mut user_roots_raw = HKEY::default();
        let opened_roots = unsafe {
            RegOpenKeyExW(
                manager_key.0,
                PCWSTR::from_raw(user_roots_path.as_ptr()),
                Some(0),
                KEY_READ,
                &mut user_roots_raw,
            )
        };
        if opened_roots.is_err() || user_roots_raw.is_invalid() {
            continue;
        }
        let user_roots_key = OwnedRegKey(user_roots_raw);

        let mut value_index = 0u32;
        loop {
            let mut val_name = [0u16; 512];
            let mut val_name_len = val_name.len() as u32;
            let mut val_type = 0u32;
            let mut data = [0u8; 2048];
            let mut data_len = data.len() as u32;
            let val_status = unsafe {
                RegEnumValueW(
                    user_roots_key.0,
                    value_index,
                    Some(PWSTR::from_raw(val_name.as_mut_ptr())),
                    &mut val_name_len,
                    None,
                    Some(&mut val_type),
                    Some(data.as_mut_ptr()),
                    Some(&mut data_len),
                )
            };
            if val_status.is_err() {
                break;
            }
            value_index = value_index.saturating_add(1);
            let kind = REG_VALUE_TYPE(val_type);
            if kind != REG_SZ && kind != REG_EXPAND_SZ {
                continue;
            }
            let byte_len = (data_len as usize).min(data.len());
            let u16_count = byte_len / 2;
            let mut utf16 = Vec::with_capacity(u16_count);
            for chunk in data[..u16_count * 2].chunks_exact(2) {
                let code_unit = u16::from_le_bytes([chunk[0], chunk[1]]);
                if code_unit == 0 {
                    break;
                }
                utf16.push(code_unit);
            }
            let root_path = String::from_utf16_lossy(&utf16);
            if !root_path.trim().is_empty() {
                roots.push(root_path);
            }
        }
    }
    roots
}

unsafe extern "system" fn cm_query_context_menu(
    this: *mut c_void,
    hmenu: HMENU,
    index_menu: u32,
    id_cmd_first: u32,
    _id_cmd_last: u32,
    u_flags: u32,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if (u_flags & 0x000F) == 0x0001 {
            // CMF_DEFAULTONLY
            return make_success_hresult(0);
        }
        if this.is_null() {
            return make_success_hresult(0);
        }
        let me = &*(ContextMenuExt::from_menu_ptr(this));
        let selected = match me.selected_path.lock() {
            Ok(guard) => match guard.as_deref() {
                Some(path) => path.to_string(),
                None => return make_success_hresult(0),
            },
            Err(_) => return make_success_hresult(0),
        };
        let sync_roots = read_televault_sync_roots();
        if !is_path_within_any_sync_root(&selected, &sync_roots) {
            return make_success_hresult(0);
        }
        let submenu = match CreatePopupMenu() {
            Ok(menu) => menu,
            Err(_) => return E_FAIL,
        };

        for (offset, item) in MENU_ITEMS.iter().enumerate() {
            let label = wide(item.label);
            if InsertMenuW(submenu, offset as u32, MF_BYPOSITION | MF_STRING, (id_cmd_first + offset as u32) as usize, PCWSTR::from_raw(label.as_ptr())).is_err() {
                let _ = DestroyMenu(submenu);
                return E_FAIL;
            }
        }

        let root_label = wide("TeleVault");
        if InsertMenuW(hmenu, index_menu, MF_BYPOSITION | MF_POPUP | MF_STRING, submenu.0 as usize, PCWSTR::from_raw(root_label.as_ptr())).is_err() {
            let _ = DestroyMenu(submenu);
            return E_FAIL;
        }
        make_success_hresult(MENU_ITEMS.len() as u16)
    });
    result.unwrap_or(E_FAIL)
}

unsafe extern "system" fn cm_invoke_command(
    this: *mut c_void,
    pici: *const CMINVOKECOMMANDINFO,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if pici.is_null() {
            return E_INVALIDARG;
        }
        let verb = (*pici).lpVerb.0 as usize;
        if (verb >> 16) != 0 {
            return E_INVALIDARG;
        }
        let Some(command) = map_menu_offset_to_command(verb) else {
            return E_INVALIDARG;
        };
        let me = &*(ContextMenuExt::from_menu_ptr(this));
        let path = me
            .selected_path
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .unwrap_or_default();
        if path.is_empty() {
            return E_FAIL;
        }
        if invoke_shell_command(command, &path) {
            S_OK
        } else {
            E_FAIL
        }
    });
    result.unwrap_or(E_FAIL)
}

const GCS_UNICODE_FLAG: u32 = 0x0004;

/// Writes a context-menu command/help string as ANSI (`u8`) or Wide (`u16`) with guaranteed NUL-termination.
pub unsafe fn write_command_string(
    label: &str,
    u_type: u32,
    buf: *mut u8,
    cch_max: u32,
) -> HRESULT {
    if buf.is_null() || cch_max == 0 {
        return E_INVALIDARG;
    }
    let cap = cch_max as usize;
    if (u_type & GCS_UNICODE_FLAG) != 0 {
        let units: Vec<u16> = label.encode_utf16().collect();
        let copy_len = units.len().min(cap - 1);
        let out = buf.cast::<u16>();
        unsafe {
            std::ptr::copy_nonoverlapping(units.as_ptr(), out, copy_len);
            *out.add(copy_len) = 0;
        }
        return S_OK;
    }
    let bytes = label.as_bytes();
    let copy_len = bytes.len().min(cap - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), buf, copy_len);
        *buf.add(copy_len) = 0;
    }
    S_OK
}

unsafe extern "system" fn cm_get_command_string(
    _this: *mut c_void,
    id_cmd: usize,
    u_type: u32,
    _p_reserved: *const u32,
    psz_name: windows::core::PSTR,
    cch_max: u32,
) -> HRESULT {
    let Some(label) = menu_label_for_offset(id_cmd) else {
        return E_INVALIDARG;
    };
    unsafe { write_command_string(label, u_type, psz_name.0, cch_max) }
}

static SHELL_EXT_INIT_VTBL: IShellExtInit_Vtbl = IShellExtInit_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: cm_qi,
        AddRef: cm_add_ref,
        Release: cm_release,
    },
    Initialize: cm_initialize,
};

static CONTEXT_MENU_VTBL: IContextMenu_Vtbl = IContextMenu_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: cm_menu_qi,
        AddRef: cm_menu_add_ref,
        Release: cm_menu_release,
    },
    QueryContextMenu: cm_query_context_menu,
    InvokeCommand: cm_invoke_command,
    GetCommandString: cm_get_command_string,
};

// ---------------------------------------------------------------------------
// ThumbnailProviderExt (IInitializeWithItem + IThumbnailProvider)
// ---------------------------------------------------------------------------

#[repr(C)]
struct ThumbnailProviderExt {
    init_vtbl: *const IInitializeWithItem_Vtbl,
    thumb_vtbl: *const IThumbnailProvider_Vtbl,
    ref_count: AtomicU32,
    item_path: Mutex<Option<String>>,
}

impl ThumbnailProviderExt {
    unsafe fn create_and_qi(riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
        OBJECT_COUNT.fetch_add(1, Ordering::AcqRel);
        let obj = Box::into_raw(Box::new(Self {
            init_vtbl: &INIT_WITH_ITEM_VTBL,
            thumb_vtbl: &THUMBNAIL_PROVIDER_VTBL,
            ref_count: AtomicU32::new(1),
            item_path: Mutex::new(None),
        }));
        let hr = unsafe { tp_qi(obj.cast(), riid, ppv) };
        unsafe { tp_release(obj.cast()) };
        hr
    }

    unsafe fn from_thumb_ptr(ptr: *mut c_void) -> *mut Self {
        let offset = std::mem::offset_of!(Self, thumb_vtbl);
        unsafe { (ptr.cast::<u8>()).sub(offset).cast::<Self>() }
    }
}

unsafe extern "system" fn tp_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() {
        return E_POINTER;
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if riid.is_null() {
        return E_INVALIDARG;
    }
    let iid = unsafe { &*riid };
    let me = this.cast::<ThumbnailProviderExt>();
    if *iid == windows::core::IUnknown::IID
        || *iid == windows::Win32::UI::Shell::IInitializeWithItem::IID
    {
        unsafe {
            *ppv = me.cast();
            tp_add_ref(me.cast());
        }
        return S_OK;
    }
    if *iid == windows::Win32::UI::Shell::IThumbnailProvider::IID {
        unsafe {
            let thumb_ptr = &raw mut (*me).thumb_vtbl;
            *ppv = thumb_ptr.cast();
            tp_add_ref(me.cast());
        }
        return S_OK;
    }
    E_NOINTERFACE
}

unsafe extern "system" fn tp_add_ref(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ThumbnailProviderExt>()) };
    me.ref_count.fetch_add(1, Ordering::AcqRel) + 1
}

unsafe extern "system" fn tp_release(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<ThumbnailProviderExt>()) };
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        unsafe {
            drop(Box::from_raw(this.cast::<ThumbnailProviderExt>()));
        }
        OBJECT_COUNT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn tp_thumb_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    let base = unsafe { ThumbnailProviderExt::from_thumb_ptr(this) };
    unsafe { tp_qi(base.cast(), riid, ppv) }
}

unsafe extern "system" fn tp_thumb_add_ref(this: *mut c_void) -> u32 {
    let base = unsafe { ThumbnailProviderExt::from_thumb_ptr(this) };
    unsafe { tp_add_ref(base.cast()) }
}

unsafe extern "system" fn tp_thumb_release(this: *mut c_void) -> u32 {
    let base = unsafe { ThumbnailProviderExt::from_thumb_ptr(this) };
    unsafe { tp_release(base.cast()) }
}

unsafe extern "system" fn tp_initialize(
    this: *mut c_void,
    psi: *mut c_void,
    _grf_mode: u32,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        let Some(shell_item) = <IShellItem as Interface>::from_raw_borrowed(&psi)
        else {
            return E_INVALIDARG;
        };
        let Ok(display) = shell_item.GetDisplayName(SIGDN_FILESYSPATH) else {
            return E_FAIL;
        };
        let path = display.to_string().unwrap_or_default();
        windows::Win32::System::Com::CoTaskMemFree(Some(display.0.cast()));
        let me = &*(this.cast::<ThumbnailProviderExt>());
        if let Ok(mut slot) = me.item_path.lock() {
            *slot = Some(path);
        }
        S_OK
    });
    result.unwrap_or(E_FAIL)
}

unsafe fn decode_image_to_hbitmap(bytes: &[u8]) -> Option<HBITMAP> {
    let factory: IWICImagingFactory =
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }.ok()?;
    let stream = unsafe { factory.CreateStream() }.ok()?;
    unsafe { stream.InitializeFromMemory(bytes) }.ok()?;
    let decoder = unsafe {
        factory.CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand)
    }
    .ok()?;
    let frame = unsafe { decoder.GetFrame(0) }.ok()?;
    let converter = unsafe { factory.CreateFormatConverter() }.ok()?;
    unsafe {
        converter.Initialize(
            &frame,
            &GUID_WICPixelFormat32bppPBGRA,
            WICBitmapDitherTypeNone,
            None,
            0.0,
            WICBitmapPaletteTypeMedianCut,
        )
    }
    .ok()?;

    let mut width = 0u32;
    let mut height = 0u32;
    unsafe { converter.GetSize(&mut width, &mut height) }.ok()?;
    if width == 0 || height == 0 {
        return None;
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits_ptr: *mut c_void = std::ptr::null_mut();
    let hbitmap =
        unsafe { CreateDIBSection(None, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) }.ok()?;
    if bits_ptr.is_null() {
        unsafe {
            let _ = DeleteObject(hbitmap.into());
        }
        return None;
    }
    let stride = width.checked_mul(4)?;
    let total_bytes = stride.checked_mul(height)? as usize;
    let slice = unsafe { std::slice::from_raw_parts_mut(bits_ptr.cast::<u8>(), total_bytes) };
    if unsafe { converter.CopyPixels(std::ptr::null(), stride, slice) }.is_err() {
        unsafe {
            let _ = DeleteObject(hbitmap.into());
        }
        return None;
    }
    Some(hbitmap)
}

unsafe extern "system" fn tp_get_thumbnail(
    this: *mut c_void,
    cx: u32,
    phbmp: *mut HBITMAP,
    pdwalpha: *mut WTS_ALPHATYPE,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if phbmp.is_null() || pdwalpha.is_null() {
            return E_POINTER;
        }
        *phbmp = HBITMAP::default();
        *pdwalpha = WTSAT_ARGB;
        let me = &*(ThumbnailProviderExt::from_thumb_ptr(this));
        let path = me
            .item_path
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .unwrap_or_default();
        if path.is_empty() {
            return E_FAIL;
        }
        let Some(payload) = query_thumbnail(&path, cx) else {
            return E_FAIL;
        };
        let Some(hbmp) = decode_image_to_hbitmap(&payload.bytes) else {
            return E_FAIL;
        };
        *phbmp = hbmp;
        *pdwalpha = WTSAT_ARGB;
        S_OK
    });
    result.unwrap_or(E_FAIL)
}

static INIT_WITH_ITEM_VTBL: IInitializeWithItem_Vtbl = IInitializeWithItem_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: tp_qi,
        AddRef: tp_add_ref,
        Release: tp_release,
    },
    Initialize: tp_initialize,
};

static THUMBNAIL_PROVIDER_VTBL: IThumbnailProvider_Vtbl = IThumbnailProvider_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: tp_thumb_qi,
        AddRef: tp_thumb_add_ref,
        Release: tp_thumb_release,
    },
    GetThumbnail: tp_get_thumbnail,
};

// ---------------------------------------------------------------------------
// OverlayExt (IShellIconOverlayIdentifier)
// ---------------------------------------------------------------------------

#[repr(C)]
struct OverlayExt {
    vtbl: *const IShellIconOverlayIdentifier_Vtbl,
    ref_count: AtomicU32,
    kind: ShellExtensionKind,
}

impl OverlayExt {
    unsafe fn create_and_qi(
        kind: ShellExtensionKind,
        riid: *const GUID,
        ppv: *mut *mut c_void,
    ) -> HRESULT {
        OBJECT_COUNT.fetch_add(1, Ordering::AcqRel);
        let obj = Box::into_raw(Box::new(Self {
            vtbl: &OVERLAY_VTBL,
            ref_count: AtomicU32::new(1),
            kind,
        }));
        let hr = unsafe { ov_qi(obj.cast(), riid, ppv) };
        unsafe { ov_release(obj.cast()) };
        hr
    }
}

unsafe extern "system" fn ov_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() {
        return E_POINTER;
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if riid.is_null() {
        return E_INVALIDARG;
    }
    let iid = unsafe { &*riid };
    if *iid == windows::core::IUnknown::IID
        || *iid == windows::Win32::UI::Shell::IShellIconOverlayIdentifier::IID
    {
        unsafe {
            *ppv = this;
            ov_add_ref(this);
        }
        return S_OK;
    }
    E_NOINTERFACE
}

unsafe extern "system" fn ov_add_ref(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<OverlayExt>()) };
    me.ref_count.fetch_add(1, Ordering::AcqRel) + 1
}

unsafe extern "system" fn ov_release(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<OverlayExt>()) };
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        unsafe {
            drop(Box::from_raw(this.cast::<OverlayExt>()));
        }
        OBJECT_COUNT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn ov_is_member_of(
    this: *mut c_void,
    pwszpath: PCWSTR,
    _dwattrib: u32,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if pwszpath.is_null() {
            return S_FALSE;
        }
        let path = pwszpath.to_string().unwrap_or_default();
        if should_skip_overlay_path(&path) {
            return S_FALSE;
        }
        let Some(state) = query_item_state(&path) else {
            return S_FALSE;
        };
        let me = &*(this.cast::<OverlayExt>());
        if overlay_matches_state(me.kind, &state) {
            S_OK
        } else {
            S_FALSE
        }
    });
    result.unwrap_or(S_FALSE)
}

unsafe extern "system" fn ov_get_overlay_info(
    this: *mut c_void,
    pwsziconfile: PWSTR,
    cchmax: i32,
    pindex: *mut i32,
    pdwflags: *mut u32,
) -> HRESULT {
    if pwsziconfile.0.is_null() || cchmax <= 0 || pindex.is_null() || pdwflags.is_null() {
        return E_INVALIDARG;
    }
    let hmod = HINSTANCE(MODULE_HANDLE.load(Ordering::Acquire));
    let mut path_buf = vec![0u16; cchmax as usize];
    let len = unsafe { GetModuleFileNameW(Some(hmod.into()), &mut path_buf) };
    if len == 0 {
        return E_FAIL;
    }
    let copy_len = (len as usize + 1).min(cchmax as usize);
    unsafe {
        std::ptr::copy_nonoverlapping(path_buf.as_ptr(), pwsziconfile.0, copy_len);
        let me = &*(this.cast::<OverlayExt>());
        *pindex = match me.kind {
            ShellExtensionKind::OverlaySynced => 0,
            ShellExtensionKind::OverlaySyncing => 1,
            ShellExtensionKind::OverlayError => 2,
            _ => 0,
        };
        *pdwflags = ISIOI_ICONFILE | ISIOI_ICONINDEX;
    }
    S_OK
}

unsafe extern "system" fn ov_get_priority(this: *mut c_void, ppriority: *mut i32) -> HRESULT {
    if ppriority.is_null() {
        return E_POINTER;
    }
    let me = unsafe { &*(this.cast::<OverlayExt>()) };
    unsafe {
        *ppriority = match me.kind {
            ShellExtensionKind::OverlayError => 0,
            ShellExtensionKind::OverlaySyncing => 1,
            ShellExtensionKind::OverlaySynced => 2,
            _ => 10,
        };
    }
    S_OK
}

static OVERLAY_VTBL: IShellIconOverlayIdentifier_Vtbl = IShellIconOverlayIdentifier_Vtbl {
    base__: windows::core::IUnknown_Vtbl {
        QueryInterface: ov_qi,
        AddRef: ov_add_ref,
        Release: ov_release,
    },
    IsMemberOf: ov_is_member_of,
    GetOverlayInfo: ov_get_overlay_info,
    GetPriority: ov_get_priority,
};

// ---------------------------------------------------------------------------
// CustomStateExt (IStorageProviderItemPropertySource)
// ---------------------------------------------------------------------------

#[repr(C)]
struct CustomStateExt {
    vtbl: *const windows::Storage::Provider::IStorageProviderItemPropertySource_Vtbl,
    ref_count: AtomicU32,
}

impl CustomStateExt {
    unsafe fn create_and_qi(riid: *const GUID, ppv: *mut *mut c_void) -> HRESULT {
        OBJECT_COUNT.fetch_add(1, Ordering::AcqRel);
        let obj = Box::into_raw(Box::new(Self {
            vtbl: &CUSTOM_STATE_VTBL,
            ref_count: AtomicU32::new(1),
        }));
        let hr = unsafe { cs_qi(obj.cast(), riid, ppv) };
        unsafe { cs_release(obj.cast()) };
        hr
    }
}

unsafe extern "system" fn cs_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() {
        return E_POINTER;
    }
    unsafe { *ppv = std::ptr::null_mut() };
    if riid.is_null() {
        return E_INVALIDARG;
    }
    let iid = unsafe { &*riid };
    if *iid == windows::core::IUnknown::IID
        || *iid == windows::core::IInspectable::IID
        || *iid == windows::Storage::Provider::IStorageProviderItemPropertySource::IID
    {
        unsafe {
            *ppv = this;
            cs_add_ref(this);
        }
        return S_OK;
    }
    E_NOINTERFACE
}

unsafe extern "system" fn cs_add_ref(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<CustomStateExt>()) };
    me.ref_count.fetch_add(1, Ordering::AcqRel) + 1
}

unsafe extern "system" fn cs_release(this: *mut c_void) -> u32 {
    let me = unsafe { &*(this.cast::<CustomStateExt>()) };
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        unsafe {
            drop(Box::from_raw(this.cast::<CustomStateExt>()));
        }
        OBJECT_COUNT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn cs_get_iids(
    _this: *mut c_void,
    iid_count: *mut u32,
    iids: *mut *mut GUID,
) -> HRESULT {
    if !iid_count.is_null() {
        unsafe { *iid_count = 0 };
    }
    if !iids.is_null() {
        unsafe { *iids = std::ptr::null_mut() };
    }
    S_OK
}

unsafe extern "system" fn cs_get_runtime_class_name(
    _this: *mut c_void,
    class_name: *mut *mut c_void,
) -> HRESULT {
    if !class_name.is_null() {
        unsafe { *class_name = std::ptr::null_mut() };
    }
    S_OK
}

unsafe extern "system" fn cs_get_trust_level(
    _this: *mut c_void,
    trust_level: *mut i32,
) -> HRESULT {
    if !trust_level.is_null() {
        unsafe { *trust_level = 0 }; // BaseTrust
    }
    S_OK
}

fn custom_state_label(state: Option<&ShellItemState>) -> (&'static str, i32) {
    let Some(state) = state else {
        return ("Estado indisponível", 2);
    };
    let status = state.status.to_ascii_lowercase();
    if state.in_sync || status == "synced" {
        ("Sincronizado", 0)
    } else if status == "syncing" || status == "hydrating" {
        ("Sincronizando", 1)
    } else if status == "error" || status == "conflict" {
        ("Erro de sincronização", 2)
    } else {
        ("Pendente de sincronização", 2)
    }
}

unsafe extern "system" fn cs_get_item_properties(
    _this: *mut c_void,
    item_path: *mut c_void,
    result__: *mut *mut c_void,
) -> HRESULT {
    let result = std::panic::catch_unwind(|| unsafe {
        if result__.is_null() {
            return E_POINTER;
        }
        *result__ = std::ptr::null_mut();

        let state = if item_path.is_null() {
            None
        } else {
            let hstr: std::mem::ManuallyDrop<HSTRING> =
                std::mem::ManuallyDrop::new(std::mem::transmute_copy(&item_path));
            query_item_state(&hstr.to_string_lossy())
        };

        let properties = if let Some(state) = state.as_ref() {
            let (label, _icon_index) = custom_state_label(Some(state));
            let Ok(property) = windows::Storage::Provider::StorageProviderItemProperty::new() else {
                return E_FAIL;
            };
            if property.SetId(1).is_err()
                || property.SetValue(&HSTRING::from(label)).is_err()
            {
                return E_FAIL;
            }
            vec![Some(property)]
        } else {
            Vec::new()
        };

        let Ok(vector) = IVector::<windows::Storage::Provider::StorageProviderItemProperty>::from_marshaled(properties) else {
            return E_FAIL;
        };
        let Ok(iterable) = vector.cast::<IIterable<windows::Storage::Provider::StorageProviderItemProperty>>() else {
            return E_FAIL;
        };
        *result__ = Interface::into_raw(iterable).cast();
        S_OK
    });
    result.unwrap_or(E_FAIL)
}

static CUSTOM_STATE_VTBL: windows::Storage::Provider::IStorageProviderItemPropertySource_Vtbl =
    windows::Storage::Provider::IStorageProviderItemPropertySource_Vtbl {
        base__: windows::core::IInspectable_Vtbl {
            base: windows::core::IUnknown_Vtbl {
                QueryInterface: cs_qi,
                AddRef: cs_add_ref,
                Release: cs_release,
            },
            GetIids: cs_get_iids,
            GetRuntimeClassName: cs_get_runtime_class_name,
            GetTrustLevel: cs_get_trust_level,
        },
        GetItemProperties: cs_get_item_properties,
    };

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_all_six_deterministic_clsids() {
        assert_eq!(classify_clsid(&CLSID_CONTEXT_MENU), Some(ShellExtensionKind::ContextMenu));
        assert_eq!(classify_clsid(&CLSID_THUMBNAIL_PROVIDER), Some(ShellExtensionKind::ThumbnailProvider));
        assert_eq!(classify_clsid(&CLSID_OVERLAY_SYNCED), Some(ShellExtensionKind::OverlaySynced));
        assert_eq!(classify_clsid(&CLSID_OVERLAY_SYNCING), Some(ShellExtensionKind::OverlaySyncing));
        assert_eq!(classify_clsid(&CLSID_OVERLAY_ERROR), Some(ShellExtensionKind::OverlayError));
        assert_eq!(classify_clsid(&CLSID_CUSTOM_STATE), Some(ShellExtensionKind::CustomState));
        assert_eq!(classify_clsid(&GUID::zeroed()), None);
    }

    #[test]
    fn custom_state_labels_cover_synced_syncing_error_and_pending() {
        let synced = ShellItemState { status: "synced".into(), in_sync: true, message: String::new() };
        let syncing = ShellItemState { status: "hydrating".into(), in_sync: false, message: String::new() };
        let failed = ShellItemState { status: "conflict".into(), in_sync: false, message: String::new() };
        let pending = ShellItemState { status: "pending".into(), in_sync: false, message: String::new() };
        assert_eq!(custom_state_label(Some(&synced)), ("Sincronizado", 0));
        assert_eq!(custom_state_label(Some(&syncing)), ("Sincronizando", 1));
        assert_eq!(custom_state_label(Some(&failed)), ("Erro de sincronização", 2));
        assert_eq!(custom_state_label(Some(&pending)), ("Pendente de sincronização", 2));
        assert_eq!(custom_state_label(None), ("Estado indisponível", 2));
    }

    #[test]
    fn matches_overlay_kinds_against_shell_item_states() {
        let synced = ShellItemState {
            status: "synced".into(),
            in_sync: true,
            message: "".into(),
        };
        let syncing = ShellItemState {
            status: "syncing".into(),
            in_sync: false,
            message: "".into(),
        };
        let err = ShellItemState {
            status: "error".into(),
            in_sync: false,
            message: "falha".into(),
        };
        assert!(overlay_matches_state(ShellExtensionKind::OverlaySynced, &synced));
        assert!(!overlay_matches_state(ShellExtensionKind::OverlaySyncing, &synced));
        assert!(overlay_matches_state(ShellExtensionKind::OverlaySyncing, &syncing));
        assert!(overlay_matches_state(ShellExtensionKind::OverlayError, &err));
    }

    #[test]
    fn write_command_string_handles_ansi_wide_and_nul_truncation() {
        // ANSI (GCS_HELPTEXTA = 1) with truncation
        let mut ansi_buf = [0xAAu8; 6];
        let hr = unsafe { write_command_string("Sincronizar agora", 1, ansi_buf.as_mut_ptr(), 6) };
        assert_eq!(hr, S_OK);
        assert_eq!(&ansi_buf, b"Sincr\0");

        // Wide (GCS_HELPTEXTW = 5) with truncation
        let mut wide_buf = [0xFFFFu16; 5];
        let hr = unsafe {
            write_command_string(
                "Liberar espaço",
                5,
                wide_buf.as_mut_ptr().cast::<u8>(),
                5,
            )
        };
        assert_eq!(hr, S_OK);
        assert_eq!(wide_buf[4], 0);
        assert_eq!(String::from_utf16_lossy(&wide_buf[..4]), "Libe");

        // Full Wide fit
        let mut full_wide = [0u16; 32];
        let hr = unsafe {
            write_command_string("Liberar espaço", 4, full_wide.as_mut_ptr().cast::<u8>(), 32)
        };
        assert_eq!(hr, S_OK);
        let nul_pos = full_wide.iter().position(|&c| c == 0).unwrap();
        assert_eq!(String::from_utf16_lossy(&full_wide[..nul_pos]), "Liberar espaço");
    }

    #[test]
    fn sync_root_scope_matches_exact_nested_case_slash_and_extended_prefix() {
        let root = r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot";
        assert!(is_path_within_sync_root(root, root));
        assert!(is_path_within_sync_root(
            r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\Docs\report.pdf",
            root,
        ));
        assert!(is_path_within_sync_root(
            r"c:\users\admin\appdata\roaming\televault\syncroot\doc.txt",
            root,
        ));
        assert!(is_path_within_sync_root(
            "C:/Users/admin/AppData/Roaming/TeleVault/SyncRoot/Docs/report.pdf",
            &format!("{root}\\"),
        ));
        assert!(is_path_within_sync_root(
            r"\\?\C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\Docs\report.pdf",
            root,
        ));
        assert!(is_path_within_sync_root(
            r"\?\C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\Docs\report.pdf",
            root,
        ));
        assert!(is_path_within_sync_root(r"C:\SyncRoot\file.txt", r"C:\"));
    }

    #[test]
    fn sync_root_scope_rejects_sibling_prefix_outside_and_empty_paths() {
        let root = r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot";
        assert!(!is_path_within_sync_root(
            r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot2\doc.txt",
            root,
        ));
        assert!(!is_path_within_sync_root(r"C:\Temp\doc.txt", root));
        assert!(!is_path_within_sync_root("", root));
        assert!(!is_path_within_sync_root(root, ""));
        assert!(!is_path_within_any_sync_root(r"C:\Temp\doc.txt", &[root.to_string()]));
        assert!(!is_path_within_any_sync_root(root, &[]));
    }
}
