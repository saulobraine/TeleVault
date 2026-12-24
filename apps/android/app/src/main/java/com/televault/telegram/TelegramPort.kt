package com.televault.telegram

/**
 * TelegramPort — Single MTProto transport interface for TeleVault Android.
 *
 * This interface mirrors the desktop TypeScript implementation in:
 * - src/telegram/protocol.ts (types: TgUser, TgMessage, ChatRef, SendCodeResult, etc.)
 * - src/telegram/storage.ts (auth, session, channel methods)
 * - src/telegram/upload.ts (uploadPart, sendMedia)
 * - src/telegram/channels.ts (ensureChannel, createFolderChannel)
 * - src/telegram/reader.ts (downloadFile/_getChunk)
 * - src/telegram/index-backup.ts (findLatestIndex, backupIndex)
 * - src/telegram/dialogs.ts (listDialogs)
 *
 * All implementations (TDLib, pure MTProto) must satisfy this contract.
 * The rest of the app (crypto, index, drive, UI) depends ONLY on this interface.
 */

// ============================================================================
// Core Data Types (mirroring src/telegram/protocol.ts & src/index-store/types.ts)
// ============================================================================

/**
 * Reference to a Telegram chat/channel/user peer.
 * @see src/index-store/types.ts ChatRef
 * @see src/telegram/protocol.ts ChannelRef
 */
data class ChatRef(
    val type: String,           // "self" | "channel" | "chat" | "user"
    val id: String? = null,     // Peer ID as string (handles 64-bit)
    val hash: String? = null,   // Access hash for channels/users
    val extra: Map<String, Any> = emptyMap()
) {
    companion object {
        const val TYPE_SELF = "self"
        const val TYPE_CHANNEL = "channel"
        const val TYPE_CHAT = "chat"
        const val TYPE_USER = "user"

        fun self(): ChatRef = ChatRef(TYPE_SELF)
        fun channel(id: String, hash: String): ChatRef = ChatRef(TYPE_CHANNEL, id, hash)
        fun chat(id: String): ChatRef = ChatRef(TYPE_CHAT, id)
        fun user(id: String, hash: String): ChatRef = ChatRef(TYPE_USER, id, hash)
    }
}

/**
 * Telegram user returned by getMe().
 * @see src/telegram/protocol.ts TgUser
 */
data class TgUser(
    val id: String,
    val firstName: String? = null,
    val lastName: String? = null,
    val username: String? = null,
    val phone: String? = null
) {
    val displayName: String
        get() = "${firstName.orEmpty()} ${lastName.orEmpty()}".trim().ifBlank { username ?: "User $id" }
}

/**
 * Telegram photo size variant.
 * @see src/telegram/protocol.ts TgPhotoSize
 */
data class TgPhotoSize(
    val type: String? = null,
    val size: Long? = null,
    val w: Int? = null,
    val h: Int? = null
)

/**
 * Telegram photo payload.
 * @see src/telegram/protocol.ts TgPhoto
 */
data class TgPhoto(
    val sizes: List<TgPhotoSize> = emptyList(),
    val dcId: Int? = null,
    val id: String,
    val accessHash: String,
    val fileReference: ByteArray
)

/**
 * Telegram document attribute (filename, performer, title, etc.).
 * @see src/telegram/protocol.ts TgDocAttribute
 */
data class TgDocAttribute(
    val fileName: String? = null,
    val performer: String? = null,
    val title: String? = null,
    val duration: Int? = null,
    val voice: Boolean = false,
    val roundMessage: Boolean = false,
    val extra: Map<String, Any> = emptyMap()
)

/**
 * Telegram document payload.
 * @see src/telegram/protocol.ts TgDocument
 */
data class TgDocument(
    val size: Long? = null,
    val mimeType: String? = null,
    val attributes: List<TgDocAttribute> = emptyList(),
    val dcId: Int? = null,
    val id: String,
    val accessHash: String,
    val fileReference: ByteArray,
    val thumbs: List<TgPhotoSize> = emptyList(),
    val videoThumbs: List<TgPhotoSize> = emptyList()
)

/**
 * Telegram message media (document or photo).
 * @see src/telegram/protocol.ts TgMedia
 */
data class TgMedia(
    val document: TgDocument? = null,
    val photo: TgPhoto? = null,
    val webPage: Any? = null, // WebPage not fully modeled
    val extra: Map<String, Any> = emptyMap()
)

