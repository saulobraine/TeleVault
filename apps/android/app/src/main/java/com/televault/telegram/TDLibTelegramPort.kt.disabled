package com.televault.telegram

import android.util.Base64
import android.util.Log
import com.televault.crypto.CryptoConstants
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import org.drinkless.tdlib.Client
import org.drinkless.tdlib.TdApi
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.Charsets
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * TDLib-based implementation of [TelegramPort].
 *
 * Uses TDLib (tdlib/td) via JNI bindings for MTProto transport.
 * Mirrors the desktop TypeScript implementation in:
 * - src/telegram/storage.ts (auth, session, channel)
 * - src/telegram/upload.ts (uploadPart, sendMedia)
 * - src/telegram/reader.ts (downloadFile/_getChunk)
 * - src/telegram/channels.ts (ensureChannel, createFolderChannel)
 * - src/telegram/index-backup.ts (findLatestIndex, backupIndex)
 * - src/telegram/dialogs.ts (listDialogs)
 */
class TDLibTelegramPort(
    private val apiId: Int,
    private val apiHash: String,
    private val databaseDirectory: String,
    private val filesDirectory: String,
    private val useMessageDatabase: Boolean = false,
    private val useSecretChats: Boolean = false,
    private val systemLanguageCode: String = "en",
    private val deviceModel: String = "Android",
    private val applicationVersion: String = "1.0.0",
    private val systemVersion: String = "Android",
) : TelegramPort {

    private val TAG = "TDLibTelegramPort"
    private val client = Client()
    private val handlerScope = CoroutineScope(Job())
    private val isConnectedRef = AtomicBoolean(false)
    private val isAuthorizedRef = AtomicBoolean(false)
    private val dcIdRef = AtomicReference<Int?>(null)

    // Auth state
    private var authPhone: String? = null
    private var authPhoneCodeHash: String? = null

    // Authorization state channel for waiting
    private val authStateChannel = Channel<TdApi.AuthorizationState>(10)

    // Saved channel reference
    private var savedChannelId: Long? = null
    private var savedChannelHash: Long? = null

    // Peer for the main drive channel
    private var driveChannelPeer: TdApi.InputPeer? = null

    init {
        // Load TDLib native library
        try {
            System.loadLibrary("tdjni")
            Log.d(TAG, "TDLib native library loaded successfully")
        } catch (e: UnsatisfiedLinkError) {
            Log.e(TAG, "Failed to load TDLib native library", e)
            throw IllegalStateException("TDLib native library (tdjni) not found. Ensure it's bundled in jniLibs.", e)
        }

        // Set up result handler
        client.setResultHandler { object ->
            handleTdlibResult(object)
        }

        // Start client with initial parameters
        startClient()
    }

    /**
     * Starts the TDLib client with configuration.
     */
    private fun startClient() {
        val parameters = TdApi.SetTdlibParameters(
            databaseDirectory = databaseDirectory,
            useMessageDatabase = useMessageDatabase,
            useSecretChats = useSecretChats,
            apiId = apiId,
            apiHash = apiHash,
            systemLanguageCode = systemLanguageCode,
            deviceModel = deviceModel,
            applicationVersion = applicationVersion,
            systemVersion = systemVersion,
            enableStorageOptimizer = true,
            ignoreFileNames = false,
        )
        sendRequest(parameters) { result ->
            when (result) {
                is TdApi.Ok -> Log.d(TAG, "TDLib parameters set successfully")
                is TdApi.Error -> Log.e(TAG, "Failed to set TDLib parameters: ${result.message}")
            }
        }
    }

    /**
     * Handles incoming TDLib results and updates.
     */
    private fun handleTdlibResult(object: TdApi.Object) {
        when (object) {
            is TdApi.UpdateAuthorizationState -> {
                handleAuthorizationStateUpdate(object.authorizationState)
            }
            is TdApi.UpdateConnectionState -> {
                handleConnectionStateUpdate(object.state)
            }
            is TdApi.UpdateUser -> {
                // User info updated
            }
        }
        // Note: Responses to requests are handled via callbacks in sendRequest()
    }

    // Removed unused @extra-based request tracking - TDLib Java bindings use callbacks directly

    /**
     * Handles authorization state updates from TDLib.
     */
    private fun handleAuthorizationStateUpdate(state: TdApi.AuthorizationState) {
        // Send to channel for waiters
        authStateChannel.trySend(state)

        when (state) {
            is TdApi.AuthorizationState.WaitTdlibParameters -> {
                // Already handled in startClient()
            }
            is TdApi.AuthorizationState.WaitEncryptionKey -> {
                // If database is encrypted, provide key here
                // For zero-knowledge, we don't encrypt TDLib's database
                client.send(TdApi.CheckDatabaseEncryptionKey(null), null)
            }
            is TdApi.AuthorizationState.WaitPhoneNumber -> {
                // Ready for phone number
                isAuthorizedRef.set(false)
            }
            is TdApi.AuthorizationState.WaitCode -> {
                // Code sent, waiting for user input
                isAuthorizedRef.set(false)
            }
            is TdApi.AuthorizationState.WaitPassword -> {
                // 2FA password needed
                isAuthorizedRef.set(false)
            }
            is TdApi.AuthorizationState.Ready -> {
                isAuthorizedRef.set(true)
                Log.d(TAG, "Authorization ready")
                // Get current user and DC ID
                getMeInternal()
            }
            is TdApi.AuthorizationState.LoggingOut -> {
                isAuthorizedRef.set(false)
            }
            is TdApi.AuthorizationState.Closed -> {
                isAuthorizedRef.set(false)
                isConnectedRef.set(false)
            }
        }
    }

    /**
     * Handles connection state updates.
     */
    private fun handleConnectionStateUpdate(state: TdApi.ConnectionState) {
        when (state) {
            is TdApi.ConnectionState.Connecting -> {
                isConnectedRef.set(false)
            }
            is TdApi.ConnectionState.ConnectingToProxy -> {
                isConnectedRef.set(false)
            }
            is TdApi.ConnectionState.Updating -> {
                isConnectedRef.set(false)
            }
            is TdApi.ConnectionState.Ready -> {
                isConnectedRef.set(true)
                // Get DC ID
                client.send(TdApi.GetOption("dc_id")) { result ->
                    if (result is TdApi.OptionValueInteger) {
                        dcIdRef.set(result.value.toInt())
                    }
                }
            }
        }
    }

    /**
     * Sends a request to TDLib and waits for the result.
     */
    private suspend fun <T : TdApi.Object> sendRequest(
        request: TdApi.Function<T>,
    ): T {
        return suspendCancellableCoroutine { cont ->
            client.send(request) { result ->
                if (result is TdApi.Error) {
                    cont.resumeWithException(TDLibException(result.code, result.message))
                } else {
                    @Suppress("UNCHECKED_CAST")
                    cont.resume(result as T)
                }
            }
        }
    }

    /**
     * Sends a request without waiting for result (fire and forget).
     */
    private fun sendRequest(request: TdApi.Function<*>, callback: ((TdApi.Object) -> Unit)? = null) {
        client.send(request) { result ->
            callback?.invoke(result)
        }
    }

    // ============================================================================
    // Authentication
    // ============================================================================

    override suspend fun sendCode(apiId: Int, apiHash: String, phone: String): SendCodeResult {
        this.authPhone = phone
        try {
            // Set authentication phone number
            sendRequest(TdApi.SetAuthenticationPhoneNumber(
                phoneNumber = phone,
                settings = TdApi.PhoneNumberAuthenticationSettings()
            ))

            // Wait for WaitCode state
            val state = waitForAuthState { it is TdApi.AuthorizationState.WaitCode }
            if (state is TdApi.AuthorizationState.WaitCode) {
                this.authPhoneCodeHash = state.phoneCodeHash
                return SendCodeResult.Sent(state.phoneCodeHash, state.isCodeSentViaApp)
            } else {
                return SendCodeResult.Error("UNEXPECTED_STATE", "Expected WaitCode state, got ${state::class.simpleName}")
            }
        } catch (e: TDLibException) {
            return SendCodeResult.Error(e.code.toString(), e.message)
        } catch (e: Exception) {
            return SendCodeResult.Error("ERROR", e.message ?: "Unknown error")
        }
    }

    override suspend fun signIn(phone: String, phoneCodeHash: String, code: String): SignInResult {
        if (phone != authPhone) {
            return SignInResult.Error("PHONE_MISMATCH", "Phone number doesn't match sent code")
        }
        if (phoneCodeHash != authPhoneCodeHash) {
            return SignInResult.Error("HASH_MISMATCH", "Phone code hash doesn't match")
        }

        try {
            sendRequest(TdApi.CheckAuthenticationCode(code = code))

            // Wait for either Ready (success) or WaitPassword (2FA needed)
            val state = waitForAuthState { it is TdApi.AuthorizationState.Ready || it is TdApi.AuthorizationState.WaitPassword }
            return when (state) {
                is TdApi.AuthorizationState.Ready -> SignInResult.Success(needPassword = false)
                is TdApi.AuthorizationState.WaitPassword -> SignInResult.NeedPassword()
                else -> SignInResult.Error("UNEXPECTED_STATE", "Unexpected auth state: ${state::class.simpleName}")
            }
        } catch (e: TDLibException) {
            if (e.code == 400 && e.message.contains("SESSION_PASSWORD_NEEDED", ignoreCase = true)) {
                return SignInResult.NeedPassword()
            }
            return SignInResult.Error(e.code.toString(), e.message)
        } catch (e: Exception) {
            return SignInResult.Error("ERROR", e.message ?: "Unknown error")
        }
    }

    override suspend fun checkPassword(password: String): Boolean {
        try {
            sendRequest(TdApi.CheckAuthenticationPassword(password = password))

            // Wait for Ready state
            val state = waitForAuthState { it is TdApi.AuthorizationState.Ready }
            return state is TdApi.AuthorizationState.Ready
        } catch (e: TDLibException) {
            throw RuntimeException("2FA password check failed: ${e.message}", e)
        }
    }

    /**
     * Waits for an authorization state matching the predicate.
     */
    private suspend fun waitForAuthState(predicate: (TdApi.AuthorizationState) -> Boolean): TdApi.AuthorizationState {
        while (true) {
            val state = authStateChannel.receive()
            if (predicate(state)) {
                return state
            }
        }
    }

    // ============================================================================
    // Session & User
    // ============================================================================

    override suspend fun me(): TgUser {
        val user = sendRequest(TdApi.GetMe())
        return TgUser(
            id = user.id.toString(),
            firstName = user.firstName.takeIf { it.isNotBlank() },
            lastName = user.lastName.takeIf { it.isNotBlank() },
            username = user.usernames?.activeUsernames?.firstOrNull()?.takeIf { it.isNotBlank() },
            phone = user.phoneNumber.takeIf { it.isNotBlank() }
        )
    }

    private suspend fun getMeInternal(): TgUser? {
        try {
            return me()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to get me", e)
            return null
        }
    }

    override suspend fun ensureChannel(): EnsuredChannel {
        // First, try to restore saved channel
        if (savedChannelId != null && savedChannelHash != null) {
            val peer = TdApi.InputPeerChannel(savedChannelId!!, savedChannelHash!!)
            try {
                val chat = sendRequest(TdApi.GetChat(chatId = savedChannelId!!))
                if (chat is TdApi.Chat && chat.type is TdApi.ChatType.Channel) {
                    val channelType = chat.type as TdApi.ChatType.Channel
                    if (channelType.isBroadcast && chat.title == CHANNEL_TITLE && chat.description?.contains(CHANNEL_MARK) == true) {
                        driveChannelPeer = peer
                        return EnsuredChannel(
                            id = savedChannelId!!.toString(),
                            hash = savedChannelHash!!.toString(),
                            title = chat.title,
                            created = false
                        )
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Saved channel invalid, will search/create", e)
            }
        }

        // Search existing dialogs for the drive channel
        val foundChannel = findExistingDriveChannel()
        if (foundChannel != null) {
            return foundChannel
        }

        // Create new drive channel
        return createDriveChannel()
    }

    private suspend fun findExistingDriveChannel(): EnsuredChannel? {
        var offset = TdApi.ChatListMain()
        var limit = 100

        while (true) {
            val chats = sendRequest(TdApi.GetChats(chatList = offset, limit = limit))
            if (chats.chatIds.isEmpty()) break

            for (chatId in chats.chatIds) {
                val chat = sendRequest(TdApi.GetChat(chatId = chatId))
                if (chat is TdApi.Chat &&
                    chat.type is TdApi.ChatType.Channel &&
                    chat.title == CHANNEL_TITLE
                ) {
                    val channelType = chat.type as TdApi.ChatType.Channel
                    if (channelType.isBroadcast && chat.description?.contains(CHANNEL_MARK) == true && chat.isCreator) {
                        val peer = TdApi.InputPeerChannel(chatId, chat.accessHash)
                        driveChannelPeer = peer
                        savedChannelId = chatId
                        savedChannelHash = chat.accessHash
                        return EnsuredChannel(
                            id = chatId.toString(),
                            hash = chat.accessHash.toString(),
                            title = chat.title,
                            created = false
                        )
                    }
                }
            }

            if (chats.chatIds.size < limit) break
            offset = TdApi.ChatListMain() // TDLib handles pagination internally
        }
        return null
    }

    private suspend fun createDriveChannel(): EnsuredChannel {
        val channelResult = sendRequest(TdApi.CreateChannel(
            title = CHANNEL_TITLE,
            about = "${BRAND_CHANNEL_ABOUT} $CHANNEL_MARK",
            isBroadcast = true,
            isForum = false
        ))

        val chat = channelResult as TdApi.Chat
        val channelId = chat.id
        val accessHash = chat.accessHash

        val peer = TdApi.InputPeerChannel(channelId, accessHash)
        driveChannelPeer = peer
        savedChannelId = channelId
        savedChannelHash = accessHash

        return EnsuredChannel(
            id = channelId.toString(),
            hash = accessHash.toString(),
            title = CHANNEL_TITLE,
            created = true
        )
    }

    // ============================================================================
    // Download / Range Streaming
    // ============================================================================

    override suspend fun downloadFile(msgId: Long, offset: Long, limit: Int): ByteArray {
        // First, get the message to find the document/photo
        val message = sendRequest(TdApi.GetMessage(chatId = driveChannelPeer as TdApi.InputPeerChannel, messageId = msgId))

        val fileId = when (message.content) {
            is TdApi.MessageDocument -> message.content.document.document.id
            is TdApi.MessagePhoto -> message.content.photo.sizes.maxByOrNull { it.size }?.photo?.id ?: throw IllegalStateException("No photo in message")
            else -> throw IllegalStateException("Message $msgId does not contain a downloadable file")
        }

        // Download the file range
        return downloadFileRange(fileId, offset, limit)
    }

    private suspend fun downloadFileRange(fileId: Long, offset: Long, limit: Int): ByteArray {
        val output = ByteArrayOutputStream()
        var remaining = limit.toLong()
        var currentOffset = offset
        val chunkSize = 1024 * 1024 // 1 MiB

        while (remaining > 0) {
            val requestLimit = minOf(chunkSize, remaining)
            // Download file range synchronously
            val file = sendRequest(TdApi.DownloadFile(
                fileId = fileId,
                offset = currentOffset,
                limit = requestLimit.toInt(),
                synchronous = true,
                priority = 1
            ))

            if (file.local.isDownloadingCompleted && file.local.path.isNotEmpty()) {
                val downloadedFile = File(file.local.path)
                if (downloadedFile.exists()) {
                    val bytes = downloadedFile.readBytes()
                    val toWrite = minOf(bytes.size, requestLimit)
                    output.write(bytes, 0, toWrite)
                    remaining -= toWrite
                    currentOffset += toWrite
                    if (bytes.size < requestLimit) break // EOF
                } else {
                    throw IllegalStateException("Downloaded file not found: ${file.local.path}")
                }
            } else {
                throw IllegalStateException("File download not completed")
            }
        }

        return output.toByteArray()
    }

    // ============================================================================
    // Upload
    // ============================================================================

    override suspend fun uploadPart(msgId: Long, partIndex: Int, bytes: ByteArray): Boolean {
        // TDLib handles file uploads differently - we use upload.saveFilePart
        // But TDLib's high-level API uses uploadFile which handles chunking internally
        // For manual chunked upload, we need to use the low-level API
        //
        // Note: For files > 10MB (LARGE_FILE_THRESHOLD), SaveBigFilePart should be used
        // with fileTotalParts parameter. The interface doesn't expose file size,
        // so this implementation uses SaveFilePart for all parts.
        // Caller should ensure fileId was created with appropriate total parts.

        val result = sendRequest(TdApi.SaveFilePart(
            fileId = msgId,
            data = bytes,
            filePart = partIndex
        ))

        return result is TdApi.Ok
    }

    override suspend fun sendMedia(peer: ChatRef, fileHandle: Any, caption: String): TgMessage {
        val inputPeer = chatRefToInputPeer(peer)
        val inputFile = fileHandle as TdApi.InputFile

        // Extract chatId from InputPeer
        val chatId = when (inputPeer) {
            is TdApi.InputPeerSelf -> 0 // Not used for self
            is TdApi.InputPeerChannel -> inputPeer.channelId
            is TdApi.InputPeerChat -> inputPeer.chatId
            is TdApi.InputPeerUser -> inputPeer.userId
        }

        val message = sendRequest(TdApi.SendMessage(
            chatId = chatId,
            inputMessageContent = TdApi.InputMessageDocument(
                document = inputFile,
                caption = TdApi.FormattedText(text = caption.take(1024), entities = emptyList()),
                disableContentTypeDetection = false,
                forceDocument = true
            )
        ))

        return messageToTgMessage(message)
    }

    // ============================================================================
    // Sync / Index Backup
    // ============================================================================

    override suspend fun findLatestIndex(
        knownMsgId: Long? = null,
        masterKeyBytes: ByteArray? = null
    ): FindIndexResult {
        val messages = sendRequest(TdApi.SearchMessages(
            chatId = (driveChannelPeer as TdApi.InputPeerChannel).channelId,
            query = "televault-index",
            senderId = null,
            fromMessageId = 0,
            offset = 0,
            limit = 20,
            filter = TdApi.SearchMessagesFilter.Document()
        ))

        var bestMessage: TdApi.Message? = null
        for (msg in messages.messages) {
            if (msg.content is TdApi.MessageDocument) {
                val doc = (msg.content as TdApi.MessageDocument).document
                val fileName = doc.document.attributes
                    .firstOrNull { it is TdApi.DocumentAttribute.Filename } as? TdApi.DocumentAttribute.Filename
                    ?.fileName

                if (fileName == ENCRYPTED_INDEX_FILE_NAME || fileName == INDEX_FILE_NAME) {
                    if (bestMessage == null || msg.id > bestMessage!!.id) {
                        bestMessage = msg
                    }
                }
            }
        }

        if (bestMessage == null) {
            return FindIndexResult(msgId = 0, same = true)
        }

        if (knownMsgId != null && bestMessage.id == knownMsgId) {
            return FindIndexResult(msgId = bestMessage.id, same = true)
        }

        // Download the index file
        val doc = (bestMessage.content as TdApi.MessageDocument).document
        val fileBytes = downloadFileRange(doc.document.id, 0, doc.document.size.toInt())

        // Check if encrypted
        val isEncrypted = fileBytes.size >= CryptoConstants.INDEX_HEADER_MIN &&
            fileBytes.copyOfRange(0, CryptoConstants.INDEX_MAGIC.size).contentEquals(CryptoConstants.INDEX_MAGIC)

        if (isEncrypted) {
            if (masterKeyBytes == null) {
                // Parse KDF from caption
                val kdf = parseKdfTag(bestMessage.caption?.text ?: "")
                return FindIndexResult(
                    msgId = bestMessage.id,
                    locked = true,
                    rawBytes = fileBytes,
                    kdf = kdf?.let { mapOf("salt" to it.salt, "scryptParams" to it.scryptParams) },
                    encrypted = true
                )
            }

            // Decrypt using crypto module
            // This would call the crypto module's decryptIndexPayload
            // For now, return the encrypted data
            return FindIndexResult(
                msgId = bestMessage.id,
                encrypted = true,
                rawBytes = fileBytes
            )
        }

        // Plaintext index
        val jsonText = String(fileBytes, Charsets.UTF_8)
        // Parse JSON to IndexJson - would use kotlinx.serialization
        return FindIndexResult(
            msgId = bestMessage.id,
            data = IndexJson(), // Placeholder
            encrypted = false
        )
    }

    override suspend fun backupIndex(indexBytes: ByteArray, kdfCaption: String): Long {
        // Save to temporary file
        val tempFile = File(filesDirectory, "televault-index.bin.tmp")
        tempFile.writeBytes(indexBytes)

        try {
            // Upload as document
            val inputFile = sendRequest(TdApi.UploadFile(
                file = TdApi.InputFileLocal(path = tempFile.absolutePath),
                fileType = TdApi.FileType.Document()
            )) as TdApi.InputFile

            val message = sendRequest(TdApi.SendMessage(
                chatId = (driveChannelPeer as TdApi.InputPeerChannel).channelId,
                inputMessageContent = TdApi.InputMessageDocument(
                    document = inputFile,
                    caption = TdApi.FormattedText(text = kdfCaption.take(1024), entities = emptyList()),
                    disableContentTypeDetection = false,
                    forceDocument = true
                )
            ))

            // Pin the message
            sendRequest(TdApi.PinChatMessage(
                chatId = (driveChannelPeer as TdApi.InputPeerChannel).channelId,
                messageId = message.id,
                disableNotification = true,
                onlySelf = false
            ))

            return message.id
        } finally {
            tempFile.delete()
        }
    }

    // ============================================================================
    // Folders / Channels
    // ============================================================================

    override suspend fun createFolderChannel(name: String): FolderChannelResult {
        val result = sendRequest(TdApi.CreateChannel(
            title = name.take(128),
            about = "${BRAND_FOLDER_CHANNEL_ABOUT} $FOLDER_CHANNEL_MARK",
            isBroadcast = true,
            isForum = false
        ))

        val chat = result as TdApi.Chat
        return FolderChannelResult(
            type = "channel",
            id = chat.id.toString(),
            hash = chat.accessHash.toString(),
            title = chat.title
        )
    }

    override suspend fun listDialogs(): List<DialogEntry> {
        val result = sendRequest(TdApi.GetChats(
            chatList = TdApi.ChatListMain(),
            limit = 2000
        ))

        val entries = mutableListOf<DialogEntry>()
        val mainChannelId = savedChannelId?.toString()

        // Add "Saved Messages"
        entries.add(DialogEntry(
            key = "self",
            title = "Mensagens Salvas",
            kind = "salvas",
            ref = ChatRef.self(),
            criador = true
        ))

        for (chatId in result.chatIds) {
            val chat = sendRequest(TdApi.GetChat(chatId = chatId))
            val entry = formatDialogEntry(chat, mainChannelId)
            entry?.let { entries.add(it) }
        }

        return entries
    }

    private fun formatDialogEntry(chat: TdApi.Chat, mainChannelId: String?): DialogEntry? {
        if (chat.id.toString() == mainChannelId) return null

        return when (chat.type) {
            is TdApi.ChatType.Channel -> {
                val channelType = chat.type as TdApi.ChatType.Channel
                if (channelType.isBroadcast) {
                    DialogEntry(
                        key = "c${chat.id}",
                        title = chat.title,
                        kind = "canal",
                        ref = ChatRef.channel(chat.id.toString(), chat.accessHash.toString()),
                        criador = chat.isCreator,
                        admin = chat.adminRights != null,
                        privado = chat.usernames?.activeUsernames?.isEmpty() != false
                    )
                } else {
                    DialogEntry(
                        key = "g${chat.id}",
                        title = chat.title,
                        kind = "grupo",
                        ref = ChatRef.channel(chat.id.toString(), chat.accessHash.toString()),
                        criador = chat.isCreator,
                        admin = chat.adminRights != null,
                        privado = chat.usernames?.activeUsernames?.isEmpty() != false
                    )
                }
            }
            is TdApi.ChatType.BasicGroup, is TdApi.ChatType.Supergroup -> {
                val supergroup = chat.type as? TdApi.ChatType.Supergroup
                if (chat.isDeactivated || chat.isCreator && supergroup?.isChannel == true) return null
                DialogEntry(
                    key = "g${chat.id}",
                    title = chat.title,
                    kind = "grupo",
                    ref = ChatRef.chat(chat.id.toString()),
                    criador = chat.isCreator,
                    admin = chat.adminRights != null,
                    privado = true
                )
            }
            else -> null
        }
    }

    // ============================================================================
    // Connection Lifecycle
    // ============================================================================

    override suspend fun connect(): Boolean {
        if (isConnected) return true
        // TDLib connects automatically when started
        // Wait for connection state Ready
        var attempts = 0
        while (!isConnectedRef.get() && attempts < 30) {
            kotlinx.coroutines.delay(500)
            attempts++
        }
        return isConnectedRef.get()
    }

    override suspend fun disconnect() {
        // Close the TDLib client (closes connections, doesn't log out)
        client.send(TdApi.Close(), null)
        // Wait for closed state
        var attempts = 0
        while (isConnectedRef.get() && attempts < 10) {
            kotlinx.coroutines.delay(500)
            attempts++
        }
    }

    override val isConnected: Boolean
        get() = isConnectedRef.get() && isAuthorizedRef.get()

    override val dcId: Int?
        get() = dcIdRef.get()

    // ============================================================================
    // Helper Methods
    // ============================================================================

    private fun chatRefToInputPeer(ref: ChatRef): TdApi.InputPeer {
        return when (ref.type) {
            ChatRef.TYPE_SELF -> TdApi.InputPeerSelf()
            ChatRef.TYPE_CHANNEL -> TdApi.InputPeerChannel(ref.id!!.toLong(), ref.hash!!.toLong())
            ChatRef.TYPE_CHAT -> TdApi.InputPeerChat(ref.id!!.toLong())
            ChatRef.TYPE_USER -> TdApi.InputPeerUser(ref.id!!.toLong(), ref.hash!!.toLong())
            else -> throw IllegalArgumentException("Unknown chat type: ${ref.type}")
        }
    }

    private fun messageToTgMessage(msg: TdApi.Message): TgMessage {
        var media: TgMedia? = null
        if (msg.content is TdApi.MessageDocument) {
            val doc = (msg.content as TdApi.MessageDocument).document
            val document = TgDocument(
                size = doc.document.size,
                mimeType = doc.document.mimeType,
                attributes = doc.document.attributes.map { attr ->
                    when (attr) {
                        is TdApi.DocumentAttribute.Filename -> TgDocAttribute(fileName = attr.fileName)
                        is TdApi.DocumentAttribute.Audio -> TgDocAttribute(
                            performer = attr.performer,
                            title = attr.title,
                            duration = attr.duration,
                            voice = attr.voice
                        )
                        is TdApi.DocumentAttribute.Video -> TgDocAttribute(duration = attr.duration)
                        is TdApi.DocumentAttribute.ImageSize -> TgDocAttribute()
                        is TdApi.DocumentAttribute.Sticker -> TgDocAttribute()
                        is TdApi.DocumentAttribute.CustomEmoji -> TgDocAttribute()
                        else -> TgDocAttribute()
                    }
                },
                dcId = doc.dcId,
                id = doc.document.id.toString(),
                accessHash = doc.document.accessHash.toString(),
                fileReference = doc.document.fileReference.toByteArray()
            )
            media = TgMedia(document = document)
        } else if (msg.content is TdApi.MessagePhoto) {
            val photo = (msg.content as TdApi.MessagePhoto).photo
            val tgPhoto = TgPhoto(
                sizes = photo.sizes.map { s ->
                    TgPhotoSize(type = s.type, size = s.size, w = s.w, h = s.h)
                },
                dcId = photo.dcId,
                id = photo.id.toString(),
                accessHash = photo.accessHash.toString(),
                fileReference = photo.fileReference.toByteArray()
            )
            media = TgMedia(photo = tgPhoto)
        }

        return TgMessage(
            id = msg.id.toLong(),
            date = msg.date.toLong(),
            message = msg.caption?.text ?: msg.content.toString(),
            media = media
        )
    }

    companion object {
        const val CHANNEL_TITLE = "TeleVault Storage"
        const val CHANNEL_MARK = "#televault-v1"
        const val FOLDER_CHANNEL_MARK = "#televault-folder"
        const val INDEX_FILE_NAME = "televault-index.json"
        const val ENCRYPTED_INDEX_FILE_NAME = "televault-index.bin"
        const val BRAND_CHANNEL_ABOUT = "TeleVault encrypted storage"
        const val BRAND_FOLDER_CHANNEL_ABOUT = "TeleVault folder storage"
    }
}

/**
 * Exception for TDLib errors.
 */
class TDLibException(val code: Int, val message: String) : Exception(message)

/**
 * Parses KDF tag from message caption.
 * Format: "kdf:base64url({salt,params})"
 */
private fun parseKdfTag(caption: String): Map<String, Any>? {
    val match = "\\bkdf:([A-Za-z0-9_-]+)".toRegex().find(caption)
    if (match == null) return null
    try {
        val decoded = String(android.util.Base64.decode(match.groupValues[1], android.util.Base64.URL_SAFE), Charsets.UTF_8)
        val json = org.json.JSONObject(decoded)
        return mapOf(
            "salt" to json.getString("s"),
            "scryptParams" to json.getJSONObject("p")
        )
    } catch (e: Exception) {
        return null
    }
}