/**
 * Minimal Telegram message shape used across the module.
 * @see src/telegram/protocol.ts TgMessage
 */
data class TgMessage(
    val id: Long,
    val date: Long? = null,
    val message: String? = null,
    val media: TgMedia? = null,
    val fromId: String? = null,
    val peerId: String? = null,
    val extra: Map<String, Any> = emptyMap()
) {
    val hasDocument: Boolean get() = media?.document != null
    val hasPhoto: Boolean get() = media?.photo != null
    val fileName: String? get() = media?.document?.attributes?.firstOrNull { it.fileName != null }?.fileName
    val fileSize: Long? get() = media?.document?.size
    val mimeType: String? get() = media?.document?.mimeType
}

/**
 * Result of sending an auth code.
 * @see src/telegram/storage.ts TelegramStorage.sendCode()
 */
sealed interface SendCodeResult {
    data class Sent(val phoneCodeHash: String, val viaApp: Boolean) : SendCodeResult
    data class Error(val code: String, val message: String) : SendCodeResult
}

/**
 * Result of signing in with a code.
 * @see src/telegram/storage.ts TelegramStorage.signIn()
 */
sealed interface SignInResult {
    data class Success(val needPassword: Boolean = false) : SignInResult
    data object NeedPassword : SignInResult
    data class SignUpRequired(val message: String) : SignInResult
    data class Error(val code: String, val message: String) : SignInResult
}

/**
 * Result of ensureChannel() — drive storage channel.
 * @see src/telegram/protocol.ts EnsuredChannel
 * @see src/telegram/storage.ts TelegramStorage.ensureChannel()
 */
data class EnsuredChannel(
    val id: String,
    val hash: String,
    val title: String,
    val created: Boolean
) {
    val peer: ChatRef = ChatRef.channel(id, hash)
}

/**
 * Result of createFolderChannel().
 * @see src/telegram/channels.ts TelegramStorage.createChannel()
 */
data class FolderChannelResult(
    val type: String,
    val id: String,
    val hash: String,
    val title: String
) {
    val peer: ChatRef = ChatRef.channel(id, hash)
}

/**
 * Dialog entry surfaced to the UI.
 * @see src/telegram/protocol.ts DialogEntry
 * @see src/telegram/dialogs.ts TelegramStorage.listDialogs()
 */
data class DialogEntry(
    val key: String,
    val title: String,
    val kind: String,        // "salvas" | "canal" | "grupo"
    val ref: ChatRef,
    val criador: Boolean,
    val admin: Boolean = false,
    val privado: Boolean = false
)

/**
 * Result of findLatestIndex().
 * @see src/telegram/protocol.ts FindIndexResult
 * @see src/telegram/index-backup.ts TelegramStorage.findLatestIndex()
 */
data class FindIndexResult(
    val msgId: Long,
    val same: Boolean = false,
    val locked: Boolean = false,
    val rawBytes: ByteArray? = null,
    val kdf: Map<String, Any>? = null,      // { salt, scryptParams }
    val data: IndexJson? = null,            // Decrypted index JSON
    val encrypted: Boolean = false
) {
    val isEncrypted: Boolean get() = encrypted || locked
}

/**
 * Serialized index document (minimal subset used by TelegramPort).
 * @see src/index-store/types.ts IndexJson
 */
data class IndexJson(
    val app: String? = null,
    val version: Int? = null,
    val rev: Long? = null,
    val savedAt: Long? = null,
    val nodes: List<IndexNode>? = null,
    val meta: IndexMeta? = null
)

/**
 * Index node (file or directory).
 * @see src/index-store/types.ts IndexNode
 */
data class IndexNode(
    val path: String,
    val type: String,              // "file" | "dir"
    val size: Long? = null,
    val parts: List<IndexPart>? = null,
    val mtime: Long? = null,
    val ctime: Long? = null,
    val fileId: String? = null,
    val wrappedKey: Any? = null
)

/**
 * One Telegram message holding (part of) a file.
 * @see src/index-store/types.ts IndexPart
 */
data class IndexPart(
    val msgId: Long,
    val size: Long? = null,
    val encSize: Long? = null,
    val chat: ChatRef? = null,
    val thumb: String? = null,
    val dono: Boolean = false,
    val extra: Map<String, Any> = emptyMap()
)

/**
 * Index metadata envelope.
 * @see src/index-store/types.ts IndexMeta
 */
data class IndexMeta(
    val vault: VaultMeta? = null,
    val pastas: Map<String, FolderChannelEntry>? = null,
    val sync: SyncChats? = null
)

/**
 * Vault metadata for encrypted indexes.
 * @see src/crypto.ts VaultMeta (referenced in index-store/types.ts)
 */
data class VaultMeta(
    val salt: String,
    val scryptParams: Map<String, Any>
)

/**
 * Folder-to-channel mapping entry.
 * @see src/index-store/types.ts FolderChannelEntry
 */
data class FolderChannelEntry(
    val path: String,
    val title: String,
    val ref: ChatRef,
    val lastId: Long? = null,
    val at: Long? = null,
    val off: Boolean = false,
    val apagado: Boolean = false
)

/**
 * Per-chat sync mirror entry container.
 * @see src/index-store/types.ts SyncChatEntry
 */
data class SyncChats(
    val chats: Map<String, SyncChatEntry>? = null,
    val ultimo: Long? = null
)

/**
 * Per-chat sync mirror entry.
 * @see src/index-store/types.ts SyncChatEntry
 */
data class SyncChatEntry(
    val key: String? = null,
    val title: String? = null,
    val kind: String? = null,
    val ref: ChatRef? = null,
    val on: Boolean = false,
    val at: Long? = null,
    val lastId: Long? = null
)

// ============================================================================
// Upload/Download Types
// ============================================================================

/**
 * Result of uploading a single file part.
 * @see src/telegram/upload.ts _sendPartWithRetry (saveFilePart/SaveBigFilePart)
 */
sealed interface UploadPartResult {
    data class Success(val partIndex: Int) : UploadPartResult
    data class FloodWait(val partIndex: Int, val retryAfterSeconds: Int) : UploadPartResult
    data class Error(val partIndex: Int, val code: String, val message: String) : UploadPartResult
}

/**
 * Statistics for an upload operation.
 * @see src/telegram/protocol.ts UploadStats
 */
data class UploadStats(
    val partSize: Int? = null,
    val partCount: Int? = null,
    val floods: Int = 0,
    val floodMs: Long = 0,
    val retries: Int = 0,
    val partsMs: Long = 0
)

/**
 * Resultado do pedido de login por QR (TDLib `requestQrCodeAuthentication`).
 * O link `tg://login?token=...` é renderizado como QR; a confirmação no
 * outro aparelho leva o estado a `Ready` (ver `awaitQrAuthorization`).
 */
sealed interface QrLoginResult {
    data class Pending(val link: String) : QrLoginResult
    data object Unsupported : QrLoginResult
    data class Error(val code: String, val message: String) : QrLoginResult
}

// ============================================================================
// Main Interface — TelegramPort
// ============================================================================

/**
 * Single MTProto transport port for TeleVault Android.
 *
 * This is the ONLY interface the app uses to communicate with Telegram.
 * Implementations can be swapped (TDLib JNI ↔ Pure Kotlin MTProto) without
 * touching crypto, index, drive, or UI layers.
 *
 * @see src/telegram/storage.ts TelegramStorage (auth, session, channel)
 * @see src/telegram/upload.ts (uploadPart, sendMedia)
 * @see src/telegram/reader.ts (downloadFile)
 * @see src/telegram/channels.ts (ensureChannel, createFolderChannel)
 * @see src/telegram/index-backup.ts (findLatestIndex, backupIndex)
 * @see src/telegram/dialogs.ts (listDialogs)
 */
interface TelegramPort {

    // ─────────────────────────────────────────────────────────────────────────
    // Authentication
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Sends an authentication code to the given phone number.
     *
     * Corresponds to `auth.sendCode` → `phoneCodeHash`.
     * @see src/telegram/storage.ts TelegramStorage.sendCode()
     * @param apiId Telegram API ID
     * @param apiHash Telegram API Hash
     * @param phone Phone number in international format (e.g., "+5511999999999")
     * @return SendCodeResult with phoneCodeHash or error
     */
    suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult

    /**
     * Signs in with the received code.
     *
     * Corresponds to `auth.signIn`. Handles SESSION_PASSWORD_NEEDED for 2FA.
     * @see src/telegram/storage.ts TelegramStorage.signIn()
     * @param phone Phone number used in sendCode
     * @param phoneCodeHash Hash returned by sendCode
     * @param code The code received via Telegram/SMS
     * @return SignInResult (success, needPassword, signUpRequired, or error)
     */
    suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult

    /**
     * Checks 2FA password (SRP).
     *
     * Corresponds to `account.getPassword` + `auth.checkPassword`.
     * @see src/telegram/storage.ts TelegramStorage.checkPassword()
     * @param password User's 2FA password
     * @return true if password is correct, throws on failure
     */
    suspend fun checkPassword(password: String): Boolean

    // ─────────────────────────────────────────────────────────────────────────
    // Session & User
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Returns current user info (getMe).
     * @see src/telegram/storage.ts TelegramStorage.me()
     * @return TgUser with id, name, username, phone
     */
    suspend fun me(): TgUser

    /**
     * Ensures the main drive channel exists (title='TeleVault Storage', mark='#televault-v1').
     * Creates if missing, validates saved reference, or finds existing.
     * @see src/telegram/storage.ts TelegramStorage.ensureChannel()
     * @see src/telegram/protocol.ts CHANNEL_TITLE, CHANNEL_MARK
     * @return EnsuredChannel with id, hash, title, created flag
     */
    suspend fun ensureChannel(): EnsuredChannel

    // ─────────────────────────────────────────────────────────────────────────
    // Download / Range Streaming (Core of Streaming)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Downloads a file chunk from Telegram (upload.getFile).
     *
     * Core method for streaming — reads `limit` bytes at `offset` from message `msgId`.
     * Handles DC migration, FILE_REFERENCE_EXPIRED, FLOOD_WAIT internally.
     * @see src/telegram/reader.ts TelegramStorage._getChunk()
     * @see src/telegram/protocol.ts CHUNK_SIZE (1 MiB)
     * @param msgId Message ID containing the file
     * @param offset Byte offset from start of file
     * @param limit Number of bytes to read (max ~1 MiB per MTProto)
     * @return ByteArray with the requested range (may be shorter at EOF)
     */
    suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray

    /**
     * Fase 3.7/A1: baixa um range de um arquivo de mídia de um chat
     * específico. `msgId` só é único dentro do chat — o canal monitorado
     * precisa entrar na identidade tanto do download quanto do cache.
     *
     * O default delega para [downloadFile] (implementações antigas/fakes
     * seguem válidas); o backend TDLib resolve `GetMessage(chatId, msgId)`.
     */
    suspend fun downloadMediaFile(chat: ChatRef, msgId: Long, offset: Long, limit: Int): ByteArray =
        downloadFile(msgId, offset, limit)

    // ─────────────────────────────────────────────────────────────────────────
    // Upload
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Uploads a single file part (saveFilePart / saveBigFilePart).
     *
     * Part of the chunked upload pipeline. Large files (>10 MB) use saveBigFilePart
     * with fileTotalParts; small files use saveFilePart.
     * @see src/telegram/upload.ts TelegramStorage._sendPartWithRetry()
     * @see src/telegram/protocol.ts UPLOAD_PART_SIZE (512 KiB), LARGE_FILE_THRESHOLD (10 MB)
     * @param msgId File ID (random 64-bit, generated at upload start)
     * @param partIndex Zero-based part index
     * @param bytes Part data (typically 512 KiB)
     * @return true if part accepted, false/throws on error
     */
    suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray): Boolean

    /**
     * Sends the uploaded file as a media message to a peer.
     *
     * Finalizes upload by calling messages.sendMedia with the InputFile/InputFileBig handle.
     * @see src/telegram/upload.ts TelegramStorage._sendMedia()
     * @param peer Target chat/channel (ChatRef)
     * @param fileHandle Opaque handle returned after all parts uploaded (InputFile / InputFileBig)
     * @param caption Message caption (truncated to 1024 chars)
     * @return TgMessage with the sent message ID
     */
    suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String): TgMessage

    // ─────────────────────────────────────────────────────────────────────────
    // Sync / Index Backup
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Finds the latest index message in the drive channel.
     *
     * Searches for pinned/index messages (televault-index.bin or .enc).
     * Returns metadata + optionally decrypted IndexJson if masterKey provided.
     * @see src/telegram/index-backup.ts TelegramStorage.findLatestIndex()
     * @param knownMsgId Optional: if provided and matches latest, returns same=true
     * @param masterKeyBytes Optional: 32-byte master key to decrypt encrypted index
     * @return FindIndexResult with msgId, data, locked flag, kdf info
     */
    suspend fun findLatestIndex(knownMsgId: Long? = null, masterKeyBytes: ByteArray? = null): FindIndexResult

    /**
     * Backs up the current index to the drive channel (pins it).
     *
     * Encrypts with masterKey if provided (adds kdf: tag to caption).
     * Uploads as document and pins via messages.updatePinnedMessage.
     * @see src/telegram/index-backup.ts TelegramStorage.backupIndex()
     * @param indexBytes Serialized IndexJson bytes (plaintext or pre-encrypted)
     * @param kdfCaption KDF tag string (e.g., "kdf:base64url({salt,params})") or empty
     * @return Message ID of the pinned index message
     */
    suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String): Long

    // ─────────────────────────────────────────────────────────────────────────
    // Folders / Channels
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Creates a new folder channel (broadcast channel with #televault-folder mark).
     *
     * Used when user creates a new virtual folder mapped to a Telegram channel.
     * @see src/telegram/channels.ts TelegramStorage.createChannel()
     * @see src/telegram/protocol.ts FOLDER_CHANNEL_MARK
     * @param name Folder/channel title (max 128 chars)
     * @return FolderChannelResult with type, id, hash, title
     */
    suspend fun createFolderChannel(name: String): FolderChannelResult

    /**
     * Lists all dialogs (channels, groups, saved messages) for folder picker.
     *
     * Excludes the main drive channel. Returns DialogEntry with ChatRef for each.
     * @see src/telegram/dialogs.ts TelegramStorage.listDialogs()
     * @return List of DialogEntry
     */
    suspend fun listDialogs(): List<DialogEntry>

    /**
     * Fase 3.1 (sync real): lista as mídias de um canal monitorado a partir de
     * `sinceId` (exclusivo), da mais nova para a mais antiga. Devolve apenas
     * mensagens com documento/foto.
     *
     * O default vazio mantém compatibilidade com fakes/backends antigos; o
     * backend TDLib pagina `getChatHistory`.
     */
    suspend fun scanMedia(chat: ChatRef, sinceId: Long = 0L): List<TgMessage> = emptyList()

    /**
     * M2: true quando o último [scanMedia] parou no teto de páginas do backend
     * (histórico truncado em silêncio). A UI avisa em vez de fingir cobertura
     * total; backends sem paginação deixam false.
     */
    val lastScanTruncated: Boolean get() = false

    // ─────────────────────────────────────────────────────────────────────────
    // Connection Lifecycle
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Establishes MTProto connection (auth key creation / resumption).
     * @return true if connected successfully
     */
    suspend fun connect(): Boolean

    /**
     * Gracefully closes the connection.
     */
    suspend fun disconnect()

    // ─────────────────────────────────────────────────────────────────────────
    // QR login / logout (Fase 1 do plano)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Inicia o login por QR Code (TDLib `RequestQrCodeAuthentication`) e
     * devolve o link a renderizar. Backends sem suporte (demo) devolvem
     * [QrLoginResult.Unsupported].
     */
    suspend fun requestQrLogin(): QrLoginResult = QrLoginResult.Unsupported

    /**
     * Aguarda a confirmação do QR em outro aparelho (`AuthorizationStateReady`).
     * @return true se autorizou dentro de [timeoutMs].
     */
    suspend fun awaitQrAuthorization(timeoutMs: Long = 180_000L): Boolean = false

    /**
     * A1: variante que também recebe cada link novo emitido pelo TDLib
     * (~30s) para a UI re-renderizar o QR. Backends simples podem ignorar o
     * callback — o default delega para [awaitQrAuthorization].
     */
    suspend fun awaitQrAuthorization(timeoutMs: Long, onLink: (String) -> Unit): Boolean =
        awaitQrAuthorization(timeoutMs)

    /**
     * Encerra a sessão Telegram (TDLib `LogOut`): o cliente volta para
     * `WaitPhoneNumber` e permite trocar de conta. No demo é no-op.
     */
    suspend fun logOut() {}

    /**
     * B1: false depois que o cliente foi fechado (logout) — a factory precisa
     * descartar esta instância e criar outra no próximo login.
     */
    fun isAlive(): Boolean = true

    /**
     * Current connection state.
     * @return true if MTProto layer is connected and authorized
     */
    val isConnected: Boolean

    /**
     * Current data center ID (if connected).
     * Used for media DC routing optimization.
     * @return DC ID or null if not connected
     */
    val dcId: Int?
}
